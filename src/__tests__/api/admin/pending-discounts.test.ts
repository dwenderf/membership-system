/**
 * Tests for PATCH /api/admin/users/[id]/pending-discounts — an admin adding,
 * changing or removing the discount code on a member's alternate registration
 * or active waitlist entry (applied later, when that entry is charged).
 */

jest.mock('@/lib/logging/logger', () => ({
  logger: { logAdminAction: jest.fn() },
}))

jest.mock('@/lib/supabase/server', () => ({
  createClient: jest.fn(),
  createAdminClient: jest.fn(),
}))

import { PATCH } from '@/app/api/admin/users/[id]/pending-discounts/route'
import { createClient, createAdminClient } from '@/lib/supabase/server'
import { NextRequest } from 'next/server'

type Result = { data: unknown; error: unknown }

/** A chainable query stub that records its calls and resolves to `result`. */
function chain(result: Result) {
  const calls: Array<[string, unknown[]]> = []
  const builder: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'is', 'update', 'overrideTypes']) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, args])
      return builder
    }
  }
  builder.maybeSingle = (...args: unknown[]) => {
    calls.push(['maybeSingle', args])
    return builder
  }
  builder.then = (resolve: (v: Result) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject)
  return { builder, calls }
}

function sessionAs(user: { id: string } | null, isAdmin = true) {
  ;(createClient as jest.Mock).mockResolvedValue({
    auth: { getUser: jest.fn().mockResolvedValue({ data: { user }, error: null }) },
    from: jest.fn(() => ({
      select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_admin: isAdmin }, error: null }) }) }),
    })),
  })
}

/** Admin client whose from(table) returns the next queued chain for that table. */
function adminWith(queues: Record<string, ReturnType<typeof chain>[]>) {
  const from = jest.fn((table: string) => {
    const next = queues[table]?.shift()
    if (!next) throw new Error(`unexpected query on ${table}`)
    return next.builder
  })
  ;(createAdminClient as jest.Mock).mockReturnValue({ from })
  return from
}

function patch(body: unknown) {
  return PATCH(
    new NextRequest('http://localhost/api/admin/users/member-1/pending-discounts', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'member-1' }) }
  )
}

const activeCode = {
  id: 'code-1',
  code: 'ALT50',
  percentage: 50,
  is_active: true,
  valid_from: null,
  valid_until: null,
  discount_categories: { name: 'Scholarship', is_active: true },
}

describe('PATCH /api/admin/users/[id]/pending-discounts', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    sessionAs({ id: 'admin-1' })
  })

  it('rejects a caller with no session', async () => {
    sessionAs(null)
    const res = await patch({ type: 'alternate', entryId: 'alt-1', code: 'ALT50' })
    expect(res.status).toBe(401)
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('rejects a non-admin', async () => {
    sessionAs({ id: 'member-2' }, false)
    const res = await patch({ type: 'alternate', entryId: 'alt-1', code: 'ALT50' })
    expect(res.status).toBe(403)
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('rejects an unknown entry type', async () => {
    adminWith({})
    const res = await patch({ type: 'registration', entryId: 'x', code: 'ALT50' })
    expect(res.status).toBe(400)
  })

  it('sets a valid code on an alternate registration owned by the user', async () => {
    const entry = chain({ data: { id: 'alt-1', user_id: 'member-1', registration_id: 'reg-1', discount_code_id: null }, error: null })
    const code = chain({ data: activeCode, error: null })
    const update = chain({ data: null, error: null })
    adminWith({ user_alternate_registrations: [entry, update], discount_codes: [code] })

    const res = await patch({ type: 'alternate', entryId: 'alt-1', code: ' alt50 ' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, discountCode: { id: 'code-1', code: 'ALT50', percentage: 50 } })

    expect(entry.calls).toContainEqual(['eq', ['user_id', 'member-1']])
    expect(code.calls).toContainEqual(['eq', ['code', 'ALT50']])
    expect(update.calls).toContainEqual(['update', [{ discount_code_id: 'code-1' }]])
    expect(update.calls).toContainEqual(['eq', ['user_id', 'member-1']])
  })

  it('removes the code from an active waitlist entry', async () => {
    const entry = chain({ data: { id: 'wl-1', user_id: 'member-1', registration_id: 'reg-1', discount_code_id: 'code-1' }, error: null })
    const update = chain({ data: null, error: null })
    const from = adminWith({ waitlists: [entry, update] })

    const res = await patch({ type: 'waitlist', entryId: 'wl-1', code: null })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, discountCode: null })
    expect(entry.calls).toContainEqual(['is', ['removed_at', null]])
    expect(update.calls).toContainEqual(['update', [{ discount_code_id: null }]])
    expect(from).not.toHaveBeenCalledWith('discount_codes')
  })

  it('returns 404 when the entry does not belong to the user (or the waitlist entry was removed)', async () => {
    adminWith({ waitlists: [chain({ data: null, error: null })] })
    const res = await patch({ type: 'waitlist', entryId: 'wl-other', code: 'ALT50' })
    expect(res.status).toBe(404)
  })

  it.each([
    ['an unknown code', null, 'Invalid discount code'],
    ['an inactive code', { ...activeCode, is_active: false }, 'Invalid discount code'],
    ['a code in an inactive category', { ...activeCode, discount_categories: { name: 'x', is_active: false } }, 'Discount code category is not active'],
    ['an expired code', { ...activeCode, valid_until: '2020-01-01T00:00:00Z' }, 'Discount code has expired'],
    ['a not-yet-valid code', { ...activeCode, valid_from: '2999-01-01T00:00:00Z' }, 'Discount code is not yet valid'],
  ])('rejects %s without writing', async (_label, codeRow, message) => {
    const entry = chain({ data: { id: 'alt-1', user_id: 'member-1', registration_id: 'reg-1', discount_code_id: null }, error: null })
    adminWith({ user_alternate_registrations: [entry], discount_codes: [chain({ data: codeRow, error: null })] })

    const res = await patch({ type: 'alternate', entryId: 'alt-1', code: 'NOPE' })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe(message)
  })
})
