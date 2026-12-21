import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ session: vi.fn(), service: vi.fn(), access: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.session }))
vi.mock('@/lib/supabase/service', () => ({ createSecretClient: mocks.service }))
vi.mock('@/lib/trips/access', () => ({ resolveTripWriteAccess: mocks.access }))
import { POST } from './route'

const emailId = 'c0d0e000-1234-4321-8123-aaaaaaaaaaaa'
const item = { kind: 'hotel', start_location: 'Tokyo', start_date: '2026-12-01' }
const own = { id: 'item-a', trip_id: 'trip-a', user_id: 'alice' }
let links: { id: string; trip_id: string | null; user_id: string }[]
let mutations: string[]
let denyUpdate: boolean

function client(scope: 'session' | 'service') {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'alice' } } }) },
    from: (table: string) => {
      let operation = 'read'
      const filters = new Map<string, unknown>()
      const execute = () => {
        if (operation !== 'read') {
          mutations.push([scope, table, operation].join('/'))
          if (table === 'trip_items' && operation !== 'insert') {
            expect(filters.get('source_email_id')).toBe(emailId)
            expect(filters.has('trip_id')).toBe(true)
            expect(filters.has('user_id')).toBe(true)
          }
          if (table === 'trips' && denyUpdate) return { error: { code: 'denied' }, data: null }
          return { data: { id: 'updated' }, error: null }
        }
        if (table === 'source_emails') return { data: { id: emailId, extracted_json: { items: [item] } }, error: null }
        if (table === 'trip_items' && filters.has('source_email_id')) return { data: links, error: null }
        if (table === 'trip_items') return { data: [item], error: null }
        if (table === 'trips') return { data: { primary_location: 'Paris' }, error: null }
        throw new Error('Unexpected read')
      }
      const q = {
        eq: (key: string, value: unknown) => { filters.set(key, value); return q },
        is: (key: string, value: unknown) => { filters.set(key, value); return q },
        select: () => q, order: () => q,
        update: () => { operation = 'update'; return q },
        delete: () => { operation = 'delete'; return q },
        insert: () => { operation = 'insert'; return q },
        single: execute, maybeSingle: execute,
        then: (resolve: (v: unknown) => void) => resolve(execute()),
      }
      return q
    },
  }
}

function correct(items: typeof item[] = [item]) {
  const request = new NextRequest('https://example.invalid/corrections', {
    method: 'POST', body: JSON.stringify({ corrected_items: items, create_example: false }),
  })
  return POST(request, { params: Promise.resolve({ id: emailId }) })
}

describe('email correction write scope', () => {
  beforeEach(() => {
    links = [own]
    mutations = []
    denyUpdate = false
    mocks.session.mockReturnValue(client('session'))
    mocks.service.mockReturnValue(client('service'))
    mocks.access.mockReset().mockResolvedValue({ allowed: true, trip: { user_id: 'alice' } })
  })

  it('checks every linked trip before changing the email or removing items', async () => {
    links.push({ id: 'item-b', trip_id: 'trip-b', user_id: 'bob' })
    mocks.access.mockResolvedValueOnce({ allowed: true, trip: { user_id: 'alice' } })
      .mockResolvedValueOnce({ allowed: false, reason: 'viewer' })
    expect((await correct()).status).toBe(403)
    expect(mutations).toEqual([])
  })

  it('rejects mismatched owner metadata and foreign unattached items', async () => {
    links = [{ ...own, user_id: 'bob' }]
    expect((await correct()).status).toBe(403)
    links[0].trip_id = null
    expect((await correct()).status).toBe(403)
    expect(mutations).toEqual([])
  })

  it.each(['alice', 'bob'])('uses session permissions for allowed trip owner %s', async owner => {
    links = [{ ...own, user_id: owner }]
    mocks.access.mockResolvedValue({ allowed: true, trip: { user_id: owner } })
    expect((await correct()).status).toBe(200)
    expect(mutations).toEqual(['service/source_emails/update', 'session/trip_items/update', 'session/trips/update'])
  })

  it('uses the session for deletions and recomputes only the authorized trip', async () => {
    expect((await correct([])).status).toBe(200)
    expect(mutations).toContain('session/trip_items/delete')
    expect(mutations).toContain('session/trips/update')
  })

  it('does not retry a denied refresh with elevated permissions', async () => {
    denyUpdate = true
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await correct()).status).toBe(500)
      expect(mutations).not.toContain('service/trips/update')
    } finally { err.mockRestore() }
  })
})
