import { LoopsClient, EventProperties, TransactionalVariables, APIError } from 'loops'
import { formatDate } from '@/lib/date-utils'

import { createAdminClient } from '@/lib/supabase/server'
import { getWelcomeMessage } from '@/lib/organization'
import { getTestEmailPrefix } from '@/lib/email/environment'
import { Json } from '@/types/database'
import { logger } from '@/lib/logging/logger'

/** The Loops SDK's response types don't model the `id` field the API actually
 * returns on success — this reflects the real (undocumented) runtime shape. */
interface LoopsResponseWithId {
  id?: string
}

// Email event types
export const EMAIL_EVENTS = {
  MEMBERSHIP_PURCHASED: 'membership.purchased',
  MEMBERSHIP_EXPIRING: 'membership.expiring',
  MEMBERSHIP_EXPIRED: 'membership.expired',
  REGISTRATION_COMPLETED: 'registration.completed',
  WAITLIST_ADDED: 'waitlist.added',
  WAITLIST_SELECTED: 'waitlist.selected',
  WAITLIST_REMOVED: 'waitlist.removed',
  ALTERNATE_REGISTERED: 'alternate.registered',
  PAYMENT_FAILED: 'payment.failed',
  REFUND_PROCESSED: 'refund.processed',
  WELCOME: 'user.welcome',
  ACCOUNT_DELETED: 'account.deleted',
  EMAIL_CHANGE_CONFIRMED: 'email_change_confirmed',
  PAYMENT_PLAN_PRE_NOTIFICATION: 'payment_plan.pre_notification',
  PAYMENT_PLAN_PAYMENT_PROCESSED: 'payment_plan.payment_processed',
  PAYMENT_PLAN_PAYMENT_FAILED: 'payment_plan.payment_failed',
  PAYMENT_PLAN_COMPLETED: 'payment_plan.completed',
  CAPTAIN_ASSIGNED: 'captain.assigned',
  CAPTAIN_REMOVED: 'captain.removed',
  CAPTAIN_ROSTER_CHANGE: 'captain.roster_change',
  ADMIN_NEW_REGISTRATION: 'admin.new_registration',
  ADMIN_REFUND_NOTIFICATION: 'admin.refund_notification',
  ADMIN_PAYMENT_PLAN_FAILURE: 'admin.payment_plan_failure',
  TEAM_MESSAGE: 'team.message',
} as const

export type EmailEventType = typeof EMAIL_EVENTS[keyof typeof EMAIL_EVENTS]

interface EmailData {
  [key: string]: Json
}

interface SendEmailOptions {
  userId: string
  email: string
  eventType: EmailEventType
  subject: string
  templateId?: string
  data?: EmailData
  triggeredBy?: 'user_action' | 'admin_send' | 'automated'
  triggeredByUserId?: string
}

class EmailService {
  private loops: LoopsClient | null

  constructor() {
    const apiKey = process.env.LOOPS_API_KEY
    if (!apiKey || apiKey === 'your_loops_api_key') {
      logger.logSystem(
        'loops-not-configured',
        'LOOPS_API_KEY not configured. Email sending will be disabled.',
        undefined,
        'warn'
      )
      this.loops = null
    } else {
      this.loops = new LoopsClient(apiKey)
    }
  }

  /**
   * Send a transactional email immediately (bypasses queue).
   *
   * This method sends emails directly to Loops API without queuing.
   * Emails are logged to email_logs with status='sent' or 'failed' for tracking.
   *
   * For queued emails (recommended), use emailStagingManager.stageEmail() instead.
   */
  async sendEmailImmediately(options: SendEmailOptions): Promise<{
    success: boolean
    loopsEventId?: string
    error?: string
  }> {
    const {
      userId,
      email,
      eventType,
      subject: rawSubject,
      templateId,
      data = {},
      triggeredBy = 'automated',
      triggeredByUserId
    } = options

    const testEmailPrefix = getTestEmailPrefix()
    const subject = `${testEmailPrefix}${rawSubject}`

    try {
      // If Loops is not configured, log to database and console for development tracking
      if (!this.loops) {
        logger.logSystem(
          'email-not-sent-loops-unconfigured',
          'Email would be sent (Loops not configured)',
          { to: email, subject, eventType, data }
        )

        // Still log to email_logs so developers can track what would have been sent
        await this.logEmailToDatabase({
          userId,
          email,
          eventType,
          subject: rawSubject,
          templateId,
          status: 'failed',
          triggeredBy,
          triggeredByUserId,
          data,
          bounceReason: 'Loops not configured - development mode'
        })

        return {
          success: false,
          error: 'Loops not configured - email not sent'
        }
      }

      // Send email via Loops.so
      let loopsResponse
      if (templateId) {
        // Send using a template
        // Clean data to ensure no undefined values
        const cleanData = Object.fromEntries(
          Object.entries(data).filter(([, value]) => value !== undefined)
        )

        loopsResponse = await this.loops.sendTransactionalEmail({
          transactionalId: templateId,
          email: email,
          dataVariables: { ...cleanData, testEmailPrefix } as TransactionalVariables
        })
      } else {
        // Send as a basic contact event (for triggering automations)
        loopsResponse = await this.loops.sendEvent({
          email: email,
          eventName: eventType,
          eventProperties: {
            subject,
            ...data
          } as EventProperties
        })
      }

      // Determine success/failure based on Loops response
      const sendSucceeded = loopsResponse && 'success' in loopsResponse && loopsResponse.success
      const loopsEventId = sendSucceeded ? (loopsResponse as LoopsResponseWithId).id : undefined

      // Log to email_logs for tracking (even for immediate sends).
      // Awaited so the insert isn't cut off when the caller returns (#395).
      // A log failure does not fail the send — see logEmailToDatabase.
      await this.logEmailToDatabase({
        userId,
        email,
        eventType,
        subject: rawSubject,
        templateId,
        status: sendSucceeded ? 'sent' : 'failed',
        triggeredBy,
        triggeredByUserId,
        data,
        loopsEventId,
        bounceReason: sendSucceeded ? undefined : 'Failed to send via Loops'
      })

      if (sendSucceeded) {
        return {
          success: true,
          loopsEventId
        }
      } else {
        return {
          success: false,
          error: 'Failed to send via Loops'
        }
      }

    } catch (error) {
      const loopsErrorDetails = (error && typeof error === 'object' && 'json' in error)
        ? (error as { json?: unknown }).json
        : undefined

      logger.logSystem(
        'email-send-failed',
        'Email sending failed',
        {
          userId,
          email,
          eventType,
          error: error instanceof Error ? error.message : String(error),
          loopsErrorDetails
        },
        'error'
      )

      // Queue as pending so the cron retries it — transient failures (network,
      // socket closed) should recover on the next run without losing the email.
      await this.logEmailToDatabase({
        userId,
        email,
        eventType,
        subject: rawSubject,
        templateId,
        status: 'pending',
        triggeredBy,
        triggeredByUserId,
        data,
        bounceReason: error instanceof Error ? error.message : 'Unknown error'
      })

      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      }
    }
  }

  /**
   * Helper method to log email sends to the database
   *
   * Extracted to reduce code duplication between success/failure paths.
   * Logs are used for tracking and debugging email delivery.
   */
  private async logEmailToDatabase(params: {
    userId: string
    email: string
    eventType: EmailEventType
    subject: string
    templateId?: string
    status: 'sent' | 'failed' | 'pending'
    triggeredBy?: 'user_action' | 'admin_send' | 'automated'
    triggeredByUserId?: string
    data?: EmailData
    loopsEventId?: string
    bounceReason?: string
  }): Promise<void> {
    try {
      const supabase = createAdminClient()
      const { error } = await supabase
        .from('email_logs')
        .insert({
          user_id: params.userId,
          email_address: params.email,
          event_type: params.eventType,
          subject: params.subject,
          template_id: params.templateId,
          status: params.status,
          triggered_by: params.triggeredBy,
          triggered_by_user_id: params.triggeredByUserId,
          email_data: params.data,
          loops_event_id: params.loopsEventId || null,
          bounce_reason: params.bounceReason || null,
          // Omit sent_at for pending rows so the DB DEFAULT NOW() applies —
          // explicitly passing null would violate the NOT NULL constraint.
          ...(params.status !== 'pending' && { sent_at: new Date().toISOString() })
        })

      if (error) {
        // Loudly report — a missing email_logs row is how we lose visibility
        // into delivery (#395) — but do not throw. The Loops send (if any)
        // already happened; failing the caller over a log insert would turn a
        // successful delivery into an error response and risk retries/dupes.
        logger.logSystem(
          'email-log-to-database-failed',
          'Failed to log email to database',
          {
            userId: params.userId,
            email: params.email,
            eventType: params.eventType,
            status: params.status,
            error: error.message,
            code: error.code,
          },
          'error'
        )
      }
    } catch (logError) {
      logger.logSystem(
        'email-log-to-database-failed',
        'Failed to log email to database',
        { userId: params.userId, email: params.email, eventType: params.eventType, error: logError instanceof Error ? logError.message : String(logError) },
        'error',
        logError
      )
      // Don't throw - we don't want to fail a successful send just because logging failed
    }
  }

  /**
   * Send membership purchase confirmation email immediately (bypasses queue)
   */
  async sendMembershipPurchaseConfirmation(options: {
    userId: string
    email: string
    userName: string
    membershipName: string
    amount: number
    durationMonths: number
    validFrom: string
    validUntil: string
    paymentIntentId: string
    triggeredBy?: 'user_action' | 'admin_send' | 'automated'
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.MEMBERSHIP_PURCHASED,
      subject: `Membership Purchase Confirmation - ${options.membershipName}`,
      triggeredBy: options.triggeredBy || 'user_action',
      templateId: process.env.LOOPS_MEMBERSHIP_PURCHASE_TEMPLATE_ID,
      data: {
        userName: options.userName,
        membershipName: options.membershipName,
        amount: (options.amount / 100).toFixed(2),
        durationMonths: options.durationMonths,
        validFrom: options.validFrom,
        validUntil: options.validUntil,
        paymentIntentId: options.paymentIntentId,
        purchaseDate: formatDate(new Date()),
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Send welcome email to new users immediately (bypasses queue)
   */
  async sendWelcomeEmail(options: {
    userId: string
    email: string
    userName: string
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.WELCOME,
      subject: getWelcomeMessage(),
      triggeredBy: 'automated',
      data: {
        userName: options.userName,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`,
        membershipUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user/memberships`
      }
    })
  }

  /**
   * Send account deletion confirmation email immediately (bypasses queue)
   */
  async sendAccountDeletionConfirmation(options: {
    userId: string
    email: string
    userName: string
    deletedAt: string
    supportEmail?: string
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.ACCOUNT_DELETED,
      subject: 'Account Deletion Confirmation',
      triggeredBy: 'user_action',
      data: {
        userName: options.userName,
        deletedAt: formatDate(new Date(options.deletedAt)),
        supportEmail: options.supportEmail || 'privacy@nycpha.org',
        loginUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/auth/login`,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Delete a contact from Loops during account deletion. Contacts here are
   * only ever created implicitly (via sendTransactionalEmail/sendEvent) and
   * are identified by email - this app never sets a userId property on them -
   * so deletion has to key on email too, or it silently 404s and never
   * deletes anything. Treats a contact that's already gone (e.g. a retried
   * deletion) as success.
   */
  async deleteLoopsContact(email: string): Promise<void> {
    if (!this.loops) return

    try {
      await this.loops.deleteContact({ email })
    } catch (error) {
      if (error instanceof APIError && error.statusCode === 404) {
        return
      }
      throw error
    }
  }

  /**
   * Send registration confirmation email immediately (bypasses queue)
   */
  async sendRegistrationConfirmation(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    categoryName: string
    seasonName: string
    amount: number
    paymentIntentId: string
    triggeredBy?: 'user_action' | 'admin_send' | 'automated'
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.REGISTRATION_COMPLETED,
      subject: `Registration Confirmed - ${options.registrationName}`,
      triggeredBy: options.triggeredBy || 'user_action',
      templateId: process.env.LOOPS_REGISTRATION_CONFIRMATION_TEMPLATE_ID,
      data: {
        userName: options.userName,
        registrationName: options.registrationName,
        categoryName: options.categoryName,
        seasonName: options.seasonName,
        amount: (options.amount / 100).toFixed(2),
        registrationDate: formatDate(new Date()),
        paymentIntentId: options.paymentIntentId,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Send waitlist added notification email immediately (bypasses queue)
   */
  async sendWaitlistAddedNotification(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    categoryName: string
    seasonName: string
    position: number
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.WAITLIST_ADDED,
      subject: `Added to Waitlist - ${options.registrationName}`,
      triggeredBy: 'user_action',
      templateId: process.env.LOOPS_WAITLIST_ADDED_TEMPLATE_ID,
      data: {
        userName: options.userName,
        registrationName: options.registrationName,
        categoryName: options.categoryName,
        seasonName: options.seasonName,
        waitlistDate: formatDate(new Date()),
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Send waitlist selected confirmation email immediately (bypasses queue)
   */
  async sendWaitlistSelectedNotification(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    categoryName: string
    seasonName: string
    amountCharged: number
    paymentIntentId?: string
    discountApplied?: string
    /** Payment-plan description (plan started, or chosen but unavailable); otherwise blank (#442). */
    paymentPlanInfo?: string
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.WAITLIST_SELECTED,
      subject: `Selected from Waitlist - ${options.registrationName}`,
      triggeredBy: 'admin_send',
      templateId: process.env.LOOPS_WAITLIST_SELECTED_TEMPLATE_ID,
      data: {
        userName: options.userName,
        registrationName: options.registrationName,
        categoryName: options.categoryName,
        seasonName: options.seasonName,
        amount: (options.amountCharged / 100).toFixed(2), // Loops expects 'amount' not 'amountCharged'
        purchaseDate: formatDate(new Date()), // Loops expects 'purchaseDate' not 'paymentDate'
        paymentIntentId: options.paymentIntentId || 'N/A',
        discountApplied: options.discountApplied || '',
        // `amount` above is what was charged today (installment 1 on a payment plan)
        paymentPlanInfo: options.paymentPlanInfo || '',
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user/registrations`
      }
    })
  }

  /**
   * Send waitlist removed notification email immediately (bypasses queue).
   * Used uniformly whether the removal was self-service, captain-initiated, or admin-initiated.
   */
  async sendWaitlistRemovedNotification(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    categoryName: string
    seasonName: string
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.WAITLIST_REMOVED,
      subject: `Removed from Waitlist - ${options.registrationName}`,
      triggeredBy: 'user_action',
      templateId: process.env.LOOPS_WAITLIST_REMOVED_TEMPLATE_ID,
      data: {
        userName: options.userName,
        registrationName: options.registrationName,
        categoryName: options.categoryName,
        seasonName: options.seasonName,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user/registrations`
      }
    })
  }

  /**
   * Send alternate registration confirmation email immediately (bypasses queue).
   * Sent to the member who signed up as an alternate (#397). Not gated on
   * email preferences — like waitlist confirmations, this is a transactional
   * receipt for the member's own action.
   */
  async sendAlternateRegistrationConfirmation(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    seasonName: string
    registeredAt: string
    alternatePrice: number
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.ALTERNATE_REGISTERED,
      subject: `Alternate Registration Confirmed - ${options.registrationName}`,
      triggeredBy: 'user_action',
      templateId: process.env.LOOPS_ALTERNATE_REGISTRATION_CONFIRMATION_TEMPLATE_ID,
      data: {
        userName: options.userName,
        registrationName: options.registrationName,
        seasonName: options.seasonName,
        categoryName: 'Alternate',
        registrationDate: formatDate(new Date(options.registeredAt)),
        alternatePrice: (options.alternatePrice / 100).toFixed(2),
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Send refund processed notification email immediately (bypasses queue)
   */
  async sendRefundNotification(options: {
    userId: string
    email: string
    userName: string
    refundAmount: number
    originalAmount: number
    reason?: string
    paymentDate: string
    invoiceNumber?: string
    refundDate?: string
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.REFUND_PROCESSED,
      subject: `Refund Processed - $${(options.refundAmount / 100).toFixed(2)}`,
      triggeredBy: 'admin_send',
      templateId: process.env.LOOPS_REFUND_TEMPLATE_ID,
      data: {
        userName: options.userName,
        refundAmount: (options.refundAmount / 100).toFixed(2),
        originalAmount: (options.originalAmount / 100).toFixed(2),
        reason: options.reason || 'Refund processed by administrator',
        paymentDate: options.paymentDate,
        invoiceNumber: options.invoiceNumber || 'N/A',
        refundDate: options.refundDate || formatDate(new Date()),
        supportEmail: process.env.SUPPORT_EMAIL || 'support@example.com',
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Send payment plan pre-notification email (3 days before charge) immediately (bypasses queue)
   */
  async sendPaymentPlanPreNotification(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    installmentNumber: number
    totalInstallments: number
    installmentAmount: number
    nextPaymentDate: string
    amountPaid: number
    remainingBalance: number
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.PAYMENT_PLAN_PRE_NOTIFICATION,
      subject: `Upcoming Payment Plan Installment - ${options.registrationName}`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_PAYMENT_PLAN_PRE_NOTIFICATION_TEMPLATE_ID,
      data: {
        user_name: options.userName,
        registration_name: options.registrationName,
        installment_number: options.installmentNumber,
        total_installments: options.totalInstallments,
        installment_amount: `$${(options.installmentAmount / 100).toFixed(2)}`,
        next_payment_date: formatDate(new Date(options.nextPaymentDate)),
        amount_paid: `$${(options.amountPaid / 100).toFixed(2)}`,
        remaining_balance: `$${(options.remainingBalance / 100).toFixed(2)}`,
        account_settings_url: `${process.env.NEXT_PUBLIC_SITE_URL}/user/account`
      }
    })
  }

  /**
   * Send payment plan payment processed email immediately (bypasses queue)
   */
  async sendPaymentPlanPaymentProcessed(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    installmentNumber: number
    totalInstallments: number
    installmentAmount: number
    paymentDate: string
    amountPaid: number
    remainingBalance: number
    nextPaymentDate?: string
    isFinalPayment: boolean
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.PAYMENT_PLAN_PAYMENT_PROCESSED,
      subject: `Payment Plan Installment Processed - ${options.registrationName}`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_PAYMENT_PLAN_PAYMENT_PROCESSED_TEMPLATE_ID,
      data: {
        user_name: options.userName,
        registration_name: options.registrationName,
        installment_number: options.installmentNumber,
        total_installments: options.totalInstallments,
        installment_amount: `$${(options.installmentAmount / 100).toFixed(2)}`,
        payment_date: formatDate(new Date(options.paymentDate)),
        amount_paid: `$${(options.amountPaid / 100).toFixed(2)}`,
        remaining_balance: `$${(options.remainingBalance / 100).toFixed(2)}`,
        has_next_payment: !!options.nextPaymentDate && !options.isFinalPayment,
        next_payment_date: (options.nextPaymentDate && !options.isFinalPayment)
          ? formatDate(new Date(options.nextPaymentDate))
          : 'No more payments due',
        is_final_payment: options.isFinalPayment,
        dashboard_url: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Send payment plan payment failed email immediately (bypasses queue)
   */
  async sendPaymentPlanPaymentFailed(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    installmentNumber: number
    totalInstallments: number
    installmentAmount: number
    scheduledDate: string
    failureReason: string
    remainingRetries: number
    amountPaid: number
    remainingBalance: number
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.PAYMENT_PLAN_PAYMENT_FAILED,
      subject: `Action Required: Payment Plan Installment Failed - ${options.registrationName}`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_PAYMENT_PLAN_PAYMENT_FAILED_TEMPLATE_ID,
      data: {
        user_name: options.userName,
        registration_name: options.registrationName,
        installment_number: options.installmentNumber,
        total_installments: options.totalInstallments,
        installment_amount: `$${(options.installmentAmount / 100).toFixed(2)}`,
        scheduled_date: formatDate(new Date(options.scheduledDate)),
        failure_reason: options.failureReason,
        remaining_retries: options.remainingRetries,
        amount_paid: `$${(options.amountPaid / 100).toFixed(2)}`,
        remaining_balance: `$${(options.remainingBalance / 100).toFixed(2)}`,
        account_settings_url: `${process.env.NEXT_PUBLIC_SITE_URL}/user/account`
      }
    })
  }

  /**
   * Send captain roster change notification immediately (bypasses queue)
   */
  async sendCaptainRosterChangeNotification(options: {
    captainUserId: string
    captainEmail: string
    captainName: string
    playerName: string
    registrationName: string
    seasonName: string
    categoryName: string
    changeType: string
    registrationDateTime: string
    paidAmount: string
    rosterUrl: string
  }) {
    return this.sendEmailImmediately({
      userId: options.captainUserId,
      email: options.captainEmail,
      eventType: EMAIL_EVENTS.CAPTAIN_ROSTER_CHANGE,
      subject: `Roster Update: ${options.playerName} ${options.changeType} – ${options.registrationName}`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_CAPTAIN_ROSTER_CHANGE_TEMPLATE_ID,
      data: {
        captainName: options.captainName,
        playerName: options.playerName,
        registrationName: options.registrationName,
        seasonName: options.seasonName,
        categoryName: options.categoryName,
        changeType: options.changeType,
        registrationDateTime: options.registrationDateTime,
        paidAmount: options.paidAmount,
        rosterUrl: options.rosterUrl,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`,
      }
    })
  }

  /**
   * Send admin new registration notification immediately (bypasses queue)
   */
  async sendAdminNewRegistrationNotification(options: {
    adminUserId: string
    adminEmail: string
    adminName: string
    playerName: string
    registrationName: string
    seasonName: string
    categoryName: string
    registrationDateTime: string
    paidAmount: string
    invoiceUrl: string
    rosterUrl: string
    /** Opening sentence of the body (Loops `summaryLine`), e.g. "A player has joined the waitlist." */
    summaryLine: string
  }) {
    return this.sendEmailImmediately({
      userId: options.adminUserId,
      email: options.adminEmail,
      eventType: EMAIL_EVENTS.ADMIN_NEW_REGISTRATION,
      subject: `New Registration: ${options.playerName} – ${options.registrationName}`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_ADMIN_NEW_REGISTRATION_TEMPLATE_ID,
      data: {
        adminName: options.adminName,
        playerName: options.playerName,
        registrationName: options.registrationName,
        seasonName: options.seasonName,
        categoryName: options.categoryName,
        registrationDateTime: options.registrationDateTime,
        paidAmount: options.paidAmount,
        invoiceUrl: options.invoiceUrl,
        rosterUrl: options.rosterUrl,
        summaryLine: options.summaryLine,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`,
      }
    })
  }

  /**
   * Send admin refund notification immediately (bypasses queue)
   */
  async sendAdminRefundNotification(options: {
    adminUserId: string
    adminEmail: string
    adminName: string
    playerName: string
    registrationName: string
    seasonName: string
    refundAmount: string
    originalAmount: string
    invoiceUrl: string
  }) {
    return this.sendEmailImmediately({
      userId: options.adminUserId,
      email: options.adminEmail,
      eventType: EMAIL_EVENTS.ADMIN_REFUND_NOTIFICATION,
      subject: `Refund Processed: ${options.playerName} – ${options.registrationName} ($${options.refundAmount})`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_ADMIN_REFUND_TEMPLATE_ID,
      data: {
        adminName: options.adminName,
        playerName: options.playerName,
        registrationName: options.registrationName,
        seasonName: options.seasonName,
        refundAmount: options.refundAmount,
        originalAmount: options.originalAmount,
        invoiceUrl: options.invoiceUrl,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`,
      }
    })
  }

  /**
   * Send admin payment plan failure notification immediately (bypasses queue)
   */
  async sendAdminPaymentPlanFailureNotification(options: {
    adminUserId: string
    adminEmail: string
    adminName: string
    userName: string
    registrationName: string
    seasonName: string
    installmentNumber: number
    totalInstallments: number
    installmentAmount: string
    failureReason: string
    attemptSummary: string
    userUrl: string
    scheduledDate: string
    amountPaid: string
    remainingBalance: string
  }) {
    return this.sendEmailImmediately({
      userId: options.adminUserId,
      email: options.adminEmail,
      eventType: EMAIL_EVENTS.ADMIN_PAYMENT_PLAN_FAILURE,
      subject: `Payment Plan Failure: ${options.userName} – ${options.registrationName}`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_ADMIN_PAYMENT_PLAN_FAILURE_TEMPLATE_ID,
      data: {
        adminName: options.adminName,
        userName: options.userName,
        registrationName: options.registrationName,
        seasonName: options.seasonName,
        installmentNumber: options.installmentNumber,
        totalInstallments: options.totalInstallments,
        installmentAmount: options.installmentAmount,
        failureReason: options.failureReason,
        attemptSummary: options.attemptSummary,
        userUrl: options.userUrl,
        scheduledDate: options.scheduledDate,
        amountPaid: options.amountPaid,
        remainingBalance: options.remainingBalance,
        dashboardUrl: `${process.env.NEXT_PUBLIC_SITE_URL}/user`,
      }
    })
  }

  /**
   * Send payment plan completed email immediately (bypasses queue)
   */
  async sendPaymentPlanCompleted(options: {
    userId: string
    email: string
    userName: string
    registrationName: string
    totalAmount: number
    totalInstallments: number
    planStartDate: string
    completionDate: string
  }) {
    return this.sendEmailImmediately({
      userId: options.userId,
      email: options.email,
      eventType: EMAIL_EVENTS.PAYMENT_PLAN_COMPLETED,
      subject: `Payment Plan Complete! 🎉 - ${options.registrationName}`,
      triggeredBy: 'automated',
      templateId: process.env.LOOPS_PAYMENT_PLAN_COMPLETED_TEMPLATE_ID,
      data: {
        user_name: options.userName,
        registration_name: options.registrationName,
        total_amount: `$${(options.totalAmount / 100).toFixed(2)}`,
        total_installments: options.totalInstallments,
        plan_start_date: formatDate(new Date(options.planStartDate)),
        completion_date: formatDate(new Date(options.completionDate)),
        dashboard_url: `${process.env.NEXT_PUBLIC_SITE_URL}/user`
      }
    })
  }

  /**
   * Stage ad-hoc team message emails for batch delivery via cron.
   * All recipients receive the same subject/body; one email_logs row is inserted per recipient.
   */
  async stageTeamMessageEmail(
    recipients: { userId: string; email: string; name: string }[],
    templateVars: {
      senderName: string
      senderRole: string
      messageSubject: string
      messageBody: string
    }
  ): Promise<void> {
    const { emailStagingManager } = await import('@/lib/email/staging')
    const dashboardUrl = `${process.env.NEXT_PUBLIC_SITE_URL}/user`
    await Promise.all(
      recipients.map(recipient =>
        emailStagingManager.stageEmail({
          user_id: recipient.userId,
          email_address: recipient.email,
          event_type: EMAIL_EVENTS.TEAM_MESSAGE,
          subject: templateVars.messageSubject,
          template_id: process.env.LOOPS_TEAM_MESSAGE_TEMPLATE_ID,
          triggered_by: 'admin_send',
          email_data: {
            recipientName: recipient.name,
            senderName: templateVars.senderName,
            senderRole: templateVars.senderRole,
            messageSubject: templateVars.messageSubject,
            messageBody: templateVars.messageBody,
            dashboardUrl,
          },
        })
      )
    )
  }
}

// Singleton instance
export const emailService = new EmailService()