/**
 * getSingleCategoryRegistrationCount: a failed query must be able to surface as an error, so
 * callers that decide "is this category full?" never read a failure as zero registrations.
 */

import { createAdminClient } from '@/lib/supabase/server'
import { getSingleCategoryRegistrationCount } from '@/lib/registration-counts'

jest.mock('@/lib/supabase/server', () => ({
  createAdminClient: jest.fn()
}))

function mockCountResult(result: { count: number | null; error: { message: string } | null }) {
  const chain = { select: jest.fn(), eq: jest.fn(), or: jest.fn().mockResolvedValue(result) }
  chain.select.mockReturnValue(chain)
  chain.eq.mockReturnValue(chain)
  ;(createAdminClient as jest.Mock).mockReturnValue({ from: jest.fn().mockReturnValue(chain) })
}

describe('getSingleCategoryRegistrationCount', () => {
  it('returns the count on success', async () => {
    mockCountResult({ count: 7, error: null })
    await expect(getSingleCategoryRegistrationCount('cat-1')).resolves.toBe(7)
  })

  it('returns 0 on a query error by default (display callers)', async () => {
    mockCountResult({ count: null, error: { message: 'boom' } })
    await expect(getSingleCategoryRegistrationCount('cat-1')).resolves.toBe(0)
  })

  it('throws on a query error when throwOnError is set (capacity decisions)', async () => {
    mockCountResult({ count: null, error: { message: 'boom' } })
    await expect(getSingleCategoryRegistrationCount('cat-1', { throwOnError: true })).rejects.toThrow('Failed to count registrations: boom')
  })
})
