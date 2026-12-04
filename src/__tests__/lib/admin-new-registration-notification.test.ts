/**
 * stageAdminNewRegistrationNotification labels waitlist sign-ups (#533) and
 * sends the template's opening sentence as `summaryLine` for every kind.
 */

import { createAdminClient } from '@/lib/supabase/server'
import { emailService } from '@/lib/email/service'
import { stageAdminNewRegistrationNotification } from '@/lib/email/admin-notifications'

jest.mock('@/lib/supabase/server', () => ({ createAdminClient: jest.fn() }))
jest.mock('@/lib/email/service', () => ({
  emailService: { sendAdminNewRegistrationNotification: jest.fn(() => Promise.resolve()) }
}))
jest.mock('@/lib/logging/logger', () => ({ logger: { logAdminAction: jest.fn() } }))

/** A query stand-in: builder methods chain; single() and await resolve to `result`. */
function query(result: { data: unknown; error?: unknown }) {
  const done = () => Promise.resolve({ error: null, ...result })
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (ok: (v: unknown) => void, err: (e: unknown) => void) => done().then(ok, err)
      if (prop === 'single' || prop === 'maybeSingle') return () => done()
      return () => proxy
    }
  })
  return proxy
}

const send = emailService.sendAdminNewRegistrationNotification as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  process.env.LOOPS_ADMIN_NEW_REGISTRATION_TEMPLATE_ID = 'tmpl'
  process.env.NEXT_PUBLIC_SITE_URL = 'https://site.test'
  process.env.LOOPS_EMAIL_BATCH_DELAY_MS = '0'
  let usersCall = 0
  ;(createAdminClient as jest.Mock).mockReturnValue({
    from: jest.fn((table: string) => {
      switch (table) {
        case 'registrations':
          return query({ data: { id: 'reg-1', name: 'Fall League', season: { name: 'Fall 2026' } } })
        case 'registration_categories':
          return query({ data: { custom_name: null, category: { name: 'Skater' } } })
        case 'users':
          // First users query is the player, second is the admin list
          return usersCall++ === 0
            ? query({ data: { id: 'user-1', first_name: 'Max', last_name: 'Member' } })
            : query({ data: [{ id: 'admin-1', email: 'a@example.com', first_name: 'Ada', last_name: 'Admin', preferences: null }] })
        default:
          return query({ data: null })
      }
    })
  })
})

describe('stageAdminNewRegistrationNotification', () => {
  it('labels a waitlist sign-up and links to the player profile', async () => {
    await stageAdminNewRegistrationNotification('reg-1', 'user-1', null, 'rc-1', 'waitlist', '2026-12-04T15:00:00Z', 0)

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      registrationName: 'Fall League (Waitlist)',
      categoryName: 'Skater',
      paidAmount: '$0.00',
      invoiceUrl: 'https://site.test/admin/reports/users/user-1',
      summaryLine: 'A player has joined the waitlist.',
    }))
  })

  it('leaves a regular registration unlabelled and links to the invoice', async () => {
    await stageAdminNewRegistrationNotification('reg-1', 'user-1', 'pay-1', 'rc-1', 'registration', '2026-12-04T15:00:00Z', 15000)

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      registrationName: 'Fall League',
      categoryName: 'Skater',
      paidAmount: '$150.00',
      invoiceUrl: 'https://site.test/admin/reports/users/user-1/invoices/pay-1',
      summaryLine: 'A new registration has been completed.',
    }))
  })

  it('uses the Alternate category for an alternate sign-up', async () => {
    await stageAdminNewRegistrationNotification('reg-1', 'user-1', null, null, 'alternate', '2026-12-04T15:00:00Z', 0)

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      registrationName: 'Fall League',
      categoryName: 'Alternate',
      summaryLine: 'A new alternate has signed up.',
    }))
  })
})
