/**
 * Browser helper: lock in the user's spot server-side right before a payment is submitted.
 * Extends the reservation (or re-takes it if it lapsed and a spot is still free) via
 * /api/commit-registration-spot. Fails closed: any error means "do not submit the payment".
 */
export type CommitSpotResult =
  | { ok: true; expiresAt: string | null }
  | { ok: false; message: string }

export async function commitRegistrationSpot(registrationId: string, categoryId: string): Promise<CommitSpotResult> {
  const fallback = 'Could not confirm your spot. Please try again.'
  try {
    const response = await fetch('/api/commit-registration-spot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ registrationId, categoryId }),
    })
    const data = await response.json().catch(() => null)
    if (!response.ok) return { ok: false, message: data?.error || fallback }
    return { ok: true, expiresAt: data?.expiresAt ?? null }
  } catch {
    return { ok: false, message: fallback }
  }
}
