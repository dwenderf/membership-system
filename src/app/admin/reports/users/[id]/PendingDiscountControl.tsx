'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useToast } from '@/contexts/ToastContext'

interface PendingDiscountControlProps {
  userId: string
  type: 'alternate' | 'waitlist'
  entryId: string
  /** The code currently stored on the entry, or null. */
  currentCode: string | null
}

/**
 * Shows the discount code that will be applied when an alternate or waitlist
 * entry is charged, with links to add, change or remove it.
 */
export default function PendingDiscountControl({ userId, type, entryId, currentCode }: PendingDiscountControlProps) {
  const [isEditing, setIsEditing] = useState(false)
  const [code, setCode] = useState(currentCode ?? '')
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { showSuccess, showError } = useToast()
  const router = useRouter()

  const save = async (nextCode: string | null) => {
    setIsSaving(true)
    setError(null)
    try {
      const response = await fetch(`/api/admin/users/${userId}/pending-discounts`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, entryId, code: nextCode }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        setError(data.error || 'Failed to update discount code')
        return
      }
      showSuccess(data.discountCode ? `Discount code ${data.discountCode.code} applied` : 'Discount code removed')
      setIsEditing(false)
      router.refresh()
    } catch {
      showError('An unexpected error occurred')
    } finally {
      setIsSaving(false)
    }
  }

  if (isEditing) {
    return (
      <form
        className="flex flex-col items-end gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          if (code.trim()) save(code)
        }}
      >
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="CODE"
            aria-label="Discount code"
            autoFocus
            disabled={isSaving}
            className="w-28 rounded border border-gray-300 px-2 py-1 text-xs uppercase focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <button
            type="submit"
            disabled={isSaving || !code.trim()}
            className="text-xs font-medium text-blue-600 hover:text-blue-500 disabled:text-gray-400"
          >
            {isSaving ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            disabled={isSaving}
            onClick={() => {
              setIsEditing(false)
              setCode(currentCode ?? '')
              setError(null)
            }}
            className="text-xs text-gray-500 hover:text-gray-700"
          >
            Cancel
          </button>
        </div>
        {error && <div className="text-xs text-red-600">{error}</div>}
      </form>
    )
  }

  return (
    <div className="flex flex-col items-end gap-0.5">
      {currentCode ? (
        <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
          {currentCode}
        </span>
      ) : (
        <span className="text-xs text-gray-400">No discount</span>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setIsEditing(true)}
          disabled={isSaving}
          className="text-xs text-blue-600 hover:text-blue-500"
        >
          {currentCode ? 'Change discount' : 'Add discount'}
        </button>
        {currentCode && (
          <button
            type="button"
            onClick={() => save(null)}
            disabled={isSaving}
            className="text-xs text-red-600 hover:text-red-500 disabled:text-gray-400"
          >
            {isSaving ? 'Removing…' : 'Remove'}
          </button>
        )}
      </div>
      {error && <div className="text-xs text-red-600">{error}</div>}
    </div>
  )
}
