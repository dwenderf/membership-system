import { createClient, createAdminClient } from '@/lib/supabase/server'

import { NextRequest, NextResponse } from 'next/server'
import { WaitlistPaymentService } from '@/lib/services/waitlist-payment-service'
import { RegistrationValidationService } from '@/lib/services/registration-validation-service'
import { logger } from '@/lib/logging/logger'
import { stageCaptainRosterChangeNotification } from '@/lib/email/captain-notifications'
import { stageAdminNewRegistrationNotification } from '@/lib/email/admin-notifications'
import { stageWaitlistSelectedEmail } from '@/lib/email/waitlist-notifications'
import { runAfterResponse } from '@/lib/run-after-response'

// POST /api/waitlists/[waitlistId]/select - Select a user from waitlist
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ waitlistId: string }> }
) {
  try {
    const supabase = await createClient()
    const adminSupabase = createAdminClient()

    // Check authentication
    const { data: { user: authUser } } = await supabase.auth.getUser()
    if (!authUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { waitlistId } = await params

    // Parse request body for optional price override
    const body = await request.json().catch(() => ({}))
    const overridePrice = body.overridePrice as number | undefined

    // Check if user is admin (captains are authorized further below, once we
    // know the waitlist entry's registration_id)
    const { data: userProfile } = await supabase
      .from('users')
      .select('is_admin')
      .eq('id', authUser.id)
      .single()

    const isAdmin = !!userProfile?.is_admin

    // Get waitlist entry details. Uses adminSupabase because a captain (who
    // is authorized explicitly below via registration_captains) has no RLS
    // grant to read another user's waitlist row — only the row owner and
    // admins do.
    const { data: waitlistEntry, error: waitlistError } = await adminSupabase
      .from('waitlists')
      .select(`
        id,
        user_id,
        registration_id,
        registration_category_id,
        discount_code_id,
        use_payment_plan,
        removed_at,
        users!waitlists_user_id_fkey (
          id,
          first_name,
          last_name,
          email,
          stripe_payment_method_id,
          setup_intent_status
        ),
        registrations!inner (
          id,
          name,
          season_id,
          required_membership_id,
          seasons:season_id (
            name,
            start_date,
            end_date
          )
        ),
        registration_categories!inner (
          id,
          custom_name,
          price,
          accounting_code,
          required_membership_id,
          categories (
            name
          )
        )
      `)
      .eq('id', waitlistId)
      .single()

    if (waitlistError || !waitlistEntry) {
      return NextResponse.json({ error: 'Waitlist entry not found' }, { status: 404 })
    }

    // Check if already removed from waitlist
    if (waitlistEntry.removed_at) {
      return NextResponse.json({
        error: 'This waitlist entry has already been processed'
      }, { status: 400 })
    }

    // Admins are always authorized; otherwise require a captain of this registration
    let isAuthorized = isAdmin

    if (!isAuthorized) {
      const { data: captainship } = await supabase
        .from('registration_captains')
        .select('id')
        .eq('user_id', authUser.id)
        .eq('registration_id', waitlistEntry.registration_id)
        .maybeSingle()
      isAuthorized = !!captainship
    }

    if (!isAuthorized) {
      return NextResponse.json({ error: 'Admin or captain access required' }, { status: 403 })
    }

    // Extract related data
    const user = Array.isArray(waitlistEntry.users) ? waitlistEntry.users[0] : waitlistEntry.users
    const registration = Array.isArray(waitlistEntry.registrations) ? waitlistEntry.registrations[0] : waitlistEntry.registrations
    const category = Array.isArray(waitlistEntry.registration_categories) ? waitlistEntry.registration_categories[0] : waitlistEntry.registration_categories
    const masterCategory = category?.categories ? (Array.isArray(category.categories) ? category.categories[0] : category.categories) : null

    const categoryName = masterCategory?.name || category?.custom_name || 'Unknown Category'

    // Validate override price if provided
    if (overridePrice !== undefined) {
      if (overridePrice < 0 || overridePrice > category.price) {
        return NextResponse.json({
          error: `Override price must be between $0.00 and $${(category.price / 100).toFixed(2)}`
        }, { status: 400 })
      }
    }

    // Validate that user doesn't already have an active registration
    // Note: We only check for duplicate registrations here, NOT payment method
    // Payment method validation happens in WaitlistPaymentService AFTER discount calculation
    // This ensures 100% discounts don't incorrectly require payment methods
    const validationResult = await RegistrationValidationService.canUserRegister(
      supabase,
      waitlistEntry.user_id,
      waitlistEntry.registration_id
    )

    if (!validationResult.canRegister) {
      return NextResponse.json({
        error: validationResult.error || 'Cannot register for this event'
      }, { status: 400 })
    }

    // Check membership eligibility using hierarchical validation
    // Users can qualify with EITHER registration-level OR category-level membership
    const registrationMembershipId = registration.required_membership_id || null
    const categoryMembershipId = category.required_membership_id || null

    if (registrationMembershipId || categoryMembershipId) {
      // The `seasons` relation is a single joined object at runtime; the untyped
      // client can't infer relation cardinality and types it as an array.
      const season = registration.seasons as unknown as { end_date: string } | null

      // Use adminSupabase: this checks the WAITLISTED user's memberships, not the
      // admin's, and RLS would otherwise hide another user's rows.
      const membershipValidation = await RegistrationValidationService.validateMembershipRequirementAsync(
        adminSupabase,
        registrationMembershipId,
        categoryMembershipId,
        waitlistEntry.user_id,
        season?.end_date ?? ''
      )

      if (!membershipValidation.hasRequiredMembership) {
        return NextResponse.json({
          error: membershipValidation.error || 'Required membership not found'
        }, { status: 400 })
      }
    }

    try {
      // Charge the user
      const chargeResult = await WaitlistPaymentService.chargeWaitlistUser(
        waitlistEntry.user_id,
        waitlistEntry.registration_id,
        waitlistEntry.registration_category_id,
        categoryName,
        waitlistEntry.discount_code_id || undefined,
        overridePrice,
        { usePaymentPlan: waitlistEntry.use_payment_plan === true }
      )

      if (!chargeResult.success) {
        throw new Error('Payment failed')
      }

      // Create user registration record using admin client to bypass RLS
      logger.logPaymentProcessing('waitlist-registration-create-attempt', 'Creating user_registrations record (waitlist selection path)', {
        waitlistId,
        userId: waitlistEntry.user_id,
        registrationId: waitlistEntry.registration_id,
        categoryId: waitlistEntry.registration_category_id,
        paymentStatus: 'paid',
        isPaymentPlan: chargeResult.isPaymentPlan
      }, 'debug')
      const { data: userRegistration, error: registrationError } = await adminSupabase
        .from('user_registrations')
        .insert({
          user_id: waitlistEntry.user_id,
          registration_id: waitlistEntry.registration_id,
          registration_category_id: waitlistEntry.registration_category_id,
          registration_fee: overridePrice !== undefined ? overridePrice : category.price,
          // Net amount owed after discounts, as checkout stores it — for a payment plan that's the
          // plan total, not installment 1. Roster summaries compute discounts as fee - amount_paid.
          amount_paid: chargeResult.isPaymentPlan ? chargeResult.totalAmount : chargeResult.amountCharged,
          payment_status: 'paid',
          payment_id: chargeResult.paymentId,
          registered_at: new Date().toISOString(),
          stripe_payment_intent_id: chargeResult.paymentIntentId,
          // Payment plans are found through this link (payment_plan_summary, outstanding balance).
          // Set here rather than in the webhook so it can't race the registration insert.
          ...(chargeResult.isPaymentPlan && { xero_invoice_id: chargeResult.xeroInvoiceId }),
        })
        .select()
        .single()

      if (registrationError) {
        logger.logSystem('registration-creation-failed', 'Failed to create registration after payment', {
          waitlistId,
          userId: waitlistEntry.user_id,
          paymentId: chargeResult.paymentId,
          error: registrationError.message
        })

        return NextResponse.json({
          error: 'Payment succeeded but registration creation failed. Please contact support.',
          paymentId: chargeResult.paymentId
        }, { status: 500 })
      }

      // Mark waitlist entry as removed and record who selected them
      const { error: updateError } = await adminSupabase
        .from('waitlists')
        .update({
          removed_at: new Date().toISOString(),
          selected_by_admin_id: authUser.id
        })
        .eq('id', waitlistId)

      if (updateError) {
        logger.logSystem('waitlist-removal-failed', 'Failed to mark waitlist entry as removed', {
          waitlistId,
          error: updateError.message
        })
      }

      // Notify after the response so Vercel doesn't freeze mid-send (#395)
      const now = new Date().toISOString()
      const registrationId = waitlistEntry.registration_id
      const selectedUserId = waitlistEntry.user_id
      const paymentId = chargeResult.paymentId ?? null
      const categoryId = waitlistEntry.registration_category_id
      const amountCharged = chargeResult.amountCharged
      const paymentPlanDetails = {
        isPaymentPlan: chargeResult.isPaymentPlan,
        totalAmount: chargeResult.totalAmount,
        paymentPlanFallback: chargeResult.paymentPlanFallback,
      }
      runAfterResponse(
        'waitlist-selection-notifications',
        async () => {
          await Promise.all([
            stageCaptainRosterChangeNotification(
              registrationId,
              selectedUserId,
              'selected from waitlist',
              categoryName,
              now,
              amountCharged
            ).catch((err) => logger.logSystem('waitlist-selection-captain-notify', 'Captain notification failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) }, 'warn')),
            stageAdminNewRegistrationNotification(
              registrationId,
              selectedUserId,
              paymentId,
              categoryId,
              'registration',
              now,
              amountCharged
            ).catch((err) => logger.logSystem('waitlist-selection-admin-notify', 'Admin notification failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) }, 'warn')),
            stageWaitlistSelectedEmail(
              registrationId,
              selectedUserId,
              paymentId,
              categoryId,
              amountCharged,
              paymentPlanDetails
            ).catch((err) => logger.logSystem('waitlist-selection-member-notify', 'Member notification failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) }, 'warn')),
          ])
        },
        { registrationId, userId: selectedUserId, waitlistId }
      )
      logger.logSystem('waitlist-selection-success', 'Successfully selected user from waitlist', {
        waitlistId,
        userId: waitlistEntry.user_id,
        registrationId: waitlistEntry.registration_id,
        categoryId: waitlistEntry.registration_category_id,
        amountCharged: chargeResult.amountCharged,
        isPaymentPlan: chargeResult.isPaymentPlan,
        paymentPlanFallback: chargeResult.paymentPlanFallback,
        selectedBy: authUser.id
      })

      return NextResponse.json({
        success: true,
        message: 'User successfully selected from waitlist',
        userRegistration: {
          id: userRegistration.id,
          userId: waitlistEntry.user_id,
          userName: `${user.first_name} ${user.last_name}`,
          amountCharged: chargeResult.amountCharged,
          totalAmount: chargeResult.totalAmount,
          isPaymentPlan: chargeResult.isPaymentPlan,
          paymentPlanFallback: chargeResult.paymentPlanFallback,
          registrationName: registration.name,
          categoryName: categoryName
        }
      })

    } catch (error) {
      logger.logSystem('waitlist-selection-error', 'Error processing waitlist selection', {
        waitlistId,
        userId: waitlistEntry.user_id,
        error: error instanceof Error ? error.message : String(error)
      })

      return NextResponse.json({
        error: error instanceof Error ? error.message : 'Failed to process waitlist selection'
      }, { status: 500 })
    }

  } catch (error) {
    logger.logSystem('waitlist-selection-error', 'Unexpected error in waitlist selection', {
      waitlistId: 'unknown',
      error: error instanceof Error ? error.message : String(error)
    })

    return NextResponse.json({
      error: 'Internal server error'
    }, { status: 500 })
  }
}
