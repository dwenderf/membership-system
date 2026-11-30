import { NextRequest, NextResponse } from 'next/server'
import { createClient, createAdminClient } from '@/lib/supabase/server'
import { logger } from '@/lib/logging/logger'

// Hold granted once the user is about to submit payment: long enough to cover 3DS and slow settlement.
const COMMIT_HOLD_SECONDS = 15 * 60

/**
 * Called by the browser just before stripe.confirmPayment. Extends the caller's
 * reservation, or re-takes it if it lapsed and a spot is still free. If the spot
 * is gone it answers 409 so the form never submits a payment for a full category.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { registrationId, categoryId } = (await request.json()) ?? {}
    if (!registrationId || !categoryId) {
      return NextResponse.json({ error: 'Missing required fields: registrationId, categoryId' }, { status: 400 })
    }

    const adminSupabase = createAdminClient()
    const { data, error } = await adminSupabase.rpc('commit_registration_spot', {
      p_user_id: user.id,
      p_registration_id: registrationId,
      p_category_id: categoryId,
      p_hold_seconds: COMMIT_HOLD_SECONDS,
    })

    if (error || !data) {
      logger.logPaymentProcessing('commit-registration-spot-error', 'commit_registration_spot failed', { userId: user.id, registrationId, categoryId, error: error?.message }, 'error', error ?? undefined)
      return NextResponse.json({ error: 'Failed to confirm your spot' }, { status: 500 })
    }

    const result = data as { ok: boolean; reason?: string; expires_at?: string }
    if (!result.ok) {
      const message =
        result.reason === 'full'
          ? 'Sorry, this spot was released and the category is now full. You have not been charged.'
          : result.reason === 'already_paid'
            ? 'You are already registered for this event. You have not been charged again.'
            : result.reason === 'processing'
              ? 'A payment for this event is already in progress. Please wait for it to complete. You have not been charged again.'
              : 'We could not find your reservation. Please start the registration again. You have not been charged.'
      return NextResponse.json({ error: message, reason: result.reason }, { status: 409 })
    }

    return NextResponse.json({ success: true, expiresAt: result.expires_at ?? null })
  } catch (error) {
    logger.logPaymentProcessing('commit-registration-spot-exception', 'Unexpected error', { error: error instanceof Error ? error.message : String(error) }, 'error', error instanceof Error ? error : undefined)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
