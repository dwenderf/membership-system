'use client'

import { useState, useEffect, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { formatDateString } from '@/lib/date-utils'

import { Elements } from '@stripe/react-stripe-js'
import { stripePromise } from '@/lib/stripe-client'
import PaymentForm from './PaymentForm'
import PaymentMethodSetup from './PaymentMethodSetup'
import PaymentMethodNotice from './PaymentMethodNotice'
import SavedPaymentConfirmation from './SavedPaymentConfirmation'
import TallySurveyEmbed, { type TallySubmissionPayload } from './TallySurveyEmbed'
import { useToast } from '@/contexts/ToastContext'
import { getCategoryDisplayName } from '@/lib/registration-utils'
import { validateMembershipCoverage, formatMembershipWarning, formatMembershipRequirementText } from '@/lib/membership-validation'
import { RegistrationValidationService, type UserMembership } from '@/lib/services/registration-validation-service'
import { getRegistrationStatus, isRegistrationAvailable, type RegistrationWithTiming } from '@/lib/registration-status'
import type { DiscountValidationResult } from '@/app/api/validate-discount-code/route'
import WaitlistBadge from './WaitlistBadge'
import { logger } from '@/lib/logging/logger'
import PrimaryCtaButton from './ui/PrimaryCtaButton'
import PolicyAcceptanceCheckbox from './PolicyAcceptanceCheckbox'

// Force import client config
import '../../instrumentation-client'
import { ACCEPT_POLICIES_BUTTON_LABEL, policiesRequiredMessage } from '@/lib/policies'


interface RegistrationCategory {
  id: string
  custom_name: string | null
  max_capacity?: number | null
  current_count?: number
  required_membership_id?: string | null
  price?: number
  categories?: {
    name: string
    is_goalie_only?: boolean
  } | null
  memberships?: {
    name: string
  } | null
}

interface Registration extends RegistrationWithTiming {
  name: string
  alternate_price?: number | null
  alternate_accounting_code?: string | null
  allow_alternates?: boolean
  allow_lgbtq_presale?: boolean
  allow_discounts?: boolean
  survey_id?: string | null
  require_survey?: boolean
  required_membership_id?: string | null
  memberships?: {
    id: string
    name: string
  } | null
  season?: {
    name: string
    start_date: string
    end_date: string
  } | null
  registration_categories?: RegistrationCategory[]
}

interface RegistrationPurchaseProps {
  registration: Registration
  userEmail: string
  userId: string
  firstName: string
  lastName: string
  activeMemberships?: UserMembership[]
  isEligible: boolean
  isLgbtq: boolean
  isGoalie: boolean
  isAlreadyRegistered?: boolean
  isAlreadyAlternate?: boolean
}

export default function RegistrationPurchase({
  registration,
  userEmail,
  userId,
  firstName,
  lastName,
  activeMemberships = [],
  isEligible,
  isLgbtq,
  isGoalie,
  isAlreadyRegistered = false,
  isAlreadyAlternate = false
}: RegistrationPurchaseProps) {
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null)
  const [showPaymentForm, setShowPaymentForm] = useState(false)
  const [showSetupIntentForm, setShowSetupIntentForm] = useState(false)
  const [showConfirmationScreen, setShowConfirmationScreen] = useState(false)
  const [userHasSavedPaymentMethod, setUserHasSavedPaymentMethod] = useState<boolean | null>(null)
  const [clientSecret, setClientSecret] = useState<string | null>(null)
  const [paymentIntentId, setPaymentIntentId] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [presaleCode, setPresaleCode] = useState<string>('')
  const [discountCode, setDiscountCode] = useState<string>('')
  const [discountValidation, setDiscountValidation] = useState<DiscountValidationResult | null>(null)
  const [isValidatingDiscount, setIsValidatingDiscount] = useState(false)
  const [userWaitlistEntries, setUserWaitlistEntries] = useState<Record<string, { position: number, id: string }>>({})
  const [reservationExpiresAt, setReservationExpiresAt] = useState<string | null>(null)
  const [shouldSavePaymentMethod, setShouldSavePaymentMethod] = useState(false)
  const [savedPaymentMethodId, setSavedPaymentMethodId] = useState<string | null>(null)
  const [usePaymentPlan, setUsePaymentPlan] = useState(false)
  const [paymentPlanEligible, setPaymentPlanEligible] = useState(false)
  const [paymentPlanEnabled, setPaymentPlanEnabled] = useState(false)
  const [firstInstallmentAmount, setFirstInstallmentAmount] = useState<number | null>(null)
  const [, setSurveyResponses] = useState<TallySubmissionPayload | null>(null)
  const [, setShowSurvey] = useState(false)
  const [surveyCompleted, setSurveyCompleted] = useState(false)
  const [surveyStarted, setSurveyStarted] = useState(false)
  const [policiesAccepted, setPoliciesAccepted] = useState(false)
  const { showSuccess, showError } = useToast()
  const router = useRouter()

  // Check if user has saved payment method and payment plan eligibility
  useEffect(() => {
    const checkPaymentStatus = async () => {
      try {
        // Check saved payment method
        const response = await fetch('/api/user-payment-method')
        if (response.ok) {
          const data = await response.json()
          const hasPaymentMethod = !!data.paymentMethod
          setUserHasSavedPaymentMethod(hasPaymentMethod)
        } else {
          setUserHasSavedPaymentMethod(false)
        }

        // Always check payment plan eligibility to show appropriate messaging
        const eligibilityResponse = await fetch('/api/user/payment-plan-eligibility')
        if (eligibilityResponse.ok) {
          const eligibilityData = await eligibilityResponse.json()
          setPaymentPlanEligible(eligibilityData.eligible || false)
          setPaymentPlanEnabled(eligibilityData.paymentPlanEnabled || false)
        } else {
          setPaymentPlanEligible(false)
          setPaymentPlanEnabled(false)
        }
      } catch (error) {
        logger.logPaymentProcessing('check-payment-status-error', 'Error checking payment status', { error: error instanceof Error ? error.message : String(error) }, 'error')
        setUserHasSavedPaymentMethod(false)
        setPaymentPlanEligible(false)
        setPaymentPlanEnabled(false)
      }
    }

    checkPaymentStatus()
  }, [])

  // Cleanup function to remove processing reservation
  const cleanupProcessingReservation = async (onlyIfExpired = false) => {
    try {
      await fetch(`/api/cleanup-processing-reservation?registrationId=${registration.id}${onlyIfExpired ? '&onlyIfExpired=1' : ''}`, {
        method: 'DELETE',
      })
    } catch (error) {
      logger.logPaymentProcessing('cleanup-processing-reservation-error', 'Error cleaning up processing reservation', { registrationId: registration.id, error: error instanceof Error ? error.message : String(error) }, 'warn')
    }
  }

  // Close modal and cleanup to free capacity for other users
  const closeModal = async () => {
    // Update payment status to cancelled if user closes form
    if (paymentIntentId) {
      try {
        await fetch('/api/update-payment-status', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            stripePaymentIntentId: paymentIntentId,
            status: 'cancelled'
          }),
        })
        logger.logPaymentProcessing('payment-status-updated-cancelled', `Updated payment ${paymentIntentId} status to cancelled (user closed form)`, { paymentIntentId }, 'debug')
      } catch (error) {
        logger.logPaymentProcessing('update-payment-status-cancelled-failed', 'Failed to update payment status to cancelled', { paymentIntentId, error: error instanceof Error ? error.message : String(error) }, 'warn')
      }
    }

    setShowPaymentForm(false)
    setShowSetupIntentForm(false)
    setShowConfirmationScreen(false)
    setClientSecret(null)
    setPaymentIntentId(null)
    setSelectedCategoryId(null) // Clear selected category
    setDiscountCode('')
    setDiscountValidation(null)
    setReservationExpiresAt(null)
    await cleanupProcessingReservation() // Free up spot for others
  }

  // Handle timer expiration
  const handleTimerExpired = async () => {
    // Update payment status to cancelled when timer expires
    if (paymentIntentId) {
      try {
        await fetch('/api/update-payment-status', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            stripePaymentIntentId: paymentIntentId,
            status: 'cancelled'
          }),
        })
        logger.logPaymentProcessing('payment-status-updated-cancelled', `Updated payment ${paymentIntentId} status to cancelled (timer expired)`, { paymentIntentId }, 'debug')
      } catch (error) {
        logger.logPaymentProcessing('update-payment-status-cancelled-failed', 'Failed to update payment status to cancelled on timer expiry', { paymentIntentId, error: error instanceof Error ? error.message : String(error) }, 'warn')
      }
    }

    await cleanupProcessingReservation(true) // server only releases it if the hold really lapsed
    setShowPaymentForm(false)
    setShowSetupIntentForm(false)
    setShowConfirmationScreen(false)
    setClientSecret(null)
    setPaymentIntentId(null)
    setSelectedCategoryId(null)
    setDiscountCode('')
    setDiscountValidation(null)
    setReservationExpiresAt(null)
    showError('Payment Timer Expired', 'Your reserved spot has been released. Please try registering again.')
  }

  const baseCategories = registration.registration_categories || []
  
  // Add alternate as a pseudo-category if allowed
  const alternateCategory = registration.allow_alternates ? {
    id: 'alternate',
    custom_name: 'Alternate',
    price: registration.alternate_price || 0,
    max_capacity: null,
    current_count: 0,
    required_membership_id: null,
    memberships: null,
    categories: { name: 'Alternate', is_goalie_only: false }
  } : null
  
  const categories = alternateCategory ? [...baseCategories, alternateCategory] : baseCategories
  const selectedCategory = categories.find(cat => cat.id === selectedCategoryId)
  const isAlternateSelected = selectedCategoryId === 'alternate'
  
  // Check if user is already registered as alternate (for UI state)
  const isUserAlreadyAlternate = isAlreadyAlternate
  
  // Get pricing for selected category
  const originalAmount = selectedCategory?.price ?? 0
  const discountAmount = discountValidation?.isValid ? (discountValidation.discountAmount ?? 0) : 0
  const finalAmount = originalAmount - discountAmount

  // Calculate the amount to charge: first installment for payment plan, or full amount
  const amountToCharge = usePaymentPlan && firstInstallmentAmount ? firstInstallmentAmount : finalAmount
  
  // Check registration timing status
  const registrationStatus = getRegistrationStatus(registration)
  const isPresale = registrationStatus === 'presale'
  const isLgbtqPresaleEligible = isPresale && isLgbtq && registration.allow_lgbtq_presale
  const hasValidPresaleCode = isPresale && 
    presaleCode.trim().toUpperCase() === registration.presale_code?.toUpperCase()
  const isTimingAvailable = isRegistrationAvailable(registration, hasValidPresaleCode || isLgbtqPresaleEligible)
  
  // Check if selected category is at capacity
  const isCategoryAtCapacity = selectedCategory?.max_capacity !== null && selectedCategory?.max_capacity !== undefined
    ? (selectedCategory.current_count || 0) >= selectedCategory.max_capacity
    : false
  
  // Check if user is already on waitlist for selected category
  const userWaitlistEntry = selectedCategoryId ? userWaitlistEntries[selectedCategoryId] : null
  const isUserOnWaitlist = !!userWaitlistEntry
  
  // Load user's existing waitlist entries for this registration via API
  useEffect(() => {
    const loadUserWaitlistEntries = async () => {
      if (!registration.id) return
      
      try {
        const response = await fetch(`/api/user-waitlists/${registration.id}`)
        
        if (!response.ok) {
          if (response.status === 401) {
            // User not authenticated, skip loading waitlist
            return
          }
          throw new Error('Failed to load waitlist entries')
        }
        
        const { waitlistEntries } = await response.json()
        setUserWaitlistEntries(waitlistEntries)
      } catch (error) {
        logger.logPaymentProcessing('load-waitlist-entries-error', 'Error loading waitlist entries', { registrationId: registration.id, error: error instanceof Error ? error.message : String(error) }, 'error')
      }
    }
    
    loadUserWaitlistEntries()
  }, [registration.id])
  

  // Check if selected category is eligible (basic membership check)
  const hasRequiredMembershipForSelected = selectedCategory ?
    !selectedCategory.required_membership_id ||
    activeMemberships.some(um => um.memberships?.id === selectedCategory.required_membership_id)
    : false
  const isGoalieOnlySelectedCategory = !!selectedCategory?.categories?.is_goalie_only
  const isGoalieEligibleForSelected = RegistrationValidationService.validateGoalieRequirement(
    isGoalieOnlySelectedCategory,
    isGoalie
  ).eligible
  const isCategoryEligible = selectedCategory
    ? hasRequiredMembershipForSelected && isGoalieEligibleForSelected
    : false


  // Enhanced validation: check if membership covers entire season
  const membershipValidation = selectedCategory?.required_membership_id && registration.season
    ? validateMembershipCoverage(
        selectedCategory.required_membership_id,
        activeMemberships,
        registration.season
      )
    : { isValid: true } // No membership required or no season info

  const hasSeasonCoverage = membershipValidation.isValid
  const membershipWarning = formatMembershipWarning(membershipValidation)
  const shouldShowSeasonWarning = selectedCategory && !hasSeasonCoverage && membershipWarning

  // Check if user has already completed the survey when component loads or category changes
  useEffect(() => {
    const checkSurveyCompletion = async () => {
      if (!selectedCategoryId || !registration.require_survey || !registration.survey_id) {
        setShowSurvey(false)
        return
      }

      try {
        const response = await fetch('/api/user-survey-responses/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ 
            survey_id: registration.survey_id
          })
        })
        
        if (response.ok) {
          const { completed } = await response.json()
          setSurveyCompleted(completed)
          setSurveyStarted(false)
        } else {
          // If check fails, assume not completed
          setSurveyCompleted(false)
        }
      } catch (error) {
        logger.logPaymentProcessing('check-survey-completion-error', 'Error checking survey completion', { surveyId: registration.survey_id, error: error instanceof Error ? error.message : String(error) }, 'warn')
        // On error, assume not completed
        setSurveyCompleted(false)
      }
    }

    checkSurveyCompletion()
  }, [selectedCategoryId, registration.require_survey, registration.survey_id])

  // Handle survey completion
  const handleSurveyComplete = (responseData: TallySubmissionPayload | null) => {
    logger.logPaymentProcessing('survey-completed', 'Survey completed', { registrationId: registration.id, surveyId: registration.survey_id }, 'debug')
    setSurveyResponses(responseData)
    setSurveyCompleted(true)
    setSurveyStarted(false)
    showSuccess('Survey Completed', 'Thank you for completing the survey! You can now proceed with registration.')
  }

  // Handle starting the survey
  const handleStartSurvey = () => {
    setSurveyStarted(true)
  }

  // Handle survey being closed without completion
  const handleSurveyClose = () => {
    setSurveyStarted(false)
    // Keep showSurvey true so they can restart
  }

  // Validate discount code
  const validateDiscountCode = useCallback(async (code: string) => {
    if (!code.trim() || !selectedCategoryId) {
      setDiscountValidation(null)
      return
    }
    
    setIsValidatingDiscount(true)
    try {
      const response = await fetch('/api/validate-discount-code', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code: code.trim(),
          registrationId: registration.id,
          amount: originalAmount
        }),
      })

      if (response.ok) {
        const result = await response.json()
        setDiscountValidation(result)
      } else {
        const errorData = await response.json()
        setDiscountValidation({ 
          isValid: false, 
          error: errorData.error || 'Invalid discount code' 
        })
      }
    } catch {
      setDiscountValidation({
        isValid: false,
        error: 'Failed to validate discount code'
      })
    } finally {
      setIsValidatingDiscount(false)
    }
  }, [selectedCategoryId, registration.id, originalAmount])

  // Validate discount when code or selected category changes
  useEffect(() => {
    if (discountCode && selectedCategoryId) {
      const timeoutId = setTimeout(() => {
        validateDiscountCode(discountCode)
      }, 500) // Debounce validation

      return () => clearTimeout(timeoutId)
    } else {
      setDiscountValidation(null)
    }
  }, [discountCode, selectedCategoryId, validateDiscountCode])

  const handlePurchase = async () => {
    if (!selectedCategoryId) {
      setError('Please select a category before registering')
      return
    }

    if (!policiesAccepted) {
      setError(policiesRequiredMessage('continuing'))
      return
    }

    // Handle alternate registration differently
    if (isAlternateSelected) {
      setIsLoading(true)
      setError(null)
      
      try {
        const response = await fetch('/api/user-alternate-registrations', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            registration_id: registration.id,
            discount_code_id: discountValidation?.isValid ? discountValidation.discountCode?.id : null,
            policiesAccepted,
          }),
        })

        if (!response.ok) {
          const errorData = await response.json()
          
          // Handle case where user needs to set up payment method
          if (errorData.requiresSetupIntent) {
            // Show setup intent form
            setShowSetupIntentForm(true)
            setIsLoading(false)
            return
          }
          
          throw new Error(errorData.error || 'Failed to register as alternate')
        }

        showSuccess(
          'Alternate Registration Complete!',
          'You\'ve been registered as an alternate. You\'ll be notified if selected for games.'
        )

        // Redirect to dashboard after success
        setTimeout(() => router.push('/user'), 2000)
        
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'An error occurred'
        setError(errorMessage)
        showError('Alternate Registration Error', errorMessage)
      } finally {
        setIsLoading(false)
      }
      return
    }

    // Regular category registration logic
    if (!isCategoryEligible) {
      setError(
        isGoalieOnlySelectedCategory && !isGoalieEligibleForSelected
          ? 'This category is only open to registered goalies'
          : 'You need the required membership for this category'
      )
      return
    }

    // Prevent registration if membership doesn't cover the full season
    if (!hasSeasonCoverage) {
      setError('Your membership must cover the entire season duration')
      return
    }

    setIsLoading(true)
    setError(null)
    
    // Handle waitlist joining if category is at capacity
    if (isCategoryAtCapacity) {
      // Prevent duplicate waitlist joins
      if (isUserOnWaitlist) {
        setError('You are already on the waitlist for this category')
        setIsLoading(false)
        return
      }

      try {
        const response = await fetch('/api/join-waitlist', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            registrationId: registration.id,
            categoryId: selectedCategoryId,
            discountCodeId: discountValidation?.discountCodeId || null,
            usePaymentPlan: paymentPlanEligible && finalAmount > 0 && usePaymentPlan,
            policiesAccepted,
          }),
        })

        if (!response.ok) {
          const errorData = await response.json()

          // Check if payment method setup is required
          if (errorData.requiresSetupIntent) {
            setShowSetupIntentForm(true)
            setIsLoading(false)
            return
          }

          throw new Error(errorData.error || 'Failed to join waitlist')
        }

        const result = await response.json()

        // Update local state to reflect new waitlist entry
        setUserWaitlistEntries(prev => ({
          ...prev,
          [selectedCategoryId]: {
            position: result.position,
            id: result.waitlistId
          }
        }))

        // Show success message
        showSuccess(
          'Waitlist Joined!',
          result.usePaymentPlan
            ? `You've been added to the waitlist. If you're selected, the first payment-plan installment will be charged at that time.`
            : `You've been added to the waitlist. If you're selected, you'll be charged at that time.`
        )

      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'An error occurred'
        setError(errorMessage)
        showError('Waitlist Error', errorMessage)
      } finally {
        setIsLoading(false)
      }
      return
    }

    // For paid registrations, always create payment intent first to start reservation timer
    // This ensures fairness - all users get the same 5-minute window regardless of payment method
    try {
      const response = await fetch('/api/create-registration-payment-intent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          registrationId: registration.id,
          categoryId: selectedCategoryId,
          amount: originalAmount, // Use original amount, let backend apply discount
          presaleCode: hasValidPresaleCode ? presaleCode.trim() : null,
          discountCode: discountValidation?.isValid ? discountCode.trim() : null,
          savePaymentMethod: shouldSavePaymentMethod,
          usePaymentPlan: usePaymentPlan,
          policiesAccepted,
        }),
      })

      if (!response.ok) {
        const errorData = await response.json()
        throw new Error(errorData.error || 'Failed to create payment intent')
      }

      const responseData = await response.json()

      // Handle free registration (no payment needed)
      if (responseData.isFree) {
        setShowPaymentForm(false)
        setIsLoading(false)
        showSuccess(
          'Registration Complete!',
          'Your free registration has been completed successfully.'
        )
        // Redirect to dashboard after success
        setTimeout(() => router.push('/user'), 2000)
        return
      }

      const { clientSecret, paymentIntentId: intentId, reservationExpiresAt: expiresAt, firstInstallmentAmount: installment } = responseData
      setClientSecret(clientSecret)
      setPaymentIntentId(intentId)
      setReservationExpiresAt(expiresAt || null)
      setFirstInstallmentAmount(installment || null)
      
      // Now check if user has saved payment method and show appropriate UI
      
      if (userHasSavedPaymentMethod && finalAmount > 0) {
        // Get payment method details first, then show confirmation screen
        const paymentMethodId = await handleConfirmSavedMethod(clientSecret)
        
        if (paymentMethodId) {
          setShowConfirmationScreen(true) // Show confirmation screen with timer
        } else {
          // Fall back to regular payment form if payment method details fail
          setShowPaymentForm(true)
        }
      } else {
        setShowPaymentForm(true) // Show regular payment form
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'An error occurred'
      setError(errorMessage)
      setShowPaymentForm(false) // Close modal on error
      
      // Show error notification
      showError(
        'Setup Error', 
        'Unable to initialize payment. Please try again.'
      )
    } finally {
      setIsLoading(false)
    }
  }

  // Handle saved method payment confirmation setup
  const handleConfirmSavedMethod = async (clientSecretParam: string): Promise<string | null> => {
    if (!selectedCategoryId || !clientSecretParam) {
      return null
    }

    try {
      const response = await fetch('/api/get-payment-method-details', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          clientSecret: clientSecretParam,
        }),
      })

      if (!response.ok) {
        const errorData = await response.json()
        throw new Error(errorData.error || 'Failed to get payment method details')
      }

      const result = await response.json()
      setSavedPaymentMethodId(result.paymentMethodId)
      return result.paymentMethodId

    } catch (err) {
      logger.logPaymentProcessing('confirm-saved-method-error', 'Error confirming saved payment method', { registrationId: registration.id, categoryId: selectedCategoryId, error: err instanceof Error ? err.message : String(err) }, 'error')
      const errorMessage = err instanceof Error ? err.message : 'Failed to setup payment'
      setError(errorMessage)
      showError('Payment Setup Failed', errorMessage)
      // Reset UI state on error
      setShowConfirmationScreen(false)
      setIsLoading(false)
      return null
    }
  }

  // Handle successful payment completion (called from SavedPaymentConfirmation)
  const handleSavedPaymentSuccess = () => {
    setShowConfirmationScreen(false)
    setSelectedCategoryId(null)
    setDiscountCode('')
    setDiscountValidation(null)
    setError(null)
    setIsLoading(false)

    showSuccess(
      'Registration Complete!',
      'Your registration has been completed successfully.'
    )

    // Redirect to dashboard after success
    setTimeout(() => router.push('/user'), 2000)
  }

  // Handle payment error (called from SavedPaymentConfirmation)
  const handleSavedPaymentError = (errorMessage: string) => {
    setError(errorMessage)
    showError('Payment Failed', errorMessage)
    // Reset UI state on error
    setShowConfirmationScreen(false)
    setIsLoading(false)
  }

  // Handle using different payment method
  const handleUseDifferentMethod = async () => {
    setShowConfirmationScreen(false)
    setIsLoading(true)

    // Continue with regular payment flow (bypass saved method check)
    try {
      const response = await fetch('/api/create-registration-payment-intent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          registrationId: registration.id,
          categoryId: selectedCategoryId,
          amount: originalAmount,
          presaleCode: hasValidPresaleCode ? presaleCode.trim() : null,
          discountCode: discountValidation?.isValid ? discountCode.trim() : null,
          savePaymentMethod: shouldSavePaymentMethod,
          usePaymentPlan: usePaymentPlan,
          policiesAccepted,
        }),
      })

      if (!response.ok) {
        throw new Error('Failed to create payment intent')
      }

      const data = await response.json()
      setClientSecret(data.clientSecret)
      setPaymentIntentId(data.paymentIntentId)
      setReservationExpiresAt(data.reservationExpiresAt)
      setShowPaymentForm(true)
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'An error occurred'
      setError(errorMessage)
      showError(
        'Setup Error',
        'Unable to initialize payment. Please try again.'
      )
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="mt-4">
      {/* Eligibility Warning */}
      {!isEligible && (
        <div className="mb-4 p-3 bg-yellow-50 border border-yellow-200 rounded-md">
          <div className="text-yellow-800 text-sm">
            <strong>Membership Required:</strong> You need an active membership to register for this event.
          </div>
        </div>
      )}

      {/* Category Selection */}
      {categories.length > 1 ? (
        <div className="mb-4">
          <label className="block text-sm font-medium text-gray-700 mb-2">
            Select Category
          </label>
          <div className="grid grid-cols-1 gap-2">
            {categories.map((category) => {
              const categoryName = getCategoryDisplayName(category)
              const requiresMembership = registration.required_membership_id || category.required_membership_id
              
              // Use the proper validation service to check BOTH registration and category level memberships
              const membershipValidationResult = RegistrationValidationService.validateMembershipRequirement(
                registration.required_membership_id ?? null,
                category.required_membership_id ?? null,
                activeMemberships,
                registration.season?.end_date ?? ''
              )
              const hasRequiredMembership = membershipValidationResult.hasRequiredMembership

              // Check goalie-only eligibility for this category
              const isGoalieOnlyCategory = !!category.categories?.is_goalie_only
              const isGoalieEligible = RegistrationValidationService.validateGoalieRequirement(
                isGoalieOnlyCategory,
                isGoalie
              ).eligible
              const isEligibleForSelection = hasRequiredMembership && isGoalieEligible

              const categoryPrice = category.price ?? 0

              // Determine availability logic
              const isAlternateCategory = category.id === 'alternate'
              const isRegularCategory = !isAlternateCategory

              // For regular categories: unavailable if user is already registered for ANY regular category
              const isRegularCategoryUnavailable = isRegularCategory && isAlreadyRegistered

              // For alternate category: unavailable if user is already registered as alternate
              const isAlternateCategoryUnavailable = isAlternateCategory && isUserAlreadyAlternate

              // Overall availability
              const isUnavailableDueToExistingRegistration = isRegularCategoryUnavailable || isAlternateCategoryUnavailable

              // Visual state logic - no additional variables needed

              return (
                <label
                  key={category.id}
                  className={`relative flex rounded-lg border p-3 focus:outline-none ${
                    isUnavailableDueToExistingRegistration || userWaitlistEntries[category.id]
                      ? 'border-gray-300 bg-gray-50 opacity-60 cursor-default'
                      : selectedCategoryId === category.id
                      ? 'border-blue-600 ring-2 ring-blue-600 bg-blue-50 cursor-pointer'
                      : isEligibleForSelection
                      ? 'border-gray-300 hover:border-gray-400 cursor-pointer'
                      : 'border-yellow-300 bg-yellow-50 cursor-not-allowed'
                  }`}
                >
                  <input
                    type="radio"
                    name="category"
                    value={category.id}
                    checked={selectedCategoryId === category.id || isUnavailableDueToExistingRegistration || !!userWaitlistEntries[category.id]}
                    onChange={(e) => !(isUnavailableDueToExistingRegistration || userWaitlistEntries[category.id]) && setSelectedCategoryId(e.target.value)}
                    disabled={!isEligibleForSelection || isUnavailableDueToExistingRegistration || !!userWaitlistEntries[category.id]}
                    className="sr-only"
                  />
                  <div className="flex w-full justify-between">
                    <div className="flex items-center">
                      <div className="text-sm">
                        <div className={`font-medium ${
                          isUnavailableDueToExistingRegistration || userWaitlistEntries[category.id] ? 'text-gray-700' :
                          selectedCategoryId === category.id ? 'text-blue-900' :
                          isEligibleForSelection ? 'text-gray-900' : 'text-yellow-800'
                        }`}>
                          {categoryName}
                          {isUnavailableDueToExistingRegistration && (
                            <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
                              Registered
                            </span>
                          )}
                          {!isUnavailableDueToExistingRegistration && userWaitlistEntries[category.id] && (
                            <WaitlistBadge className="ml-2" />
                          )}
                        </div>
                        {requiresMembership && (
                          <div className="text-xs text-gray-600">
                            Requires: {formatMembershipRequirementText(
                              [
                                ...(registration.required_membership_id && registration.memberships?.name
                                  ? [{ id: registration.required_membership_id, name: registration.memberships.name }]
                                  : []),
                                ...(category.required_membership_id && category.memberships?.name
                                  ? [{ id: category.required_membership_id, name: category.memberships.name }]
                                  : [])
                              ],
                              activeMemberships,
                              registration.season?.end_date
                            )}
                          </div>
                        )}
                        {isGoalieOnlyCategory && (
                          <div className="text-xs font-medium text-red-600">
                            Goalies only
                          </div>
                        )}
                        {isAlternateCategory && (
                          <div className="text-xs text-gray-600 mt-1">
                            No cost to register as alternate. You agree to pay ${(categoryPrice / 100).toFixed(2)} if selected for games.
                          </div>
                        )}
                        {(category.max_capacity !== null && category.max_capacity !== undefined) && (
                          <div className={`text-xs ${
                            (() => {
                              const remaining = category.max_capacity - (category.current_count || 0)
                              const categoryWaitlistEntry = userWaitlistEntries[category.id]
                              if (remaining <= 0) {
                                return categoryWaitlistEntry ? 'text-blue-700' : 'text-amber-600'
                              } else {
                                return 'text-gray-500'
                              }
                            })()
                          }`}>
                            {(() => {
                              const remaining = category.max_capacity - (category.current_count || 0)
                              const categoryWaitlistEntry = userWaitlistEntries[category.id]

                              if (categoryWaitlistEntry) {
                                return null
                              }

                              if (category.max_capacity === 0) {
                                return 'Requires captain approval'
                              } else if (remaining <= 0) {
                                return 'Full - Waitlist only'
                              } else if (remaining === 1) {
                                return '1 spot remaining'
                              } else {
                                return `${remaining} spots remaining`
                              }
                            })()}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className={`text-sm font-medium ${
                      isUnavailableDueToExistingRegistration || userWaitlistEntries[category.id] ? 'text-gray-700' :
                      selectedCategoryId === category.id ? 'text-blue-900' : 'text-gray-900'
                    }`}>
                      ${(categoryPrice / 100).toFixed(2)}
                    </div>
                  </div>
                </label>
              )
            })}
          </div>
        </div>
      ) : categories.length === 1 ? (
        // Single category - make it selectable like multiple categories
        <div className="mb-4">
          <h4 className="text-sm font-medium text-gray-900 mb-3">Select Registration Category</h4>
          <div className="space-y-2">
            {categories.map((category) => {
              const categoryName = getCategoryDisplayName(category)
              const requiresMembership = registration.required_membership_id || category.required_membership_id

              // Use the proper validation service to check BOTH registration and category level memberships
              const membershipValidationResult = RegistrationValidationService.validateMembershipRequirement(
                registration.required_membership_id ?? null,
                category.required_membership_id ?? null,
                activeMemberships,
                registration.season?.end_date ?? ''
              )
              const hasRequiredMembership = membershipValidationResult.hasRequiredMembership

              // Check goalie-only eligibility for this category
              const isGoalieOnlyCategory = !!category.categories?.is_goalie_only
              const isGoalieEligible = RegistrationValidationService.validateGoalieRequirement(
                isGoalieOnlyCategory,
                isGoalie
              ).eligible
              const isEligibleForSelection = hasRequiredMembership && isGoalieEligible

              const categoryPrice = category.price ?? 0

              const isOnWaitlist = !!userWaitlistEntries[category.id]

              // Check if user is already registered for this category
              const isAlternateCategory = category.id === 'alternate'
              const isRegularCategoryUnavailable = !isAlternateCategory && isAlreadyRegistered
              const isAlternateCategoryUnavailable = isAlternateCategory && isUserAlreadyAlternate
              const isUnavailableDueToExistingRegistration = isRegularCategoryUnavailable || isAlternateCategoryUnavailable

              return (
                <label key={category.id} className={isOnWaitlist || isUnavailableDueToExistingRegistration ? 'cursor-default' : 'cursor-pointer'}>
                  <input
                    type="radio"
                    name="registrationCategory"
                    value={category.id}
                    checked={selectedCategoryId === category.id || isOnWaitlist || isUnavailableDueToExistingRegistration}
                    onChange={() => !(isOnWaitlist || isUnavailableDueToExistingRegistration) && setSelectedCategoryId(category.id)}
                    disabled={isOnWaitlist || isUnavailableDueToExistingRegistration}
                    className="sr-only"
                  />
                  <div className={`border rounded-lg p-3 transition-colors ${
                    isOnWaitlist || isUnavailableDueToExistingRegistration
                      ? 'border-gray-300 bg-gray-50 opacity-60'
                      : selectedCategoryId === category.id
                      ? isEligibleForSelection
                        ? 'border-blue-600 ring-2 ring-blue-600 bg-blue-50'
                        : 'border-yellow-500 bg-yellow-50'
                      : isEligibleForSelection
                      ? 'border-gray-300 hover:border-gray-400'
                      : 'border-yellow-300 bg-yellow-50 hover:border-yellow-400'
                  }`}>
                    <div className="flex justify-between">
                      <div>
                        <div className={`font-medium text-sm ${
                          isOnWaitlist || isUnavailableDueToExistingRegistration ? 'text-gray-700' :
                          selectedCategoryId === category.id
                            ? isEligibleForSelection ? 'text-blue-900' : 'text-yellow-800'
                            : isEligibleForSelection ? 'text-gray-900' : 'text-yellow-800'
                        }`}>
                          {categoryName}
                          {isUnavailableDueToExistingRegistration && (
                            <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
                              Registered
                            </span>
                          )}
                          {!isUnavailableDueToExistingRegistration && userWaitlistEntries[category.id] && (
                            <WaitlistBadge className="ml-2" />
                          )}
                        </div>
                        {requiresMembership && (
                          <div className="text-xs text-gray-600">
                            Requires: {formatMembershipRequirementText(
                              [
                                ...(registration.required_membership_id && registration.memberships?.name
                                  ? [{ id: registration.required_membership_id, name: registration.memberships.name }]
                                  : []),
                                ...(category.required_membership_id && category.memberships?.name
                                  ? [{ id: category.required_membership_id, name: category.memberships.name }]
                                  : [])
                              ],
                              activeMemberships,
                              registration.season?.end_date
                            )}
                          </div>
                        )}
                        {isGoalieOnlyCategory && (
                          <div className="text-xs font-medium text-red-600">
                            Goalies only
                          </div>
                        )}
                        {(category.max_capacity !== null && category.max_capacity !== undefined) && (
                          <div className={`text-xs ${
                            (() => {
                              const remaining = category.max_capacity - (category.current_count || 0)
                              const categoryWaitlistEntry = userWaitlistEntries[category.id]

                              if (remaining <= 0) {
                                return categoryWaitlistEntry ? 'text-blue-500' : 'text-amber-600'
                              } else {
                                return 'text-gray-500'
                              }
                            })()
                          }`}>
                            {(() => {
                              const remaining = category.max_capacity - (category.current_count || 0)
                              const categoryWaitlistEntry = userWaitlistEntries[category.id]

                              if (categoryWaitlistEntry) {
                                return null
                              }

                              if (category.max_capacity === 0) {
                                return 'Requires captain approval'
                              } else if (remaining <= 0) {
                                return 'Full - Waitlist only'
                              } else if (remaining === 1) {
                                return '1 spot remaining'
                              } else {
                                return `${remaining} spots remaining`
                              }
                            })()}
                          </div>
                        )}
                      </div>
                      <div className={`text-sm font-medium ${
                        isOnWaitlist || isUnavailableDueToExistingRegistration ? 'text-gray-700' :
                        selectedCategoryId === category.id ? 'text-blue-900' : 'text-gray-900'
                      }`}>
                        ${(categoryPrice / 100).toFixed(2)}
                      </div>
                    </div>
                  </div>
                </label>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="mb-4 p-3 bg-gray-50 border border-gray-200 rounded-md">
          <div className="text-gray-600 text-sm">
            No categories configured for this registration.
          </div>
        </div>
      )}

      {/* Registration Summary - Only show if not sold out */}
      {selectedCategoryId && selectedCategory && !isCategoryAtCapacity && (
        <div className="bg-gray-50 rounded-lg p-4 mb-4">
          <h4 className="text-sm font-medium text-gray-900 mb-2">Registration Summary</h4>
          <div className="space-y-1 text-sm">
            <div className="flex justify-between">
              <span className="text-gray-600">Event:</span>
              <span className="text-gray-900">{registration.name}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Type:</span>
              <span className="text-gray-900">{registration.type}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Season:</span>
              <span className="text-gray-900">{registration.season?.name}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-600">Category:</span>
              <span className="text-gray-900">{getCategoryDisplayName(selectedCategory)}</span>
            </div>
            {registration.season && (
              <div className="flex justify-between">
                <span className="text-gray-600">Duration:</span>
                <span className="text-gray-900">
                  {formatDateString(registration.season.start_date)} - {formatDateString(registration.season.end_date)}
                </span>
              </div>
            )}
            {discountValidation?.isValid ? (
              <>
                <div className="flex justify-between">
                  <span className="text-gray-600">Subtotal:</span>
                  <span className="text-gray-900">${(originalAmount / 100).toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-green-600">
                  <span>Discount ({discountValidation.discountCode?.code}):</span>
                  <span>-${(discountAmount / 100).toFixed(2)}</span>
                </div>
                <div className="flex justify-between border-t pt-2 font-medium">
                  <span className="text-gray-900">Total:</span>
                  <span className="text-gray-900">${(finalAmount / 100).toFixed(2)}</span>
                </div>
              </>
            ) : (
              <div className="flex justify-between border-t pt-2 font-medium">
                <span className="text-gray-900">Total:</span>
                <span className="text-gray-900">${(originalAmount / 100).toFixed(2)}</span>
              </div>
            )}
          </div>
        </div>
      )}


      {/* Season Coverage Warning */}
      {shouldShowSeasonWarning && selectedCategory && (
        <div className="mb-4 p-3 bg-yellow-50 border border-yellow-200 rounded-md">
          <div className="text-yellow-800 text-sm">
            <strong>Membership Extension Required:</strong> {membershipWarning}
          </div>
          <div className="mt-2 text-sm">
            {selectedCategory.required_membership_id ? (
              <a
                href={`/user/browse-memberships/${selectedCategory.required_membership_id}?from=/user/browse-registrations/${registration.id}`}
                className="text-yellow-700 underline hover:text-yellow-900"
              >
                Purchase or renew your membership: {selectedCategory.memberships?.name || 'membership'} →
              </a>
            ) : (
              <a href={`/user/browse-memberships?from=/user/browse-registrations/${registration.id}`} className="text-yellow-700 underline hover:text-yellow-900">
                Browse memberships to extend your coverage →
              </a>
            )}
          </div>
        </div>
      )}

      {/* Presale Code Input */}
      {isPresale && (
        <div className="mb-4 p-3 bg-purple-50 border border-purple-200 rounded-md">
          {isLgbtqPresaleEligible ? (
            <div className="text-purple-800 text-sm">
              <div className="flex items-start">
                <svg className="w-5 h-5 mr-2 mt-0.5 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                <div>
                  <div><strong>Pre-Sale Registration:</strong> As an LGBTQ+ member of the organization, you can register in the pre-sale period.</div>
                  <div className="text-purple-800 mt-1">You have early access to this registration. No pre-sale code required.</div>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="text-purple-800 text-sm mb-3">
                <strong>Pre-Sale Registration:</strong> This registration is currently in pre-sale period and requires a special access code.
              </div>
              <div className="text-sm text-purple-700 mb-2">
                If you have a pre-sale code, please enter it here:
              </div>
              <input
                type="text"
                value={presaleCode}
                onChange={(e) => setPresaleCode(e.target.value.toUpperCase().trim())}
                placeholder="Enter pre-sale code"
                className="w-full px-3 py-2 border border-purple-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
              />
              {hasValidPresaleCode && (
                <div className="mt-2 text-sm text-green-700 flex items-center">
                  <svg className="w-4 h-4 mr-1" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                  </svg>
                  Valid pre-sale code entered
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Sold Out / Gated Warning - Only show when selected category is at capacity */}
      {selectedCategory && isCategoryAtCapacity && (() => {
        const isGated = !isUserOnWaitlist && selectedCategory.max_capacity === 0
        const colorClasses = isUserOnWaitlist
          ? { box: 'bg-blue-50 border border-blue-200', icon: 'text-blue-600', heading: 'text-blue-800', body: 'text-blue-700' }
          : isGated
          ? { box: 'bg-amber-50 border border-amber-200', icon: 'text-amber-600', heading: 'text-amber-800', body: 'text-amber-700' }
          : { box: 'bg-red-50 border border-red-200', icon: 'text-red-600', heading: 'text-red-800', body: 'text-red-700' }

        return (
          <div className={`mb-4 p-3 rounded-md ${colorClasses.box}`}>
            <div className="flex items-center mb-2">
              {isUserOnWaitlist ? (
                <svg className={`h-5 w-5 ${colorClasses.icon} mr-2`} fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
              ) : isGated ? (
                <svg className={`h-5 w-5 ${colorClasses.icon} mr-2`} fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M5 9V7a5 5 0 0110 0v2a2 2 0 012 2v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5a2 2 0 012-2zm8-2v2H7V7a3 3 0 016 0z" clipRule="evenodd" />
                </svg>
              ) : (
                <svg className={`h-5 w-5 ${colorClasses.icon} mr-2`} fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                </svg>
              )}
              <h4 className={`text-sm font-medium ${colorClasses.heading}`}>
                {isUserOnWaitlist ? 'You\'re on the Waitlist' : isGated ? 'Requires Captain Approval' : 'Category Sold Out'}
              </h4>
            </div>
            <p className={`text-sm ${colorClasses.body}`}>
              {isUserOnWaitlist ? (
                `You're on the waitlist. If you're selected, you'll be charged at that time.`
              ) : isGated ? (
                `This category requires captain approval. Join the waitlist — your captain will review the list and select who gets added to the roster, and you'll only be charged if you're selected.`
              ) : (
                `This category is currently full (${selectedCategory.current_count} spots filled). Join the waitlist and you'll be charged only if you're selected.`
              )}
            </p>
          </div>
        )
      })()}

      {/* Survey Section */}
      {selectedCategory && registration.require_survey && registration.survey_id && (
        <div className="mb-4">
          {!surveyCompleted && !surveyStarted && (
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-4">
              <div className="flex items-center mb-3">
                <svg className="h-5 w-5 text-blue-600 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                <h3 className="text-lg font-medium text-blue-800">Complete Survey</h3>
                {registration.require_survey && (
                  <span className="ml-2 inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
                    Required
                  </span>
                )}
              </div>
              <p className="text-sm text-blue-700 mb-4">
                Please complete this survey to proceed with your registration. Your responses help us improve the event experience.
              </p>
              <button
                onClick={handleStartSurvey}
                className="w-full flex justify-center py-2 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
              >
                Start Survey
              </button>
            </div>
          )}

          {surveyCompleted && (
            <div className="p-4 bg-green-50 border border-green-200 rounded-lg mb-4">
              <div className="flex items-center">
                <svg className="h-5 w-5 text-green-400 mr-2" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                <h3 className="text-sm font-medium text-green-800">Survey Completed</h3>
              </div>
              <div className="mt-2 text-sm text-green-700">
                Thank you for completing the survey! You can now proceed with registration.
              </div>
            </div>
          )}

          {surveyStarted && !surveyCompleted && (
            <TallySurveyEmbed 
              surveyId={registration.survey_id}
              userEmail={userEmail}
              userId={userId}
              firstName={firstName}
              lastName={lastName}
              registrationCategory={selectedCategory ? getCategoryDisplayName(selectedCategory) : 'Unknown'}
              onComplete={handleSurveyComplete}
              onClose={handleSurveyClose}
              onError={(error) => setError(`Survey error: ${error}`)}
            />
          )}
        </div>
      )}

      {/* Discount Code Section */}
      {selectedCategory && isTimingAvailable && !isUserOnWaitlist && registration.allow_discounts !== false && (
        <div className="mb-4 p-3 bg-green-50 border border-green-200 rounded-md">
          <div className="flex items-start">
            <svg className="h-5 w-5 text-green-600 mr-2 mt-0.5 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
              <path fillRule="evenodd" d="M5 5a3 3 0 015-2.236A3 3 0 0114.83 6H16a2 2 0 110 4h-5V9a1 1 0 10-2 0v1H4a2 2 0 110-4h1.17C5.06 5.687 5 5.35 5 5zm4 1V5a1 1 0 10-1 1h1zm3 0a1 1 0 10-1-1v1h1z" clipRule="evenodd" />
            </svg>
            <div>
              <div className="text-sm font-medium text-green-800">Discount Code (Optional)</div>
              <div className="text-sm text-green-700 mt-1">
                Have a discount code? Enter it here to apply your discount:
              </div>
              {isCategoryAtCapacity && (
                <div className="text-xs text-green-600 mt-1 italic">
                  Your discount code will be applied automatically if you are selected from the waitlist.
                </div>
              )}
              <input
                type="text"
                value={discountCode}
                onChange={(e) => setDiscountCode(e.target.value.toUpperCase().trim())}
                placeholder="Enter discount code"
                className="w-full px-3 py-2 border border-green-300 rounded-md text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-green-500 focus:border-green-500 mt-2"
              />
              
              {/* Validation States */}
              {isValidatingDiscount && (
                <div className="mt-2 text-sm text-green-700 flex items-center">
                  <svg className="animate-spin w-4 h-4 mr-1" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                  Validating discount code...
                </div>
              )}
              
              {discountValidation?.isValid && (
                <div className={`mt-2 text-sm flex items-start ${discountValidation.isPartialDiscount ? 'text-yellow-700' : 'text-green-700'}`}>
                  <svg className="w-5 h-5 mr-2 mt-0.5 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
                    {discountValidation.isPartialDiscount ? (
                      <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
                    ) : (
                      <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                    )}
                  </svg>
                  <div>
                    <div className="font-medium">
                      {discountValidation.isPartialDiscount ? (
                        discountValidation.partialDiscountMessage
                      ) : (
                        <>
                          {discountValidation.discountCode?.percentage}% discount applied!
                          Save ${((discountValidation.discountAmount ?? 0) / 100).toFixed(2)}
                        </>
                      )}
                    </div>
                    {!discountValidation.isPartialDiscount && (
                      <div className="text-xs">
                        {discountValidation.discountCode?.category.name}
                      </div>
                    )}
                  </div>
                </div>
              )}
              
              {discountValidation?.isValid === false && discountCode && (
                <div className="mt-2 text-sm text-red-700 flex items-center">
                  <svg className="w-4 h-4 mr-1" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                  </svg>
                  {discountValidation.error}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Payment Plan Option - Only show for eligible users with saved payment method.
          Also offered when joining a waitlist (#442): the choice is stored and applied at selection. */}
      {selectedCategory && !isAlternateSelected && finalAmount > 0 && isTimingAvailable && !(isCategoryAtCapacity && isUserOnWaitlist) && paymentPlanEligible && (
        <div className="mb-4 p-4 bg-blue-50 border border-blue-200 rounded-md">
          <div className="flex items-start mb-3">
            <svg className="h-5 w-5 text-blue-600 mr-2 mt-0.5 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
              <path d="M4 4a2 2 0 00-2 2v1h16V6a2 2 0 00-2-2H4z" />
              <path fillRule="evenodd" d="M18 9H2v5a2 2 0 002 2h12a2 2 0 002-2V9zM4 13a1 1 0 011-1h1a1 1 0 110 2H5a1 1 0 01-1-1zm5-1a1 1 0 100 2h1a1 1 0 100-2H9z" clipRule="evenodd" />
            </svg>
            <div className="flex-1">
              <div className="text-sm font-medium text-blue-900 mb-2">Payment Options</div>
              <div className="space-y-2">
                {/* Pay in Full Option */}
                <label className={`flex items-start p-3 rounded-lg border cursor-pointer transition-colors ${
                  !usePaymentPlan
                    ? 'border-blue-600 bg-white ring-2 ring-blue-600'
                    : 'border-blue-200 bg-white hover:border-blue-300'
                }`}>
                  <input
                    type="radio"
                    name="paymentOption"
                    value="full"
                    checked={!usePaymentPlan}
                    onChange={() => setUsePaymentPlan(false)}
                    className="appearance-none w-0 h-0 m-0 p-0"
                  />
                  <div className="flex-1">
                    <div className="text-sm font-medium text-gray-900">Pay in Full</div>
                    <div className="text-sm text-gray-600">
                      Pay ${(finalAmount / 100).toFixed(2)} {isCategoryAtCapacity ? 'if selected' : 'today'}
                    </div>
                  </div>
                </label>

                {/* Payment Plan Option */}
                <label className={`flex items-start p-3 rounded-lg border cursor-pointer transition-colors ${
                  usePaymentPlan
                    ? 'border-blue-600 bg-white ring-2 ring-blue-600'
                    : 'border-blue-200 bg-white hover:border-blue-300'
                }`}>
                  <input
                    type="radio"
                    name="paymentOption"
                    value="plan"
                    checked={usePaymentPlan}
                    onChange={() => setUsePaymentPlan(true)}
                    className="appearance-none w-0 h-0 m-0 p-0"
                  />
                  <div className="flex-1">
                    <div className="text-sm font-medium text-gray-900">4-Month Payment Plan</div>
                    <div className="text-sm text-gray-600 mb-2">
                      Pay in 4 equal monthly installments
                    </div>
                    {usePaymentPlan && (
                      <div className="mt-2 p-2 bg-gray-50 rounded text-xs space-y-1">
                        <div className="font-medium text-gray-700 mb-1">Payment Schedule:</div>
                        <div className="flex justify-between text-gray-600">
                          <span>{isCategoryAtCapacity ? 'When selected' : 'Today'} (Payment 1 of 4):</span>
                          <span className="font-medium text-gray-900">${(Math.round(finalAmount / 4) / 100).toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between text-gray-600">
                          <span>{isCategoryAtCapacity ? '30 days later' : 'In 30 days'} (Payment 2 of 4):</span>
                          <span className="font-medium text-gray-900">${(Math.round(finalAmount / 4) / 100).toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between text-gray-600">
                          <span>{isCategoryAtCapacity ? '60 days later' : 'In 60 days'} (Payment 3 of 4):</span>
                          <span className="font-medium text-gray-900">${(Math.round(finalAmount / 4) / 100).toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between text-gray-600">
                          <span>{isCategoryAtCapacity ? '90 days later' : 'In 90 days'} (Payment 4 of 4):</span>
                          <span className="font-medium text-gray-900">${(Math.round(finalAmount / 4) / 100).toFixed(2)}</span>
                        </div>
                        <div className="border-t border-gray-200 mt-2 pt-1 flex justify-between font-medium">
                          <span className="text-gray-700">Total:</span>
                          <span className="text-gray-900">${(finalAmount / 100).toFixed(2)}</span>
                        </div>
                      </div>
                    )}
                  </div>
                </label>
              </div>
              <div className="mt-2 text-xs text-blue-700">
                <svg className="inline w-4 h-4 mr-1" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                </svg>
                Payment plan uses your saved payment method for automatic monthly charges
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Payment Method Notice - Only show for non-alternate categories that require payment and user doesn't have saved method */}
      {selectedCategory && !isAlternateSelected && originalAmount > 0 && isTimingAvailable && !isCategoryAtCapacity && userHasSavedPaymentMethod === false && (
        <div className="mb-4">
          <PaymentMethodNotice
            userEmail={userEmail}
            onSavePaymentChange={setShouldSavePaymentMethod}
            showForAlternate={false}
            paymentPlanEnabled={paymentPlanEnabled}
          />
        </div>
      )}

      {/* Policy Acceptance */}
      {selectedCategoryId && (
        <div className="mb-4">
          <PolicyAcceptanceCheckbox
            checked={policiesAccepted}
            onChange={setPoliciesAccepted}
          />
        </div>
      )}

      {/* Error Display */}
      {error && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-md">
          <div className="text-red-800 text-sm">{error}</div>
        </div>
      )}

      {/* Register Button */}
      <PrimaryCtaButton
        onClick={handlePurchase}
        disabled={isLoading || !selectedCategoryId || !policiesAccepted || !isCategoryEligible || !hasSeasonCoverage || !isTimingAvailable || (isCategoryAtCapacity && isUserOnWaitlist) || (selectedCategory && ((selectedCategory.id !== 'alternate' && isAlreadyRegistered) || (selectedCategory.id === 'alternate' && isUserAlreadyAlternate))) || (registration.require_survey && !surveyCompleted)}
        emphasis={isCategoryAtCapacity && !isUserOnWaitlist ? 'amber' : 'default'}
      >
        {isLoading ? 'Processing...' :
         !selectedCategoryId ? 'Select Category to Continue' :
         (selectedCategory && selectedCategory.id !== 'alternate' && isAlreadyRegistered) ? 'Registered' :
         (selectedCategory && selectedCategory.id === 'alternate' && isUserAlreadyAlternate) ? 'Registered' :
         !policiesAccepted ? ACCEPT_POLICIES_BUTTON_LABEL :
         !isCategoryEligible ? (isGoalieOnlySelectedCategory && !isGoalieEligibleForSelected ? 'Goalies Only' : 'Membership Required') :
         !hasSeasonCoverage ? 'Membership Extension Required' :
         !isTimingAvailable ? (isPresale ? 'Pre-Sale Code Required' : 'Registration Not Available') :
         (registration.require_survey && !surveyCompleted) ? 'Complete Survey to Continue' :
         (isCategoryAtCapacity && isUserOnWaitlist) ? 'On Waitlist' :
         (isCategoryAtCapacity && selectedCategory?.max_capacity === 0) ? 'Request to Join' :
         isCategoryAtCapacity ? 'Join Waitlist' :
         'Register Now'}
      </PrimaryCtaButton>

      {/* Setup Intent Form Modal */}
      {showSetupIntentForm && (
        <div 
          className="fixed inset-0 bg-gray-500 bg-opacity-25 backdrop-blur-sm flex items-center justify-center p-4 z-50"
          onClick={closeModal}
        >
          <div 
            className="bg-white rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center mb-2">
              <h3 className="text-lg font-medium text-gray-900">Setup Payment Method</h3>
              <button
                onClick={closeModal}
                className="text-gray-400 hover:text-gray-600"
              >
                <span className="sr-only">Close</span>
                ✕
              </button>
            </div>
            <p className="text-sm text-gray-600 mb-4">Save your payment method to register as an alternate.</p>
            <PaymentMethodSetup
              showModal={false}
              registrationName={registration.name}
              alternatePrice={registration.alternate_price}
              buttonText={isAlternateSelected ? "Save Payment Method & Register as Alternate" : "Save Payment Method & Join Waitlist"}
              onSuccess={async () => {
                // Close setup form
                setShowSetupIntentForm(false)

                // Determine which API to call based on what the user was trying to do
                if (isAlternateSelected) {
                  // User was trying to register as alternate
                  try {
                    const response = await fetch('/api/user-alternate-registrations', {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                      },
                      body: JSON.stringify({
                        registration_id: registration.id,
                        discount_code_id: discountValidation?.isValid ? discountValidation.discountCode?.id : null,
                        policiesAccepted,
                      }),
                    })
                    if (!response.ok) {
                      const errorData = await response.json()
                      throw new Error(errorData.error || 'Failed to register as alternate')
                    }
                    showSuccess(
                      'Alternate Registration Complete!',
                      'You\'ve been registered as an alternate. You\'ll be notified if selected for games.'
                    )
                    // Redirect to dashboard after success
                    setTimeout(() => router.push('/user'), 2000)
                  } catch (err) {
                    const errorMessage = err instanceof Error ? err.message : 'An error occurred'
                    setError(errorMessage)
                    showError('Alternate Registration Error', errorMessage)
                  }
                } else if (isCategoryAtCapacity) {
                  // User was trying to join waitlist
                  try {
                    const response = await fetch('/api/join-waitlist', {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                      },
                      body: JSON.stringify({
                        registrationId: registration.id,
                        categoryId: selectedCategoryId,
                        discountCodeId: discountValidation?.discountCodeId || null,
                        policiesAccepted,
                      }),
                    })
                    if (!response.ok) {
                      const errorData = await response.json()
                      throw new Error(errorData.error || 'Failed to join waitlist')
                    }
                    const result = await response.json()
                    // Update local state to reflect new waitlist entry
                    if (selectedCategoryId) {
                      setUserWaitlistEntries(prev => ({
                        ...prev,
                        [selectedCategoryId]: {
                          position: result.position,
                          id: result.waitlistId
                        }
                      }))
                    }
                    showSuccess(
                      'Waitlist Joined!',
                      `You've been added to the waitlist. If you're selected, you'll be charged at that time.`
                    )
                  } catch (err) {
                    const errorMessage = err instanceof Error ? err.message : 'An error occurred'
                    setError(errorMessage)
                    showError('Waitlist Error', errorMessage)
                  }
                }
              }}
            />
          </div>
        </div>
      )}

      {/* Payment Form Modal */}
      {showPaymentForm && (
        <div 
          className="fixed inset-0 bg-gray-500 bg-opacity-25 backdrop-blur-sm flex items-center justify-center p-4 z-50"
          onClick={closeModal}
        >
          <div 
            className="bg-white rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-medium text-gray-900">Complete Registration</h3>
              <button
                onClick={closeModal}
                className="text-gray-400 hover:text-gray-600"
              >
                <span className="sr-only">Close</span>
                ✕
              </button>
            </div>
            
            <div className="mb-4 p-3 bg-gray-50 rounded">
              <div className="text-sm text-gray-600">{registration.name} - {selectedCategory ? getCategoryDisplayName(selectedCategory) : ''}</div>
              
              {/* Pricing Breakdown */}
              {discountValidation?.isValid ? (
                <div className="mt-2 space-y-1">
                  <div className="flex justify-between text-sm text-gray-600">
                    <span>Subtotal:</span>
                    <span>${(originalAmount / 100).toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm text-green-600">
                    <span>Discount ({discountValidation.discountCode?.code}):</span>
                    <span>-${(discountAmount / 100).toFixed(2)}</span>
                  </div>
                  <div className="border-t pt-1 flex justify-between font-medium text-gray-900">
                    <span>Total:</span>
                    <span>${(finalAmount / 100).toFixed(2)}</span>
                  </div>
                </div>
              ) : (
                <div className="text-sm text-gray-600 mt-2">Total: <span className="font-medium text-gray-900">${(originalAmount / 100).toFixed(2)}</span></div>
              )}
            </div>

            {clientSecret ? (
              <Elements stripe={stripePromise} options={{ clientSecret }}>
                <PaymentForm
                  registrationId={registration.id}
                  categoryId={selectedCategoryId!}
                  amount={amountToCharge}
                  userEmail={userEmail}
                  reservationExpiresAt={reservationExpiresAt || undefined}
                  onTimerExpired={handleTimerExpired}
                  paymentIntentId={paymentIntentId || undefined}
                  shouldSavePaymentMethod={shouldSavePaymentMethod}
                  onSuccess={() => {
                    setShowPaymentForm(false)
                    setShowSetupIntentForm(false)
                    setClientSecret(null)
                    // Reset form state
                    setSelectedCategoryId(null)
                    setDiscountCode('')
                    setDiscountValidation(null)
                    setError(null)
                    
                    // Show success notification
                    showSuccess(
                      'Registration Successful!',
                      `You are now registered for ${registration.name}.`
                    )

                    // Redirect to dashboard after success
                    setTimeout(() => router.push('/user'), 2000)
                  }}
                  onError={(error) => {
                    setError(error)
                    setShowPaymentForm(false)
                    setShowSetupIntentForm(false)
                    
                    // Show error notification
                    showError(
                      'Registration Failed', 
                      error || 'There was an issue processing your registration. Please try again.'
                    )
                  }}
                />
              </Elements>
            ) : (
              // Show loading skeleton while payment intent is being created
              <div className="space-y-4">
                <div className="text-center text-sm text-gray-500 mb-4">
                  Setting up secure payment...
                </div>
                <div className="space-y-4 animate-pulse">
                  <div className="space-y-3">
                    <div className="h-4 bg-gray-200 rounded w-24"></div>
                    <div className="h-12 bg-gray-200 rounded"></div>
                  </div>
                  <div className="space-y-3">
                    <div className="h-4 bg-gray-200 rounded w-32"></div>
                    <div className="h-12 bg-gray-200 rounded"></div>
                  </div>
                  <div className="space-y-3">
                    <div className="h-4 bg-gray-200 rounded w-20"></div>
                    <div className="h-12 bg-gray-200 rounded"></div>
                  </div>
                  <div className="h-12 bg-gray-300 rounded"></div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Payment Confirmation Screen Modal */}
      {showConfirmationScreen && clientSecret && (
        <div 
          className="fixed inset-0 bg-gray-500 bg-opacity-25 backdrop-blur-sm flex items-center justify-center p-4 z-50"
          onClick={closeModal}
        >
          <div onClick={(e) => e.stopPropagation()}>
            <Elements stripe={stripePromise} options={{ clientSecret }}>
              <SavedPaymentConfirmation
                userEmail={userEmail}
                amount={amountToCharge}
                clientSecret={clientSecret}
                paymentMethodId={savedPaymentMethodId || ''}
                originalAmount={originalAmount}
                discountAmount={discountAmount}
                discountCode={discountValidation?.isValid ? discountCode : undefined}
                registrationName={registration.name}
                categoryName={selectedCategory ? getCategoryDisplayName(selectedCategory) : ''}
                seasonName={registration.season?.name}
                registrationId={registration.id}
                categoryId={selectedCategoryId || undefined}
                reservationExpiresAt={reservationExpiresAt || undefined}
                onTimerExpired={handleTimerExpired}
                onSuccess={handleSavedPaymentSuccess}
                onError={handleSavedPaymentError}
                onUseDifferentMethod={handleUseDifferentMethod}
                onCancel={closeModal}
              />
            </Elements>
          </div>
        </div>
      )}
    </div>
  )
}