import { isRegistrationCurrent, isEventLikeRegistrationType } from '@/lib/registration-status'

describe('isRegistrationCurrent', () => {
  const now = new Date('2026-12-04T12:00:00Z')
  const pastSeason = { end_date: '2026-08-31' }
  const futureSeason = { end_date: '2027-03-31' }

  it('treats a dated event as current until its end_date', () => {
    expect(isRegistrationCurrent({ type: 'scrimmage', end_date: '2026-11-29T23:30:00Z', season: futureSeason }, now)).toBe(false)
    expect(isRegistrationCurrent({ type: 'event', end_date: '2026-12-10T23:30:00Z', season: pastSeason }, now)).toBe(true)
    expect(isRegistrationCurrent({ type: 'tournament', end_date: '2026-12-04T12:00:00Z', season: null }, now)).toBe(true)
  })

  it('falls back to the season for teams and undated events', () => {
    expect(isRegistrationCurrent({ type: 'team', end_date: '2026-01-01', season: futureSeason }, now)).toBe(true)
    expect(isRegistrationCurrent({ type: 'team', end_date: null, season: pastSeason }, now)).toBe(false)
    expect(isRegistrationCurrent({ type: 'event', end_date: null, season: futureSeason }, now)).toBe(true)
  })

  it('is not current without a season or event date', () => {
    expect(isRegistrationCurrent({ type: 'team', end_date: null, season: null }, now)).toBe(false)
  })

  it('recognises event-like types', () => {
    expect(['event', 'scrimmage', 'tournament'].every(isEventLikeRegistrationType)).toBe(true)
    expect(isEventLikeRegistrationType('team')).toBe(false)
    expect(isEventLikeRegistrationType(null)).toBe(false)
  })
})
