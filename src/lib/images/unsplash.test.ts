import { afterEach, describe, expect, it, vi } from 'vitest'
import { getPrimaryLocation } from '@/lib/trips/assignment'
import { parseRestaurantReservationEmail } from '@/lib/email/restaurant-reservation'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetModules()
})

async function setup() {
  vi.stubEnv('UNSPLASH_ACCESS_KEY', 'test-only')
  const fetcher = vi.fn(async (url: string) => {
    expect(new URL(url).hostname).toBe('api.unsplash.com')
    return Response.json({ results: [] })
  })
  vi.stubGlobal('fetch', fetcher)
  const { getDestinationImageUrl } = await import('./unsplash')
  return { fetcher, getDestinationImageUrl }
}

describe('automatic cover search', () => {
  it('makes no request for unknown destinations, greetings, street addresses or titles', async () => {
    const { fetcher, getDestinationImageUrl } = await setup()
    for (const location of ['Hello, Example Guest', '123 Example Road, London', 'Dinner for Guest', 'Unknown City', 'ref@example.invalid', '']) {
      expect(await getDestinationImageUrl(location)).toBeNull()
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('constructs queries from local constants and never falls back to private text', async () => {
    const { fetcher, getDestinationImageUrl } = await setup()
    for (const location of ['HND', 'Tokyo, Guest REF123', 'Guest REF123 (HND)']) {
      await getDestinationImageUrl(location)
    }
    expect(fetcher).toHaveBeenCalledTimes(3)
    for (const [url] of fetcher.mock.calls) {
      expect(new URL(url).searchParams.get('query')).toBe('Tokyo neon streets Shibuya night')
    }
  })

  it('keeps a restaurant address local and uses just the independently matched city', async () => {
    const { fetcher, getDestinationImageUrl } = await setup()
    const lines = ['Hello, Example Guest', 'Example Bistro', 'Confirmation # 12345', 'Jul 4, 2026', '7:45 PM', '2 People']
    const parse = () => parseRestaurantReservationEmail('Reservation Accepted', lines.join('\n'))
    const noAddress = parse()
    expect(noAddress?.start_location).toBeNull()
    expect(getPrimaryLocation([noAddress!])).toBeNull()
    lines.push('123 Example Road, Tokyo, Japan')
    const withAddress = parse()
    expect(withAddress?.start_location).toBe('123 Example Road, Tokyo, Japan')
    const city = getPrimaryLocation([withAddress!])
    expect(city).toBe('Tokyo')
    await getDestinationImageUrl(city!)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(new URL(fetcher.mock.calls[0][0]).searchParams.get('query')).toBe('Tokyo neon streets Shibuya night')
  })
})
