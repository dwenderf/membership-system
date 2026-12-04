// Test file for user alternate registrations API endpoints
import { POST, GET } from '@/app/api/user-alternate-registrations/route'
import { NextRequest } from 'next/server'
import { stageCaptainRosterChangeNotification } from '@/lib/email/captain-notifications'
import { stageAdminNewRegistrationNotification } from '@/lib/email/admin-notifications'
import { stageAlternateRegistrationConfirmationEmail } from '@/lib/email/alternate-notifications'
import { runAfterResponse } from '@/lib/run-after-response'

const mockRunAfterResponse = runAfterResponse as jest.MockedFunction<typeof runAfterResponse>

// Mock dependencies
jest.mock('@/lib/supabase/server')
jest.mock('@/lib/logging/logger')
jest.mock('@/lib/email/captain-notifications', () => ({
  stageCaptainRosterChangeNotification: jest.fn(() => Promise.resolve()),
}))
jest.mock('@/lib/email/admin-notifications', () => ({
  stageAdminNewRegistrationNotification: jest.fn(() => Promise.resolve()),
}))
jest.mock('@/lib/email/alternate-notifications', () => ({
  stageAlternateRegistrationConfirmationEmail: jest.fn(() => Promise.resolve()),
}))

jest.mock('@/lib/run-after-response', () => ({
  runAfterResponse: jest.fn((operation: string, work: () => Promise<unknown>) => {
    // Run deferred work inline so assertions can observe the scheduled calls
    void work()
  }),
}))

type MockSupabaseClient = {
  auth: { getUser: jest.Mock }
  from: jest.Mock
}

const mockSupabase: MockSupabaseClient = {
  auth: {
    getUser: jest.fn()
  },
  from: jest.fn(() => ({
    select: jest.fn(() => ({
      eq: jest.fn(() => ({
        single: jest.fn(),
        order: jest.fn(() => ({
          single: jest.fn()
        }))
      })),
      insert: jest.fn(() => ({
        select: jest.fn(() => ({
          single: jest.fn()
        }))
      }))
    }))
  }))
}

const mockLogger = {
  logPaymentProcessing: jest.fn(),
  logSystem: jest.fn()
}

// Mock the modules
jest.requireMock('@/lib/supabase/server').createClient = jest.fn(() => Promise.resolve(mockSupabase))
jest.requireMock('@/lib/supabase/server').createAdminClient = jest.fn(() => mockSupabase)
jest.requireMock('@/lib/logging/logger').logger = mockLogger

describe('/api/user-alternate-registrations', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('POST - Register as alternate', () => {
    it('should require authentication', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

      const request = new NextRequest('http://localhost/api/user-alternate-registrations', {
        method: 'POST',
        body: JSON.stringify({ registration_id: 'reg-123' })
      })

      const response = await POST(request)
      const data = await response.json()

      expect(response.status).toBe(401)
      expect(data.error).toBe('Unauthorized')
    })

    it('should require registration_id', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({
        data: { user: { id: 'user-123' } }
      })

      const request = new NextRequest('http://localhost/api/user-alternate-registrations', {
        method: 'POST',
        body: JSON.stringify({})
      })

      const response = await POST(request)
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toBe('Registration ID is required')
    })

    it('should prevent registration when alternates are not allowed', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({
        data: { user: { id: 'user-123' } }
      })

      // Mock policy acceptance log insert
      mockSupabase.from.mockReturnValueOnce({
        insert: jest.fn(() => Promise.resolve({ error: null }))
      })

      // Mock registration lookup - alternates not allowed
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({
              data: { id: 'reg-123', name: 'Test Registration', allow_alternates: false },
              error: null
            }))
          }))
        }))
      })

      const request = new NextRequest('http://localhost/api/user-alternate-registrations', {
        method: 'POST',
        body: JSON.stringify({ registration_id: 'reg-123', policiesAccepted: true })
      })

      const response = await POST(request)
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toBe('This registration does not allow alternates')
    })

    it('should prevent duplicate alternate registration', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({
        data: { user: { id: 'user-123' } }
      })

      // Mock policy acceptance log insert
      mockSupabase.from.mockReturnValueOnce({
        insert: jest.fn(() => Promise.resolve({ error: null }))
      })

      // Mock registration lookup - alternates allowed
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({
              data: {
                id: 'reg-123',
                name: 'Test Registration',
                allow_alternates: true,
                alternate_price: 5000,
                alternate_accounting_code: 'ALT001'
              },
              error: null
            }))
          }))
        }))
      })

      // Mock existing alternate registration check - found existing
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            eq: jest.fn(() => ({
              maybeSingle: jest.fn(() => Promise.resolve({
                data: { id: 'existing-alt-123' },
                error: null
              }))
            }))
          }))
        }))
      })

      const request = new NextRequest('http://localhost/api/user-alternate-registrations', {
        method: 'POST',
        body: JSON.stringify({ registration_id: 'reg-123', policiesAccepted: true })
      })

      const response = await POST(request)
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toBe('You are already registered as an alternate for this registration')
      // No notifications (and no member confirmation) for a rejected duplicate
      expect(mockRunAfterResponse).not.toHaveBeenCalled()
      expect(stageAlternateRegistrationConfirmationEmail).not.toHaveBeenCalled()
    })

    it('should successfully register as alternate with valid payment method', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({
        data: { user: { id: 'user-123' } }
      })

      // Mock policy acceptance log insert
      mockSupabase.from.mockReturnValueOnce({
        insert: jest.fn(() => Promise.resolve({ error: null }))
      })

      // Mock registration lookup
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({
              data: {
                id: 'reg-123',
                name: 'Test Registration',
                allow_alternates: true,
                alternate_price: 5000,
                alternate_accounting_code: 'ALT001'
              },
              error: null
            }))
          }))
        }))
      })

      // Mock existing alternate check - none found
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            eq: jest.fn(() => ({
              maybeSingle: jest.fn(() => Promise.resolve({ data: null, error: null }))
            }))
          }))
        }))
      })

      // Mock user profile lookup with payment method (via admin client)
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({
              data: {
                id: 'user-123',
                stripe_payment_method_id: 'pm_123',
                setup_intent_status: 'succeeded'
              },
              error: null
            }))
          }))
        }))
      })

      // Mock successful insert
      mockSupabase.from.mockReturnValueOnce({
        insert: jest.fn(() => ({
          select: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({
              data: {
                id: 'alt-reg-123',
                user_id: 'user-123',
                registration_id: 'reg-123',
                created_at: '2026-09-20T02:00:00.000Z'
              },
              error: null
            }))
          }))
        }))
      })

      const request = new NextRequest('http://localhost/api/user-alternate-registrations', {
        method: 'POST',
        body: JSON.stringify({ registration_id: 'reg-123', policiesAccepted: true })
      })

      const response = await POST(request)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.success).toBe(true)
      expect(data.alternateRegistration.registration_id).toBe('reg-123')
      expect(data.setupIntent).toBeUndefined() // No setup intent needed

      // Notifications must be scheduled through runAfterResponse (#395), not
      // fired as bare promises that Vercel would freeze after the response.
      expect(mockRunAfterResponse).toHaveBeenCalledTimes(1)
      expect(mockRunAfterResponse).toHaveBeenCalledWith(
        'alternate-registration-notifications',
        expect.any(Function),
        expect.objectContaining({ registrationId: 'reg-123', userId: 'user-123' })
      )
      // Let the inline work settle
      await Promise.resolve()
      expect(stageCaptainRosterChangeNotification).toHaveBeenCalledWith(
        'reg-123',
        'user-123',
        'alternate joined',
        'Alternate',
        expect.any(String),
        0
      )
      expect(stageAdminNewRegistrationNotification).toHaveBeenCalledWith(
        'reg-123',
        'user-123',
        null,
        null,
        'alternate',
        expect.any(String),
        0
      )
      // Member confirmation (#397) is scheduled in the same deferred batch
      // `now` comes from the inserted row's created_at
      expect(stageAlternateRegistrationConfirmationEmail).toHaveBeenCalledWith(
        'reg-123',
        'user-123',
        '2026-09-20T02:00:00.000Z'
      )
    })

    it('should not send any notifications when the alternate insert fails', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({
        data: { user: { id: 'user-123' } }
      })

      // Policy acceptance log insert
      mockSupabase.from.mockReturnValueOnce({
        insert: jest.fn(() => Promise.resolve({ error: null }))
      })
      // Registration lookup - alternates allowed
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({
              data: { id: 'reg-123', name: 'Test Registration', allow_alternates: true, alternate_price: 5000, alternate_accounting_code: 'ALT001' },
              error: null
            }))
          }))
        }))
      })
      // Existing alternate check - none
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            eq: jest.fn(() => ({
              maybeSingle: jest.fn(() => Promise.resolve({ data: null, error: null }))
            }))
          }))
        }))
      })
      // User profile with payment method
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({
              data: { id: 'user-123', stripe_payment_method_id: 'pm_123', setup_intent_status: 'succeeded' },
              error: null
            }))
          }))
        }))
      })
      // Insert fails
      mockSupabase.from.mockReturnValueOnce({
        insert: jest.fn(() => ({
          select: jest.fn(() => ({
            single: jest.fn(() => Promise.resolve({ data: null, error: { message: 'duplicate key' } }))
          }))
        }))
      })

      const request = new NextRequest('http://localhost/api/user-alternate-registrations', {
        method: 'POST',
        body: JSON.stringify({ registration_id: 'reg-123', policiesAccepted: true })
      })

      const response = await POST(request)
      const data = await response.json()

      expect(response.status).toBe(500)
      expect(data.error).toBe('Failed to register as alternate')
      expect(mockRunAfterResponse).not.toHaveBeenCalled()
      expect(stageAlternateRegistrationConfirmationEmail).not.toHaveBeenCalled()
      expect(stageCaptainRosterChangeNotification).not.toHaveBeenCalled()
      expect(stageAdminNewRegistrationNotification).not.toHaveBeenCalled()
    })
  })

  describe('GET - Get alternate registrations', () => {
    it('should require authentication', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })

      const response = await GET()
      const data = await response.json()

      expect(response.status).toBe(401)
      expect(data.error).toBe('Unauthorized')
    })

    it('should return user alternate registrations', async () => {
      mockSupabase.auth.getUser.mockResolvedValue({
        data: { user: { id: 'user-123' } }
      })

      // Mock alternate registrations query
      mockSupabase.from.mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: jest.fn(() => ({
            order: jest.fn(() => Promise.resolve({
              data: [
                {
                  id: 'alt-reg-123',
                  user_id: 'user-123',
                  registration_id: 'reg-123',
                  created_at: new Date().toISOString(),
                  registration: {
                    id: 'reg-123',
                    name: 'Test Registration',
                    alternate_price: 5000
                  }
                }
              ],
              error: null
            }))
          }))
        }))
      })

      const response = await GET()
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(Array.isArray(data)).toBe(true)
      expect(data).toHaveLength(1)
      expect(data[0].registration.name).toBe('Test Registration')
    })
  })
})