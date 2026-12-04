import { createClient, createAdminClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { formatAmount } from '@/lib/format-utils'
import { Logger } from '@/lib/logging/logger'
import { formatDate, formatDateTime, formatDateString } from '@/lib/date-utils'
import AdminToggleSection from './AdminToggleSection'
import DiscountUsage from '@/components/DiscountUsage'
import RoleBadge from '@/components/RoleBadge'
import PaymentPlanSection from './PaymentPlanSection'
import DiscountAllowanceSection from './DiscountAllowanceSection'
import BreadcrumbNav from '@/components/BreadcrumbNav'
import { parseBreadcrumbs, buildBreadcrumbUrl } from '@/lib/breadcrumb-utils'
import { userHasValidPaymentMethod } from '@/lib/payment-method-utils'
import { getCategoryDisplayName } from '@/lib/registration-utils'
import { isRegistrationCurrent } from '@/lib/registration-status'
import PendingDiscountControl from './PendingDiscountControl'

/** Narrow "as selected" projection of `xero_invoice_line_items` from the `payments.xero_invoices` join below. */
interface PaymentLineItem {
  id: string
  description: string
  line_amount: number
  account_code: string
}

/** Narrow "as selected" projection of `xero_invoices` joined onto `payments` below. */
interface UserInvoiceJoin {
  id: string
  xero_invoice_id: string | null
  invoice_number: string | null
  invoice_status: string
  total_amount: number
  net_amount: number
  created_at: string
  invoice_type: string
  sync_status: string
  is_payment_plan: boolean
  xero_invoice_line_items: PaymentLineItem[]
}

/** Narrow "as selected" projection of `refunds` joined onto `payments` below. */
interface UserPaymentRefundJoin {
  id: string
  amount: number
  status: string
}

/**
 * jsonb blob stored on `xero_invoices.staging_metadata` (src/lib/xero/staging.ts);
 * only the fields this page reads off it.
 */
interface RefundStagingMetadata {
  user_id?: string
  refund_id?: string | null
  refund_type?: string
}

/** Display shape both real invoices and credit notes get transformed into below. */
interface DisplayInvoice {
  id: string
  paymentId: string
  number: string
  date: string
  originalAmount: number
  totalRefunded: number
  netAmount: number
  status: string
  isPartiallyRefunded: boolean
  isFullyRefunded: boolean
  hasXeroInvoice: boolean
  xeroInvoiceId?: string
  canRefund: boolean
  lineItems: PaymentLineItem[]
  invoice_type: string
  isPaymentPlan?: boolean
  isPaymentPlanFullyPaid?: boolean
  paymentPlanAmountPaid?: number
}

/** Columns selected from `registrations` (+ its season) for the registration lists below. */
const REGISTRATION_SUMMARY_SELECT = 'id, name, type, end_date, seasons (end_date)'

interface RegistrationSummary {
  id: string
  name: string
  type: string | null
  end_date: string | null
  seasons: { end_date: string } | null
}

interface CategoryJoin {
  custom_name: string | null
  categories: { name: string } | null
}

interface PaidRegistrationRow {
  id: string
  payment_id: string | null
  amount_paid: number | null
  registered_at: string | null
  created_at: string | null
  registrations: RegistrationSummary | null
  registration_categories: CategoryJoin | null
}

interface AlternateRegistrationRow {
  id: string
  registration_id: string
  created_at: string | null
  registrations: RegistrationSummary | null
  discount_codes: { code: string } | null
}

interface AlternateSelectionRow {
  amount_charged: number | null
  payment_id: string | null
  alternate_registrations: { registration_id: string } | null
  // alternate_selections.payment_id → payments is many-to-one (one object);
  // refunds.payment_id → payments is one-to-many (an array).
  payments: { refunds: Array<{ amount: number; status: string }> } | null
}

interface WaitlistRow {
  id: string
  position: number
  joined_at: string
  registrations: RegistrationSummary | null
  registration_categories: CategoryJoin | null
  discount_codes: { code: string } | null
}

/** One tile in "Active Registrations": a paid roster spot, or an alternate registration. */
type ActiveRegistrationItem =
  | {
      kind: 'paid'
      id: string
      name: string
      subtitle: string
      registeredAt: string | null
      amountPaid: number | null
      /** Codes applied on the invoice that paid for this registration. */
      discountCodes: string[]
    }
  | {
      kind: 'alternate'
      id: string
      name: string
      subtitle: string
      registeredAt: string | null
      /** Total charged so far across the games this alternate was selected for, net of completed refunds. */
      amountPaid: number
      amountRefunded: number
      gamesPlayed: number
      /** Code that will be applied the next time this alternate is charged. */
      pendingDiscountCode: string | null
    }

function toCurrencyShape(registration: RegistrationSummary) {
  return { type: registration.type, end_date: registration.end_date, season: registration.seasons }
}

interface PageProps {
  params: Promise<{
    id: string
  }>
  searchParams: Promise<{
    from?: string
    back?: string
    backLabel?: string
    back2?: string
    backLabel2?: string
    back3?: string
    backLabel3?: string
    [key: string]: string | string[] | undefined
  }>
}

export default async function UserDetailPage({ params, searchParams: searchParamsPromise }: PageProps) {
  const { id } = await params
  const searchParams = await searchParamsPromise
  const supabase = await createClient()
  const adminSupabase = createAdminClient()
  const logger = Logger.getInstance()

  // Get current authenticated user
  const { data: { user: authUser } } = await supabase.auth.getUser()
  
  if (!authUser) {
    redirect('/admin/reports/users')
  }

  // Fetch user details
  const { data: user, error: userError } = await supabase
    .from('users')
    .select('*')
    .eq('id', id)
    .single()

  if (userError || !user) {
    logger.logSystem('user-detail-error', 'Error fetching user details', {
      userId: id,
      error: userError?.message
    })
    redirect('/admin/reports/users')
  }

  // Check if current user is viewing their own profile
  const isViewingOwnProfile = authUser.id === id

  // Fetch the user's most recent policy acceptance (onboarding, purchase, registration, etc.)
  const { data: latestPolicyAcceptance } = await adminSupabase
    .from('policy_acceptance_logs')
    .select('accepted_at')
    .eq('user_id', id)
    .order('accepted_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  // Fetch user's consolidated memberships (both active and expired)
  const { data: userMemberships } = await adminSupabase
    .from('user_memberships_consolidated')
    .select('*')
    .eq('user_id', id)
    .order('latest_expiration', { ascending: false })

  // Fetch the user's paid registrations, alternate registrations and active
  // waitlist entries. Each embedded `registrations` is a many-to-one join
  // (registration_id FK), so a single object, and `seasons` likewise (season_id).
  const [
    { data: paidRegistrationRows },
    { data: alternateRegistrationRows },
    { data: alternateSelectionRows },
    { data: waitlistRows },
    { data: discountUsageRows },
  ] = await Promise.all([
    adminSupabase
      .from('user_registrations')
      .select(`
        id,
        payment_id,
        amount_paid,
        registered_at,
        created_at,
        registrations (${REGISTRATION_SUMMARY_SELECT}),
        registration_categories (
          custom_name,
          categories:category_id(name)
        )
      `)
      .eq('user_id', id)
      .eq('payment_status', 'paid')
      .order('created_at', { ascending: false })
      .overrideTypes<PaidRegistrationRow[], { merge: false }>(),
    adminSupabase
      .from('user_alternate_registrations')
      .select(`
        id,
        registration_id,
        created_at,
        registrations (${REGISTRATION_SUMMARY_SELECT}),
        discount_codes (code)
      `)
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .overrideTypes<AlternateRegistrationRow[], { merge: false }>(),
    // Games this user has been selected (and charged) for as an alternate —
    // the same "Total Paid" the registrations report shows in its Alternates table.
    adminSupabase
      .from('alternate_selections')
      .select('amount_charged, payment_id, alternate_registrations!inner (registration_id), payments (refunds (amount, status))')
      .eq('user_id', id)
      .overrideTypes<AlternateSelectionRow[], { merge: false }>(),
    adminSupabase
      .from('waitlists')
      .select(`
        id,
        position,
        joined_at,
        registrations (${REGISTRATION_SUMMARY_SELECT}),
        registration_categories (
          custom_name,
          categories:category_id(name)
        ),
        discount_codes (code)
      `)
      .eq('user_id', id)
      .is('removed_at', null)
      .order('joined_at', { ascending: false })
      .overrideTypes<WaitlistRow[], { merge: false }>(),
    // Discount codes applied on this user's original (non-credit-note) invoices,
    // keyed by payment so they can be matched to the registration they paid for.
    adminSupabase
      .from('discount_usage_computed')
      .select('payment_id, discount_code')
      .eq('user_id', id)
      .eq('invoice_type', 'ACCREC')
      .overrideTypes<Array<{ payment_id: string | null; discount_code: string | null }>, { merge: false }>(),
  ])

  const now = new Date()

  const discountCodesByPayment = new Map<string, Set<string>>()
  for (const usage of discountUsageRows ?? []) {
    if (!usage.payment_id || !usage.discount_code) continue
    const codes = discountCodesByPayment.get(usage.payment_id) ?? new Set<string>()
    codes.add(usage.discount_code)
    discountCodesByPayment.set(usage.payment_id, codes)
  }

  // Net of completed refunds. Each game is charged on its own payment today,
  // but a payment's refunds are subtracted only once in case one ever covers
  // several games.
  const alternatePaidByRegistration = new Map<string, { total: number; refunded: number; games: number }>()
  const refundedPaymentIds = new Set<string>()
  for (const selection of alternateSelectionRows ?? []) {
    const registrationId = selection.alternate_registrations?.registration_id
    if (!registrationId) continue
    const totals = alternatePaidByRegistration.get(registrationId) ?? { total: 0, refunded: 0, games: 0 }
    totals.total += selection.amount_charged || 0
    totals.games += 1
    if (selection.payment_id && !refundedPaymentIds.has(selection.payment_id)) {
      refundedPaymentIds.add(selection.payment_id)
      const refunded = (selection.payments?.refunds ?? [])
        .filter((refund) => refund.status === 'completed')
        .reduce((sum, refund) => sum + refund.amount, 0)
      totals.total -= refunded
      totals.refunded += refunded
    }
    alternatePaidByRegistration.set(registrationId, totals)
  }

  // Only registrations that are still current — the same rule the member's own
  // dashboard uses, so past events and ended seasons drop off here too.
  const activeRegistrations: ActiveRegistrationItem[] = [
    ...(paidRegistrationRows ?? [])
      .filter((row) => row.registrations && isRegistrationCurrent(toCurrencyShape(row.registrations), now))
      .map((row): ActiveRegistrationItem => ({
        kind: 'paid',
        id: row.id,
        name: row.registrations?.name || 'Unknown Registration',
        subtitle: row.registration_categories ? getCategoryDisplayName(row.registration_categories) : 'No category',
        registeredAt: row.registered_at || row.created_at,
        amountPaid: row.amount_paid,
        discountCodes: row.payment_id ? Array.from(discountCodesByPayment.get(row.payment_id) ?? []) : [],
      })),
    ...(alternateRegistrationRows ?? [])
      .filter((row) => row.registrations && isRegistrationCurrent(toCurrencyShape(row.registrations), now))
      .map((row): ActiveRegistrationItem => {
        const paid = alternatePaidByRegistration.get(row.registration_id)
        return {
          kind: 'alternate',
          id: row.id,
          name: row.registrations?.name || 'Unknown Registration',
          subtitle: 'Alternate',
          registeredAt: row.created_at,
          amountPaid: Math.max(paid?.total ?? 0, 0),
          amountRefunded: paid?.refunded ?? 0,
          gamesPlayed: paid?.games ?? 0,
          pendingDiscountCode: row.discount_codes?.code ?? null,
        }
      }),
  ].sort((a, b) => new Date(b.registeredAt ?? 0).getTime() - new Date(a.registeredAt ?? 0).getTime())

  const activeWaitlists = (waitlistRows ?? []).filter(
    (row) => row.registrations && isRegistrationCurrent(toCurrencyShape(row.registrations), now)
  )

  // Fetch user's payments and invoices
  let invoices: DisplayInvoice[] = []
  
  // Fetch payments with related Xero invoice data and refunds (only original invoices, not credit notes)
  const { data: userPayments } = await adminSupabase
    .from('payments')
    .select(`
      *,
      xero_invoices!left (
        id,
        xero_invoice_id,
        invoice_number,
        invoice_status,
        total_amount,
        net_amount,
        created_at,
        invoice_type,
        sync_status,
        is_payment_plan,
        xero_invoice_line_items (
          id,
          description,
          line_amount,
          account_code
        )
      ),
      refunds!left (
        id,
        amount,
        status
      )
    `)
    .eq('user_id', id)
    .in('status', ['completed', 'refunded'])
    .order('created_at', { ascending: false })

  // Fetch credit notes for this user
  const { data: userCreditNotes } = await adminSupabase
    .from('xero_invoices')
    .select(`
      *,
      staging_metadata,
      payments!xero_invoices_payment_id_fkey (
        id,
        final_amount,
        completed_at,
        created_at
      )
    `)
    .eq('invoice_type', 'ACCRECCREDIT')
    .eq('sync_status', 'synced')
    .not('invoice_number', 'is', null)
    .order('created_at', { ascending: false })

  // Fetch payment plan statuses for payment plan invoices
  const paymentPlanStatuses = new Map<string, { isPaymentPlan: boolean, isFullyPaid: boolean, amountPaid: number }>()

  for (const payment of userPayments || []) {
    // Never a stale cart (staged/abandoned) that shares this payment_id
    const originalInvoice = payment.xero_invoices?.find((inv: UserInvoiceJoin) =>
      inv.invoice_type === 'ACCREC' && inv.is_payment_plan &&
      inv.sync_status !== 'staged' && inv.sync_status !== 'abandoned'
    )

    if (originalInvoice) {
      // Get all payments for this invoice (installments + payoff)
      const { data: allPayments } = await adminSupabase
        .from('xero_payments')
        .select('sync_status, payment_type, amount_paid')
        .eq('xero_invoice_id', originalInvoice.id)
        .in('payment_type', ['installment', 'full'])

      const syncedPayments = allPayments?.filter(p => p.sync_status === 'synced') ?? []
      const amountPaid = syncedPayments.reduce((sum, p) => sum + p.amount_paid, 0)

      // Fully paid if amount paid equals or exceeds the invoice total
      const isFullyPaid = amountPaid >= originalInvoice.net_amount

      paymentPlanStatuses.set(payment.id, { isPaymentPlan: true, isFullyPaid, amountPaid })
    }
  }

  // Transform payments into invoice-like objects for display
  invoices = userPayments?.map(payment => {
    // Calculate refund information
    const completedRefunds: UserPaymentRefundJoin[] = payment.refunds?.filter((refund: UserPaymentRefundJoin) => refund.status === 'completed') || []
    const totalRefunded = completedRefunds.reduce((sum: number, refund: UserPaymentRefundJoin) => sum + refund.amount, 0)

    // Filter to get synced or pending ACCREC invoices (exclude staged and credit notes)
    // Pending invoices are awaiting Xero sync (payment successful, just not synced yet)
    const validInvoices: UserInvoiceJoin[] = payment.xero_invoices?.filter((invoice: UserInvoiceJoin) =>
      invoice.invoice_type === 'ACCREC' &&
      (invoice.sync_status === 'synced' || invoice.sync_status === 'pending')
    ) || []

    // Prefer synced invoices with invoice numbers, then pending invoices
    const originalInvoice = validInvoices.find((inv: UserInvoiceJoin) => inv.invoice_number && inv.sync_status === 'synced')
      || validInvoices.find((inv: UserInvoiceJoin) => inv.sync_status === 'pending')
      || validInvoices[0]

    // Skip payments without a valid invoice (e.g., payment plan payoffs)
    // These payments are already reflected in the original invoice's payment status
    if (!originalInvoice) {
      return null
    }

    // Determine invoice number display (show "Pending Sync" for pending invoices)
    const invoiceNumber = originalInvoice?.invoice_number
      || (originalInvoice?.sync_status === 'pending' ? 'Pending Sync' : `PAY-${payment.id.slice(0, 8)}`)

    // For payment plans, use the full invoice amount; otherwise use the payment amount
    const invoiceAmount = originalInvoice?.net_amount ?? payment.final_amount
    const netAmount = invoiceAmount - totalRefunded
    // Use payment status instead of calculating refund flags
    // DEPENDENCY: Assumes payment.status is correctly maintained throughout the system:
    // - 'completed' for partial refunds (or no refund)
    // - 'refunded' for full and zero-dollar refunds
    // See docs/troubleshooting/refund_issues_summary.md for historical data issues that may require manual fixes
    const isPartiallyRefunded = totalRefunded > 0 && payment.status === 'completed'
    const isFullyRefunded = payment.status === 'refunded'

    // Get payment plan status
    const paymentPlanStatus = paymentPlanStatuses.get(payment.id)

    return {
      id: payment.id,
      paymentId: payment.id,
      number: invoiceNumber,
      date: payment.completed_at || payment.created_at,
      originalAmount: invoiceAmount,
      totalRefunded: totalRefunded,
      netAmount: netAmount,
      status: payment.status,
      isPartiallyRefunded: isPartiallyRefunded,
      isFullyRefunded: isFullyRefunded,
      hasXeroInvoice: !!originalInvoice,
      xeroInvoiceId: originalInvoice?.id,
      canRefund: payment.status === 'completed' && netAmount > 0,
      lineItems: originalInvoice?.xero_invoice_line_items || [],
      invoice_type: 'ACCREC',
      isPaymentPlan: paymentPlanStatus?.isPaymentPlan ?? false,
      isPaymentPlanFullyPaid: paymentPlanStatus?.isFullyPaid ?? false,
      paymentPlanAmountPaid: paymentPlanStatus?.amountPaid ?? 0
    }
  }).filter(invoice => invoice !== null) || []

  // Transform credit notes and add them to the invoices list
  const creditNoteInvoices = userCreditNotes?.filter(creditNote => {
    // Filter credit notes for this user by checking the staging metadata
    const metadata = creditNote.staging_metadata as RefundStagingMetadata | null
    return metadata?.user_id === id
  }).map(creditNote => {
    return {
      id: creditNote.id,
      paymentId: creditNote.payment_id,
      number: creditNote.invoice_number,
      date: creditNote.created_at,
      originalAmount: Math.abs(creditNote.net_amount), // Credit notes are negative, show as positive
      totalRefunded: 0, // Credit notes don't have refunds
      netAmount: Math.abs(creditNote.net_amount),
      status: 'credited',
      isPartiallyRefunded: false,
      isFullyRefunded: false,
      hasXeroInvoice: true,
      xeroInvoiceId: creditNote.id,
      canRefund: false, // Credit notes cannot be refunded
      lineItems: [],
      invoice_type: 'ACCRECCREDIT'
    }
  }) || []

  // Combine invoices and credit notes, then sort by date
  invoices = [...invoices, ...creditNoteInvoices].sort((a, b) => 
    new Date(b.date).getTime() - new Date(a.date).getTime()
  )

  // Parse breadcrumbs from URL params
  const breadcrumbs = parseBreadcrumbs(searchParams)

  // Fallback to old "from" parameter if no breadcrumbs
  if (breadcrumbs.length === 0 && searchParams.from) {
    if (searchParams.from === 'payment-plans') {
      breadcrumbs.push({ path: '/admin/reports/payment-plans', label: 'Payment Plans' })
    } else {
      breadcrumbs.push({ path: '/admin/reports/users', label: 'Users' })
    }
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-7xl mx-auto py-6 sm:px-6 lg:px-8">
        <div className="px-4 py-6 sm:px-0">
          {/* Breadcrumb Navigation */}
          <BreadcrumbNav breadcrumbs={breadcrumbs} position="top" />

          {/* Header */}
          <div className="mb-8">
            <div className="flex items-center justify-between">
              <div>
                <h1 className="text-3xl font-bold text-gray-900">
                  {user.first_name} {user.last_name}
                </h1>
                <p className="mt-1 text-sm text-gray-600">
                  User account details and management
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            {/* Profile Information */}
            <div className="lg:col-span-2">
              <div className="bg-white shadow rounded-lg mb-6">
                <div className="px-6 py-4 border-b border-gray-200">
                  <h2 className="text-lg font-medium text-gray-900">Profile Information</h2>
                  <p className="mt-1 text-sm text-gray-600">
                    User&apos;s personal details and contact information
                  </p>
                </div>
                <div className="px-6 py-4">
                  <dl className="grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2">
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Membership Number</dt>
                      <dd className="mt-1">
                        {user.member_id ? (
                          <span className="inline-flex items-center px-3 py-1 rounded-full text-sm font-medium bg-green-100 text-green-800 border border-green-200">
                            #{user.member_id}
                          </span>
                        ) : (
                          <span className="text-gray-400">Not assigned</span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Email Address</dt>
                      <dd className="mt-1 text-sm text-gray-900">{user.email}</dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Account Type</dt>
                      <dd className="mt-1">
                        <RoleBadge role={user.is_admin ? 'Administrator' : 'Member'} />
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">First Name</dt>
                      <dd className="mt-1 text-sm text-gray-900">{user.first_name || 'Not provided'}</dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Last Name</dt>
                      <dd className="mt-1 text-sm text-gray-900">{user.last_name || 'Not provided'}</dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Phone Number</dt>
                      <dd className="mt-1 text-sm text-gray-900">{user.phone || 'Not provided'}</dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Policies Accepted</dt>
                      <dd className="mt-1 text-sm text-gray-900">
                        {latestPolicyAcceptance ? formatDateTime(latestPolicyAcceptance.accepted_at) : 'Never'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Plays Goalie</dt>
                      <dd className="mt-1 text-sm text-gray-900">
                        {user.is_goalie === true ? 'Yes' : user.is_goalie === false ? 'No' : 'Not specified'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">LGBTQ+ Identity</dt>
                      <dd className="mt-1 text-sm text-gray-900">
                        {user.is_lgbtq === true ? 'Yes' : user.is_lgbtq === false ? 'No' : user.is_lgbtq === null ? 'Prefer not to answer' : 'Not specified'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Member Tags</dt>
                      <dd className="mt-1 text-sm text-gray-900">
                        {(() => {
                          const tags = []
                          
                          // Add existing tags from database
                          if (user.tags && user.tags.length > 0) {
                            tags.push(...user.tags)
                          }
                          
                          // Add attribute-based tags
                          if (user.is_goalie === true) {
                            tags.push('Goalie')
                          }
                          
                          if (user.is_lgbtq === true) {
                            tags.push('LGBTQ+')
                          }
                          
                          if (user.is_lgbtq === false) {
                            tags.push('Ally')
                          }
                          
                          if (tags.length > 0) {
                            return (
                              <div className="flex flex-wrap gap-1">
                                {tags.map((tag: string, index: number) => {
                                  // Define colors for specific tags
                                  const getTagColors = (tagName: string) => {
                                    switch (tagName.toLowerCase()) {
                                      case 'goalie':
                                        return 'bg-blue-100 text-blue-800 border border-blue-200'
                                      case 'lgbtq+':
                                        return 'bg-purple-100 text-purple-800 border border-purple-200'
                                      case 'ally':
                                        return 'bg-green-100 text-green-800 border border-green-200'
                                      default:
                                        return 'bg-gray-100 text-gray-800 border border-gray-200'
                                    }
                                  }
                                  
                                  return (
                                    <span
                                      key={index}
                                      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${getTagColors(tag)}`}
                                    >
                                      {tag}
                                    </span>
                                  )
                                })}
                              </div>
                            )
                          } else {
                            return 'No tags assigned'
                          }
                        })()}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Member Since</dt>
                      <dd className="mt-1 text-sm text-gray-900">
                        {user.created_at
                          ? formatDate(user.created_at)
                          : 'Unknown'
                        }
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>

              {/* User Memberships */}
              <div className="bg-white shadow rounded-lg mb-6">
                <div className="px-6 py-4 border-b border-gray-200">
                  <h2 className="text-lg font-medium text-gray-900">Memberships</h2>
                  <p className="mt-1 text-sm text-gray-600">
                    All membership types for this user, including active and expired
                  </p>
                </div>
                <div className="px-6 py-4">
                  {userMemberships && userMemberships.length > 0 ? (
                    <div className="space-y-4">
                      {userMemberships.map((membership) => (
                        <div key={`${membership.user_id}-${membership.membership_id}`} className="flex justify-between items-center py-3 border-b border-gray-100 last:border-b-0">
                          <div>
                            <div className="font-medium text-gray-900">
                              {membership.membership_name}
                            </div>
                            <div className="text-sm text-gray-500">
                              Expires: {formatDateString(membership.latest_expiration)}
                            </div>
                            <div className="text-sm text-gray-500">
                              Member since: {formatDateString(membership.member_since)}
                            </div>
                          </div>
                          <div className="text-right">
                            <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                              membership.is_active 
                                ? 'bg-green-100 text-green-800' 
                                : 'bg-red-100 text-red-800'
                            }`}>
                              {membership.is_active ? 'Active' : 'Expired'}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-center py-4">
                      <p className="text-gray-500 text-sm">No memberships found.</p>
                    </div>
                  )}
                </div>
              </div>

              {/* Active Registrations */}
              {activeRegistrations.length > 0 && (
                <div className="bg-white shadow rounded-lg mb-6">
                  <div className="px-6 py-4 border-b border-gray-200">
                    <h2 className="text-lg font-medium text-gray-900">Active Registrations</h2>
                    <p className="mt-1 text-sm text-gray-600">
                      Current event and team registrations, including alternates
                    </p>
                  </div>
                  <div className="px-6 py-4">
                    <div className="space-y-4">
                      {activeRegistrations.map((registration) => (
                        <div key={`${registration.kind}-${registration.id}`} className="flex justify-between items-center gap-4 py-3 border-b border-gray-100 last:border-b-0">
                          <div>
                            <div className="font-medium text-gray-900">
                              {registration.name}
                            </div>
                            <div className="text-sm text-gray-500">
                              {registration.subtitle}
                            </div>
                            <div className="text-xs text-gray-400 mt-1">
                              Registered {registration.registeredAt ? formatDate(registration.registeredAt) : 'Unknown date'}
                            </div>
                          </div>
                          {registration.kind === 'paid' ? (
                            <div className="text-right">
                              <div className="text-sm font-medium text-green-600">
                                {registration.amountPaid ? formatAmount(registration.amountPaid) : 'Free'}
                              </div>
                              {registration.discountCodes.length > 0 && (
                                <div className="flex flex-wrap justify-end gap-1 mt-1">
                                  {registration.discountCodes.map((code) => (
                                    <span key={code} className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
                                      {code}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="text-right space-y-1">
                              <div>
                                <div className="text-sm font-medium text-green-600">
                                  {formatAmount(registration.amountPaid)}
                                </div>
                                <div className="text-xs text-gray-500">
                                  paid to date ({registration.gamesPlayed} {registration.gamesPlayed === 1 ? 'game' : 'games'})
                                </div>
                                {registration.amountRefunded > 0 && (
                                  <div className="text-xs text-gray-400">
                                    net of {formatAmount(registration.amountRefunded)} refunded
                                  </div>
                                )}
                              </div>
                              <PendingDiscountControl
                                userId={id}
                                type="alternate"
                                entryId={registration.id}
                                currentCode={registration.pendingDiscountCode}
                              />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Active Waitlists */}
              {activeWaitlists.length > 0 && (
                <div className="bg-white shadow rounded-lg mb-6">
                  <div className="px-6 py-4 border-b border-gray-200">
                    <h2 className="text-lg font-medium text-gray-900">Active Waitlists</h2>
                    <p className="mt-1 text-sm text-gray-600">
                      Waitlist entries that will be charged if this user is moved onto the roster
                    </p>
                  </div>
                  <div className="px-6 py-4">
                    <div className="space-y-4">
                      {activeWaitlists.map((entry) => (
                        <div key={entry.id} className="flex justify-between items-center gap-4 py-3 border-b border-gray-100 last:border-b-0">
                          <div>
                            <div className="font-medium text-gray-900">
                              {entry.registrations?.name || 'Unknown Registration'}
                            </div>
                            <div className="text-sm text-gray-500">
                              {entry.registration_categories
                                ? getCategoryDisplayName(entry.registration_categories)
                                : 'No category'}
                              {' · '}Position #{entry.position}
                            </div>
                            <div className="text-xs text-gray-400 mt-1">
                              Joined {formatDate(entry.joined_at)}
                            </div>
                          </div>
                          <PendingDiscountControl
                            userId={id}
                            type="waitlist"
                            entryId={entry.id}
                            currentCode={entry.discount_codes?.code ?? null}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Invoices Section */}
              <div className="bg-white shadow rounded-lg">
                <div className="px-6 py-4 border-b border-gray-200">
                  <h2 className="text-lg font-medium text-gray-900">Invoice History</h2>
                  <p className="mt-1 text-sm text-gray-600">
                    Payment history and invoice details
                  </p>
                </div>
                <div className="px-6 py-4">
                  {invoices.length > 0 ? (
                    <div className="space-y-4">
                      {invoices.map((invoice) => (
                        <div key={invoice.id} className="flex justify-between items-center py-3 border-b border-gray-100 last:border-b-0">
                          <div>
                            <div className="font-medium text-gray-900">
                              {invoice.invoice_type === 'ACCRECCREDIT' ? 'Credit Note' : 'Invoice'} {invoice.number.replace(/^#/, '')}
                            </div>
                            <div className="text-sm text-gray-500">
                              {formatDateTime(invoice.date)}
                            </div>
                            <div className="flex items-center space-x-2 mt-1">
                              {invoice.invoice_type === 'ACCRECCREDIT' ? (
                                <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-blue-100 text-blue-800">
                                  Credit Applied
                                </span>
                              ) : (
                                <>
                                  {invoice.isPaymentPlan ? (
                                    <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${
                                      invoice.isPaymentPlanFullyPaid
                                        ? 'bg-green-100 text-green-800'
                                        : 'bg-purple-100 text-purple-800'
                                    }`}>
                                      {invoice.isPaymentPlanFullyPaid ? 'Paid' : 'Payment Plan'}
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-green-100 text-green-800">
                                      Paid
                                    </span>
                                  )}
                                  {invoice.isPartiallyRefunded && (
                                    <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-800">
                                      Partially Refunded
                                    </span>
                                  )}
                                  {invoice.isFullyRefunded && (
                                    <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-medium bg-red-100 text-red-800">
                                      Fully Refunded
                                    </span>
                                  )}
                                </>
                              )}
                            </div>
                            {invoice.lineItems.length > 0 && (
                              <div className="text-xs text-gray-400 mt-1">
                                {invoice.lineItems.map((item, index) => (
                                  <div key={item.id || index} className="truncate">
                                    {item.description}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center space-x-4">
                            <div className="text-right">
                              <div className="text-sm font-medium text-gray-900">
                                {formatAmount(invoice.netAmount)}
                                {(invoice.isPartiallyRefunded || invoice.isFullyRefunded) && (
                                  <span className="text-xs text-gray-500 ml-1">Net</span>
                                )}
                              </div>
                              {(invoice.isPartiallyRefunded || invoice.isFullyRefunded) && (
                                <div className="text-xs text-gray-400">
                                  {formatAmount(invoice.originalAmount)} original
                                </div>
                              )}
                              {invoice.isPaymentPlan && !invoice.isPaymentPlanFullyPaid && (
                                <div className="text-xs text-gray-400">
                                  {formatAmount(invoice.paymentPlanAmountPaid ?? 0)} paid
                                </div>
                              )}
                            </div>
                            <Link
                              href={buildBreadcrumbUrl(
                                `/admin/reports/users/${id}/invoices/${invoice.paymentId}`,
                                breadcrumbs,
                                { path: `/admin/reports/users/${id}`, label: `${user.first_name} ${user.last_name}` }
                              )}
                              prefetch={false}
                              className="text-xs text-blue-600 hover:text-blue-500"
                            >
                              Details
                            </Link>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-center py-8">
                      <div className="mx-auto flex items-center justify-center h-12 w-12 rounded-full bg-gray-100 mb-4">
                        <svg className="h-6 w-6 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                      </div>
                      <h3 className="text-lg font-medium text-gray-900 mb-2">No Invoices Found</h3>
                      <p className="text-gray-600">
                        This user doesn&apos;t have any invoices yet.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Sidebar */}
            <div className="lg:col-span-1">
              {/* Account Status */}
              <div className="bg-white shadow rounded-lg mb-6">
                <div className="px-6 py-4 border-b border-gray-200">
                  <h3 className="text-lg font-medium text-gray-900">Account Status</h3>
                </div>
                <div className="px-6 py-4">
                  <div className="space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-gray-500">Account Type</span>
                      <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                        user.is_admin
                          ? 'bg-purple-100 text-purple-800'
                          : 'bg-blue-100 text-blue-800'
                      }`}>
                        {user.is_admin ? 'Administrator' : 'Member'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-gray-500">Member Since</span>
                      <span className="text-sm text-gray-900">
                        {user.created_at
                          ? formatDate(user.created_at)
                          : 'Unknown'
                        }
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-gray-500">Onboarding</span>
                      <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                        user.onboarding_completed_at
                          ? 'bg-green-100 text-green-800'
                          : 'bg-yellow-100 text-yellow-800'
                      }`}>
                        {user.onboarding_completed_at ? 'Completed' : 'Pending'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-gray-500">Saved Payment</span>
                      <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                        userHasValidPaymentMethod(user)
                          ? 'bg-green-100 text-green-800'
                          : 'bg-gray-100 text-gray-600'
                      }`}>
                        {userHasValidPaymentMethod(user) ? 'Yes' : 'No'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Discount Usage */}
              <div className="mb-6">
                <DiscountUsage userId={id} />
              </div>

              {/* Quick Stats */}
              <div className="bg-white shadow rounded-lg mb-6">
                <div className="px-6 py-4 border-b border-gray-200">
                  <h3 className="text-lg font-medium text-gray-900">Quick Stats</h3>
                </div>
                <div className="px-6 py-4">
                  <dl className="space-y-4">
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Active Memberships</dt>
                      <dd className="mt-1 text-2xl font-semibold text-blue-600">
                        {userMemberships?.filter(m => m.is_active).length || 0}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Active Registrations</dt>
                      <dd className="mt-1 text-2xl font-semibold text-purple-600">
                        {activeRegistrations.length}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Active Waitlists</dt>
                      <dd className="mt-1 text-2xl font-semibold text-amber-600">
                        {activeWaitlists.length}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm font-medium text-gray-500">Total Invoices</dt>
                      <dd className="mt-1 text-2xl font-semibold text-green-600">
                        {invoices.length}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>

              {/* Account Actions */}
              <AdminToggleSection
                userId={user.id}
                isAdmin={user.is_admin}
                isViewingOwnProfile={isViewingOwnProfile}
                userName={`${user.first_name} ${user.last_name}`}
              />

              {/* Discount Allowances */}
              <DiscountAllowanceSection
                userId={user.id}
                userName={`${user.first_name} ${user.last_name}`}
              />

              {/* Payment Plans */}
              <PaymentPlanSection
                userId={user.id}
                initialPaymentPlanEnabled={user.payment_plan_enabled || false}
                userName={`${user.first_name} ${user.last_name}`}
              />
            </div>
          </div>

          {/* Breadcrumb Navigation - Bottom */}
          <BreadcrumbNav breadcrumbs={breadcrumbs} position="bottom" />
        </div>
      </div>
    </div>
  )
}
