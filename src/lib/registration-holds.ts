import { createAdminClient } from '@/lib/supabase/server'
import { getStripe } from '@/lib/stripe/server-client'
import { logger } from '@/lib/logging/logger'

type Supabase = ReturnType<typeof createAdminClient>

/**
 * A 'processing' registration holds its spot until the payment settles. A card
 * payment settles in seconds, so a row that has sat in 'processing' this long means
 * the user walked away (typically mid-3DS) and the PaymentIntent will never complete.
 */
export const STALE_PROCESSING_MS = 30 * 60 * 1000

// Stripe states where the payment can no longer complete without the user acting again.
const ABANDONED_INTENT_STATUSES = ['requires_payment_method', 'requires_confirmation', 'requires_action']

export interface StaleHoldResult {
  released: number
  /** Stripe says the payment succeeded but our row is still 'processing'; left alone for reconciliation. */
  needsReconciliation: number
  /** Still genuinely settling in Stripe (or unreadable); left alone. */
  stillHeld: number
  errors: string[]
}

/**
 * Release 'processing' registrations whose PaymentIntent is verifiably dead.
 *
 * Every row is checked against Stripe first: a payment that is still settling
 * ('processing') or already succeeded is never released. Dead intents are
 * cancelled, the registration is marked 'failed' (which frees the spot), and the
 * pending payment is marked 'cancelled' so the stale-cart sweep abandons its Xero staging rows.
 *
 * @param registrationId limit the sweep to one registration (used when it looks full)
 */
export async function releaseStaleProcessingHolds(
  supabase: Supabase,
  options: { registrationId?: string; olderThanMs?: number } = {}
): Promise<StaleHoldResult> {
  const result: StaleHoldResult = { released: 0, needsReconciliation: 0, stillHeld: 0, errors: [] }
  const cutoff = new Date(Date.now() - (options.olderThanMs ?? STALE_PROCESSING_MS)).toISOString()

  let query = supabase
    .from('user_registrations')
    .select('id, user_id, registration_id, stripe_payment_intent_id')
    .eq('payment_status', 'processing')
    .lt('updated_at', cutoff)
  if (options.registrationId) query = query.eq('registration_id', options.registrationId)

  const { data: rows, error } = await query
  if (error) {
    result.errors.push(error.message)
    return result
  }

  for (const row of rows ?? []) {
    try {
      let release = false
      const intentId = row.stripe_payment_intent_id as string | null

      if (!intentId) {
        // 'processing' is only ever set together with an intent id, so this row is corrupt.
        release = true
      } else {
        const intent = await getStripe().paymentIntents.retrieve(intentId)
        if (intent.status === 'succeeded') {
          result.needsReconciliation++
          logger.logPaymentProcessing(
            'stale-processing-needs-reconciliation',
            'Registration is still processing but its PaymentIntent succeeded; webhook may have been missed',
            { registrationRowId: row.id, userId: row.user_id, paymentIntentId: intentId },
            'warn'
          )
          continue
        }
        if (intent.status === 'canceled') {
          release = true
        } else if (ABANDONED_INTENT_STATUSES.includes(intent.status)) {
          await getStripe().paymentIntents.cancel(intentId)
          release = true
        }
      }

      if (!release) {
        result.stillHeld++
        continue
      }

      // Guard on status + intent so a row that moved on (paid, or a newer attempt) is untouched.
      let update = supabase
        .from('user_registrations')
        .update({ payment_status: 'failed', reservation_expires_at: null })
        .eq('id', row.id)
        .eq('payment_status', 'processing')
      update = intentId ? update.eq('stripe_payment_intent_id', intentId) : update.is('stripe_payment_intent_id', null)
      const { data: updated, error: updateError } = await update.select('id')
      if (updateError) throw new Error(updateError.message)

      if (updated && updated.length > 0) {
        result.released++
        if (intentId) {
          await supabase
            .from('payments')
            .update({ status: 'cancelled', updated_at: new Date().toISOString() })
            .eq('stripe_payment_intent_id', intentId)
            .eq('status', 'pending')
        }
        logger.logPaymentProcessing(
          'stale-processing-released',
          'Released stale processing registration hold',
          { registrationRowId: row.id, userId: row.user_id, registrationId: row.registration_id, paymentIntentId: intentId },
          'info'
        )
      }
    } catch (err) {
      result.stillHeld++
      result.errors.push(`${row.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return result
}
