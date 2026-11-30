import { createAdminClient } from '@/lib/supabase/server'

/**
 * Get current registration counts for multiple categories (includes valid reservations)
 * Counts paid registrations + processing payments + non-expired awaiting_payment reservations
 * @param categoryIds Array of registration category IDs  
 * @returns Record mapping category ID to current registration count
 */
export async function getCategoryRegistrationCounts(categoryIds: string[]): Promise<Record<string, number>> {
  // Admin client on purpose: RLS only lets a signed-in user see paid rows plus their own,
  // so a user-scoped client cannot see other people's reservations and would undercount.
  const supabase = createAdminClient()
  const counts: Record<string, number> = {}
  
  for (const categoryId of categoryIds) {
    const { count } = await supabase
      .from('user_registrations')
      .select('*', { count: 'exact', head: true })
      .eq('registration_category_id', categoryId)
      .or('payment_status.eq.paid,payment_status.eq.processing,and(payment_status.eq.awaiting_payment,reservation_expires_at.gt.' + new Date().toISOString() + ')')
    
    counts[categoryId] = count || 0
  }
  
  return counts
}

/**
 * Get current registration count for a single category (includes valid reservations)
 * Counts paid registrations + processing payments + non-expired awaiting_payment reservations
 * @param categoryId Registration category ID
 * @param options.throwOnError throw when the query fails instead of returning 0. Use it where a
 *   wrong 0 would let a decision through (for example "is this category full?").
 * @returns Number of current registrations (paid + processing + valid awaiting_payment)
 */
export async function getSingleCategoryRegistrationCount(
  categoryId: string,
  options: { throwOnError?: boolean } = {}
): Promise<number> {
  // Admin client on purpose: RLS only lets a signed-in user see paid rows plus their own,
  // so a user-scoped client cannot see other people's reservations and would undercount.
  const supabase = createAdminClient()
  
  const { count, error } = await supabase
    .from('user_registrations')
    .select('*', { count: 'exact', head: true })
    .eq('registration_category_id', categoryId)
    .or('payment_status.eq.paid,payment_status.eq.processing,and(payment_status.eq.awaiting_payment,reservation_expires_at.gt.' + new Date().toISOString() + ')')
  
  if (error && options.throwOnError) {
    throw new Error(`Failed to count registrations: ${error.message}`)
  }

  return count || 0
}