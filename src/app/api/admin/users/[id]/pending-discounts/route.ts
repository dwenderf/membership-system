import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth/require-admin'
import { logger } from '@/lib/logging/logger'

/**
 * PATCH /api/admin/users/[id]/pending-discounts
 *
 * Sets or clears the discount code stored on one of a member's not-yet-charged
 * entries: an alternate registration (`user_alternate_registrations`) or an
 * active waitlist entry (`waitlists`). Both are charged later — when an admin
 * selects the alternate for a game, or promotes the waitlister — and the charge
 * applies whatever `discount_code_id` is on the row at that moment
 * (AlternatePaymentService / WaitlistPaymentService), including per-code and
 * seasonal limits. So this route only records the code; it does not price it.
 *
 * Body: { type: 'alternate' | 'waitlist', entryId: string, code: string | null }
 * A null or empty `code` removes the discount.
 */

type PendingEntryType = 'alternate' | 'waitlist'

interface PatchBody {
  type?: unknown
  entryId?: unknown
  code?: unknown
}

interface DiscountCodeLookup {
  id: string
  code: string
  percentage: number | string | null
  is_active: boolean | null
  valid_from: string | null
  valid_until: string | null
  discount_categories: { name: string; is_active: boolean | null } | null
}

const TABLES: Record<PendingEntryType, 'user_alternate_registrations' | 'waitlists'> = {
  alternate: 'user_alternate_registrations',
  waitlist: 'waitlists',
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAdmin()
  if (!auth.ok) return auth.response

  const { id: userId } = await params

  let body: PatchBody
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const { type, entryId, code } = body
  if (type !== 'alternate' && type !== 'waitlist') {
    return NextResponse.json({ error: "type must be 'alternate' or 'waitlist'" }, { status: 400 })
  }
  if (typeof entryId !== 'string' || !entryId) {
    return NextResponse.json({ error: 'entryId is required' }, { status: 400 })
  }
  if (code !== null && code !== undefined && typeof code !== 'string') {
    return NextResponse.json({ error: 'code must be a string or null' }, { status: 400 })
  }

  const normalizedCode = typeof code === 'string' ? code.trim().toUpperCase() : ''
  const table = TABLES[type]
  const adminSupabase = createAdminClient()

  try {
    // The entry must belong to this member, and a waitlist entry must still be
    // active (a removed one will never be charged).
    let entryQuery = adminSupabase
      .from(table)
      .select('id, user_id, registration_id, discount_code_id')
      .eq('id', entryId)
      .eq('user_id', userId)
    if (type === 'waitlist') {
      entryQuery = entryQuery.is('removed_at', null)
    }
    const { data: entry, error: entryError } = await entryQuery.maybeSingle()

    if (entryError) {
      logger.logAdminAction(
        'pending-discount-lookup-failed',
        'Failed to look up pending entry',
        { userId, type, entryId, error: entryError.message },
        auth.user.id,
        'error',
        entryError
      )
      return NextResponse.json({ error: 'Failed to look up entry' }, { status: 500 })
    }
    if (!entry) {
      return NextResponse.json(
        { error: type === 'waitlist' ? 'Active waitlist entry not found for this user' : 'Alternate registration not found for this user' },
        { status: 404 }
      )
    }

    let discountCode: DiscountCodeLookup | null = null

    if (normalizedCode) {
      const { data, error: codeError } = await adminSupabase
        .from('discount_codes')
        .select(`
          id,
          code,
          percentage,
          is_active,
          valid_from,
          valid_until,
          discount_categories (
            name,
            is_active
          )
        `)
        .eq('code', normalizedCode)
        .maybeSingle()
        // discount_codes.discount_category_id is a NOT NULL FK to discount_categories: one object.
        .overrideTypes<DiscountCodeLookup | null, { merge: false }>()

      if (codeError) {
        logger.logAdminAction(
          'pending-discount-code-lookup-failed',
          'Failed to look up discount code',
          { userId, type, entryId, code: normalizedCode, error: codeError.message },
          auth.user.id,
          'error',
          codeError
        )
        return NextResponse.json({ error: 'Failed to look up discount code' }, { status: 500 })
      }

      const invalidReason = getInvalidReason(data)
      if (invalidReason) {
        return NextResponse.json({ error: invalidReason }, { status: 400 })
      }
      discountCode = data
    }

    const { error: updateError } = await adminSupabase
      .from(table)
      .update({ discount_code_id: discountCode?.id ?? null })
      .eq('id', entry.id)
      .eq('user_id', userId)

    if (updateError) {
      logger.logAdminAction(
        'pending-discount-update-failed',
        'Failed to update discount code on pending entry',
        { userId, type, entryId, error: updateError.message },
        auth.user.id,
        'error',
        updateError
      )
      return NextResponse.json({ error: 'Failed to update discount code' }, { status: 500 })
    }

    logger.logAdminAction(
      discountCode ? 'pending-discount-set' : 'pending-discount-removed',
      discountCode
        ? `Set discount code ${discountCode.code} on ${type} entry`
        : `Removed discount code from ${type} entry`,
      {
        targetUserId: userId,
        type,
        entryId,
        registrationId: entry.registration_id,
        previousDiscountCodeId: entry.discount_code_id,
        discountCodeId: discountCode?.id ?? null,
      },
      auth.user.id
    )

    return NextResponse.json({
      success: true,
      discountCode: discountCode
        ? { id: discountCode.id, code: discountCode.code, percentage: discountCode.percentage }
        : null,
    })
  } catch (error) {
    logger.logAdminAction(
      'pending-discount-error',
      'Unexpected error updating pending discount',
      { userId, type, entryId, error: error instanceof Error ? error.message : String(error) },
      auth.user.id,
      'error',
      error
    )
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/** Same checks the member-facing validator applies, minus pricing (done at charge time). */
function getInvalidReason(code: DiscountCodeLookup | null): string | null {
  if (!code || !code.is_active) return 'Invalid discount code'
  if (!code.discount_categories?.is_active) return 'Discount code category is not active'
  const now = new Date()
  if (code.valid_from && new Date(code.valid_from) > now) return 'Discount code is not yet valid'
  if (code.valid_until && new Date(code.valid_until) < now) return 'Discount code has expired'
  return null
}
