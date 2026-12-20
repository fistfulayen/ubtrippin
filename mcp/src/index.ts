#!/usr/bin/env node
/**
 * UBTRIPPIN MCP Server
 *
 * Exposes your UBTRIPPIN trip data as MCP tools and resources.
 * Works with Claude Desktop, Cursor, Windsurf, and any MCP-compatible client.
 *
 * Configuration:
 *   UBT_API_KEY   — Your UBTRIPPIN API key (from ubtrippin.xyz/settings)
 *   UBT_BASE_URL  — Optional: override base URL (default: https://www.ubtrippin.xyz)
 */

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { registerFamilyTools } from './tools/family.js'
import { registerAffiliateTools } from './tools/affiliate.js'

const API_KEY = process.env.UBT_API_KEY
const BASE_URL = (process.env.UBT_BASE_URL || 'https://www.ubtrippin.xyz').replace(/\/$/, '')

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TripItem {
  id: string
  trip_id: string
  kind: string
  provider: string
  traveler_names: string[] | null
  start_ts: string | null
  end_ts: string | null
  start_date: string | null
  end_date: string | null
  start_location: string | null
  end_location: string | null
  summary: string | null
  details_json: Record<string, unknown> | null
  status: string | null
  confidence: number | null
  needs_review: boolean
}

interface Trip {
  id: string
  title: string
  start_date: string | null
  end_date: string | null
  primary_location: string | null
  travelers: string[] | null
  notes: string | null
  cover_image_url: string | null
  share_enabled: boolean
  created_at: string
  updated_at: string
}

interface TripWithItems extends Trip {
  items: TripItem[]
}

interface CityGuide {
  id: string
  city: string
  country: string | null
  country_code: string | null
  is_public: boolean
  share_token: string | null
  entry_count: number
  created_at: string
  updated_at: string
}

interface GuideEntry {
  id: string
  guide_id: string
  name: string
  category: string
  status: 'visited' | 'to_try'
  description: string | null
  address: string | null
  latitude: number | null
  longitude: number | null
  website_url: string | null
  rating: number | null
  recommended_by: string | null
  tags: string[]
  source: string
  created_at: string
}

interface CityGuideWithEntries extends CityGuide {
  entries: GuideEntry[]
}

interface Webhook {
  id: string
  url: string
  description: string | null
  secret_masked: string
  events: string[]
  enabled: boolean
  created_at: string
  updated_at: string
}

interface WebhookDelivery {
  id: string
  webhook_id: string
  event: string
  payload: Record<string, unknown>
  status: 'pending' | 'success' | 'failed'
  attempts: number
  last_attempt_at: string | null
  last_response_code: number | null
  last_response_body: string | null
  created_at: string
}

// ---------------------------------------------------------------------------
// API client helpers
// ---------------------------------------------------------------------------

function authHeaders(): Record<string, string> {
  if (!API_KEY) {
    throw new Error(
      'UBT_API_KEY is not set. Generate an API key at ubtrippin.xyz/settings and set it as UBT_API_KEY.'
    )
  }
  return {
    Authorization: `Bearer ${API_KEY}`,
    'Content-Type': 'application/json',
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, { headers: authHeaders(), ...init })

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    let errMsg = `API error ${res.status}`
    try {
      const json = JSON.parse(body) as { error?: { message?: string } }
      errMsg = json?.error?.message || errMsg
    } catch {}
    throw new Error(errMsg)
  }

  return res.json() as Promise<T>
}

// ---------------------------------------------------------------------------
// iCal generator (minimal — used by get_calendar tool)
// ---------------------------------------------------------------------------

function escapeIcal(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n')
}

function toIcalDate(dateStr: string): string {
  // dateStr is YYYY-MM-DD — return as all-day date
  return dateStr.replace(/-/g, '')
}

function toIcalDateTime(tsStr: string): string {
  // tsStr is ISO 8601 UTC — format as YYYYMMDDTHHMMSSZ
  return tsStr.replace(/[-:]/g, '').replace(/\.\d+/, '').replace(' ', 'T')
}

function generateTripIcal(trip: TripWithItems): string {
  const kindEmoji: Record<string, string> = {
    flight: '✈️',
    hotel: '🏨',
    train: '🚂',
    car: '🚗',
    ferry: '⛴️',
    activity: '🎭',
    other: '📌',
  }

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//UBTRIPPIN//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${escapeIcal(trip.title)}`,
    'X-WR-CALDESC:UBTRIPPIN itinerary',
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
  ]

  for (const item of trip.items) {
    const emoji = kindEmoji[item.kind] || '📌'
    const summary = item.summary || `${item.provider} ${item.kind}`
    const uid = `ubt-item-${item.id}@ubtrippin.xyz`

    let dtstart = ''
    let dtend = ''

    if (item.start_ts) {
      dtstart = `DTSTART:${toIcalDateTime(item.start_ts)}`
      dtend = `DTEND:${toIcalDateTime(item.end_ts || item.start_ts)}`
    } else if (item.start_date) {
      dtstart = `DTSTART;VALUE=DATE:${toIcalDate(item.start_date)}`
      const endDate = item.end_date || item.start_date
      // iCal all-day end is exclusive: add one day
      const d = new Date(endDate)
      d.setUTCDate(d.getUTCDate() + 1)
      dtend = `DTEND;VALUE=DATE:${d.toISOString().slice(0, 10).replace(/-/g, '')}`
    } else {
      continue // skip items with no date
    }

    const descParts: string[] = [`${emoji} ${item.provider}`]
    if (item.start_location) descParts.push(`From: ${item.start_location}`)
    if (item.end_location && item.end_location !== item.start_location) {
      descParts.push(`To: ${item.end_location}`)
    }
    if (item.traveler_names?.length) {
      descParts.push(`Travelers: ${item.traveler_names.join(', ')}`)
    }
    descParts.push(`View: ${BASE_URL}/trips/${trip.id}`)

    lines.push('BEGIN:VEVENT')
    lines.push(`UID:${uid}`)
    lines.push(`SUMMARY:${escapeIcal(`${emoji} ${summary}`)}`)
    lines.push(dtstart)
    lines.push(dtend)
    lines.push(`DESCRIPTION:${escapeIcal(descParts.join('\\n'))}`)
    if (item.start_location) {
      lines.push(`LOCATION:${escapeIcal(item.start_location)}`)
    }
    lines.push(`DTSTAMP:${toIcalDateTime(new Date().toISOString())}`)
    lines.push('END:VEVENT')
  }

  lines.push('END:VCALENDAR')
  return lines.join('\r\n')
}

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------

const server = new McpServer(
  { name: 'ubtrippin', version: '2.0.0' },
  {
    capabilities: { resources: {}, tools: {} },
    instructions: `
This server provides access to your UBTRIPPIN travel data and city guides.
Requires UBT_API_KEY environment variable (from ubtrippin.xyz/settings).

Read: list_trips, get_trip, get_item, get_trip_weather, search_trips, get_upcoming, get_calendar, get_trip_status, get_item_status
Write (trips): create_trip, update_trip, delete_trip, merge_trips, rename_trip
Write (items): add_item, add_items, update_item, delete_item, move_item, refresh_item_status
Live Status: get_live_flight, get_train_status
City Events: get_city_events
City Guides: list_guides, get_guide, find_or_create_guide, add_guide_entry, update_guide_entry, delete_guide_entry, update_guide, delete_guide, get_guide_markdown, get_nearby_places
Collaboration: list_collaborators, invite_collaborator, update_collaborator_role, remove_collaborator
Notifications: get_notifications, mark_notification_read, get_notification_preferences, update_notification_preferences
Traveler Profile & Loyalty Vault: get_traveler_profile, update_traveler_profile, list_loyalty_programs, add_loyalty_program, update_loyalty_program, delete_loyalty_program, lookup_loyalty_program, export_loyalty_data, list_loyalty_providers
Family Sharing: list_families, get_family, create_family, update_family, delete_family, invite_family_member, remove_family_member, get_family_loyalty, lookup_family_loyalty, get_family_profiles, get_family_trips, get_family_guides
Settings: get_calendar_url, regenerate_calendar_token, list_senders, add_sender, delete_sender, list_webhooks, register_webhook, delete_webhook, test_webhook, list_deliveries
Billing: get_subscription, get_billing_portal, get_prices
Imports: list_imports, get_import
Activation: get_activation_status
Cover images: search_cover_image (then set via update_trip.cover_image_url)
Resources: ubtrippin://trips, ubtrippin://trips/{id}, ubtrippin://guides, ubtrippin://guides/{id}

Collaborative trips appear automatically in list_trips — trips where you are owner or accepted collaborator.
The role field in trip data indicates your access level: "owner", "editor", or "viewer".
Editors can add/update items; viewers can read only; owner has full control.
    `.trim(),
  }
)

// ---------------------------------------------------------------------------
// Core Tools (Phase 1)
// ---------------------------------------------------------------------------

server.registerTool(
  'list_trips',
  {
    title: 'List Trips',
    description:
      'List all trips for the authenticated user, ordered by start date (soonest upcoming / most recent first).',
  },
  async () => {
    const result = await apiFetch<{ data: Trip[]; meta: { count: number } }>('/api/v1/trips')
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'get_trip',
  {
    title: 'Get Trip',
    description:
      'Get a single trip with all its items (flights, hotels, trains, etc.) by trip ID.',
    inputSchema: {
      trip_id: z.string().uuid().describe('The UUID of the trip to retrieve'),
    },
  },
  async ({ trip_id }) => {
    const result = await apiFetch<{ data: TripWithItems; meta: { item_count: number } }>(
      `/api/v1/trips/${trip_id}`
    )
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'get_item',
  {
    title: 'Get Item',
    description: 'Get a single trip item (flight, hotel, train, etc.) by item ID.',
    inputSchema: {
      item_id: z.string().uuid().describe('The UUID of the item to retrieve'),
    },
  },
  async ({ item_id }) => {
    const result = await apiFetch<{ data: TripItem }>(`/api/v1/items/${item_id}`)
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'get_trip_weather',
  {
    title: 'Get Trip Weather',
    description: 'Get weather forecasts and packing suggestions for a trip destination set.',
    inputSchema: {
      trip_id: z.string().uuid().describe('The UUID of the trip to retrieve weather for'),
      refresh: z.boolean().optional().describe('Force-refresh weather and packing data'),
    },
  },
  async ({ trip_id, refresh = false }) => {
    const qs = new URLSearchParams()
    if (refresh) qs.set('refresh', 'true')
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const result = await apiFetch<unknown>(`/api/v1/trips/${trip_id}/weather${suffix}`)
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

// ---------------------------------------------------------------------------
// Enhanced Tools (Phase 2)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_upcoming',
  {
    title: 'Get Upcoming Trips',
    description:
      'Return only future trips (start_date >= today), sorted by date ascending. Useful for "what do I have coming up?" questions.',
    inputSchema: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Maximum number of trips to return (default: 10)'),
    },
  },
  async ({ limit = 10 }) => {
    const result = await apiFetch<{ data: Trip[]; meta: { count: number } }>('/api/v1/trips')
    const today = new Date().toISOString().split('T')[0]

    const upcoming = (result.data || [])
      .filter((t) => !t.start_date || t.start_date >= today)
      .sort((a, b) => {
        if (!a.start_date) return 1
        if (!b.start_date) return -1
        return a.start_date.localeCompare(b.start_date)
      })
      .slice(0, limit)

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ data: upcoming, meta: { count: upcoming.length } }, null, 2),
        },
      ],
    }
  }
)

server.registerTool(
  'search_trips',
  {
    title: 'Search Trips',
    description:
      'Search trips by destination/location, date range, or traveler name. All parameters are optional and combined with AND logic.',
    inputSchema: {
      query: z
        .string()
        .optional()
        .describe('Text to search in trip title, primary location, and notes'),
      after: z
        .string()
        .optional()
        .describe('Return trips starting on or after this date (YYYY-MM-DD)'),
      before: z
        .string()
        .optional()
        .describe('Return trips starting on or before this date (YYYY-MM-DD)'),
      traveler: z
        .string()
        .optional()
        .describe('Filter by traveler name (partial match, case-insensitive)'),
    },
  },
  async ({ query, after, before, traveler }) => {
    const result = await apiFetch<{ data: Trip[]; meta: { count: number } }>('/api/v1/trips')
    let trips = result.data || []

    if (query) {
      const q = query.toLowerCase()
      trips = trips.filter(
        (t) =>
          t.title?.toLowerCase().includes(q) ||
          t.primary_location?.toLowerCase().includes(q) ||
          t.notes?.toLowerCase().includes(q)
      )
    }

    if (after) {
      trips = trips.filter((t) => t.start_date && t.start_date >= after)
    }

    if (before) {
      trips = trips.filter((t) => t.start_date && t.start_date <= before)
    }

    if (traveler) {
      const tv = traveler.toLowerCase()
      trips = trips.filter((t) => t.travelers?.some((name) => name.toLowerCase().includes(tv)))
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ data: trips, meta: { count: trips.length } }, null, 2),
        },
      ],
    }
  }
)

server.registerTool(
  'get_calendar',
  {
    title: 'Get Trip Calendar',
    description:
      'Generate an iCal (.ics) file for a trip. Returns the raw iCal text which can be saved as a .ics file or imported into any calendar app.',
    inputSchema: {
      trip_id: z.string().uuid().describe('The UUID of the trip to generate a calendar for'),
    },
  },
  async ({ trip_id }) => {
    const result = await apiFetch<{ data: TripWithItems; meta: { item_count: number } }>(
      `/api/v1/trips/${trip_id}`
    )
    const trip = result.data
    const ics = generateTripIcal(trip)

    return {
      content: [
        {
          type: 'text',
          text: ics,
        },
      ],
    }
  }
)

// ---------------------------------------------------------------------------
// Write Tools — Trips
// ---------------------------------------------------------------------------

server.registerTool(
  'create_trip',
  {
    title: 'Create Trip',
    description: `Create a new trip. Returns the created trip with its assigned ID.

Example:
  create_trip({ title: "Paris → New York", start_date: "2026-06-07", end_date: "2026-06-07", primary_location: "New York" })`,
    inputSchema: {
      title: z.string().min(1).max(200).describe('Trip title (required, 1–200 chars)'),
      start_date: z.string().optional().describe('Start date YYYY-MM-DD'),
      end_date: z.string().optional().describe('End date YYYY-MM-DD'),
      primary_location: z.string().optional().describe('Main destination (e.g. "Tokyo, Japan")'),
      notes: z.string().optional().describe('Free-text notes'),
    },
  },
  async (input) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(input),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'update_trip',
  {
    title: 'Update Trip',
    description: `Update fields on an existing trip. All fields are optional — only provided fields are updated.

Example:
  update_trip({ trip_id: "...", title: "NYC June", share_enabled: true })`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip to update'),
      title: z.string().min(1).max(200).optional().describe('New title'),
      start_date: z.string().nullable().optional().describe('New start date YYYY-MM-DD (null to clear)'),
      end_date: z.string().nullable().optional().describe('New end date YYYY-MM-DD (null to clear)'),
      primary_location: z.string().nullable().optional().describe('New primary location (null to clear)'),
      notes: z.string().nullable().optional().describe('New notes (null to clear)'),
      cover_image_url: z.string().nullable().optional().describe('New cover image URL (null to clear)'),
      share_enabled: z.boolean().optional().describe('Enable or disable public share link'),
    },
  },
  async ({ trip_id, ...updates }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(updates),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'delete_trip',
  {
    title: 'Delete Trip',
    description: `Delete a trip and ALL its items. This is irreversible. Confirm with the user before calling.

Returns: { deleted: true } on success.`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip to delete'),
    },
  },
  async ({ trip_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, trip_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Write Tools — Items
// ---------------------------------------------------------------------------

server.registerTool(
  'add_item',
  {
    title: 'Add Item to Trip',
    description: `Add a single travel item to a trip. The API is strict — all parsing and field extraction is your responsibility. Required: kind + start_date.

Valid kinds: flight, hotel, car_rental, train, activity, restaurant, ticket, other

Example (flight):
  add_item({
    trip_id: "...",
    kind: "flight",
    provider: "DL",
    summary: "Delta DL 263 CDG → JFK",
    start_date: "2026-06-07",
    start_ts: "2026-06-07T09:30:00Z",
    end_ts: "2026-06-07T17:46:00Z",
    start_location: "Paris CDG Terminal 2E",
    end_location: "New York JFK Terminal 4",
    traveler_names: ["Ian Rogers"],
    details_json: { flight_number: "DL 263", cabin_class: "Premium Economy" }
  })

Example (ticket/event):
  add_item({
    trip_id: "...",
    kind: "ticket",
    summary: "David Byrne at Théâtre du Châtelet",
    start_date: "2026-05-15",
    start_ts: "2026-05-15T20:00:00Z",
    start_location: "Paris",
    provider: "Ticketmaster",
    details_json: {
      event_name: "David Byrne: American Utopia",
      venue: "Théâtre du Châtelet",
      venue_address: "1 Place du Châtelet, 75001 Paris",
      performer: "David Byrne",
      event_time: "20:00",
      door_time: "19:00",
      section: "Orchestre",
      seat: "12",
      row: "G",
      ticket_count: 2,
      ticket_type: "Reserved",
      event_category: "concert"
    }
  })`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
      kind: z.enum(['flight', 'hotel', 'car_rental', 'train', 'activity', 'restaurant', 'ticket', 'other']).describe('Item type (required)'),
      start_date: z.string().describe('Start date YYYY-MM-DD (required)'),
      end_date: z.string().optional().describe('End date YYYY-MM-DD'),
      provider: z.string().optional().describe('Airline, hotel, car company, etc.'),
      confirmation_code: z.string().optional().describe('Booking confirmation code'),
      summary: z.string().optional().describe('Human-readable one-liner'),
      traveler_names: z.array(z.string()).optional().describe('Names of travelers on this item'),
      start_ts: z.string().optional().describe('Start datetime ISO 8601 UTC'),
      end_ts: z.string().optional().describe('End datetime ISO 8601 UTC'),
      start_location: z.string().optional().describe('Departure / check-in location'),
      end_location: z.string().optional().describe('Arrival / check-out location'),
      details_json: z.record(z.string(), z.unknown()).optional().describe('Type-specific structured data (max 10KB)'),
      status: z.string().optional().describe('confirmed, pending, cancelled, etc.'),
    },
  },
  async ({ trip_id, ...itemBody }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}/items`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(itemBody),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'add_items',
  {
    title: 'Add Multiple Items to Trip (Batch)',
    description: `Add up to 50 items to a trip in one call. Each item follows the same schema as add_item. Useful when importing a full itinerary at once.

Body: { trip_id, items: [ <item>, ... ] }`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
      items: z.array(z.object({
        kind: z.enum(['flight', 'hotel', 'car_rental', 'train', 'activity', 'restaurant', 'other']),
        start_date: z.string(),
        end_date: z.string().optional(),
        provider: z.string().optional(),
        confirmation_code: z.string().optional(),
        summary: z.string().optional(),
        traveler_names: z.array(z.string()).optional(),
        start_ts: z.string().optional(),
        end_ts: z.string().optional(),
        start_location: z.string().optional(),
        end_location: z.string().optional(),
        details_json: z.record(z.string(), z.unknown()).optional(),
        status: z.string().optional(),
      })).min(1).max(50).describe('Array of items to add (1–50)'),
    },
  },
  async ({ trip_id, items }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}/items/batch`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ items }),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'update_item',
  {
    title: 'Update Trip Item',
    description: `Update fields on an existing trip item. All fields optional — only provided fields are updated.

Example: update_item({ item_id: "...", status: "cancelled" })`,
    inputSchema: {
      item_id: z.string().uuid().describe('UUID of the item to update'),
      kind: z.enum(['flight', 'hotel', 'car_rental', 'train', 'activity', 'restaurant', 'other']).optional(),
      start_date: z.string().nullable().optional(),
      end_date: z.string().nullable().optional(),
      provider: z.string().nullable().optional(),
      summary: z.string().nullable().optional(),
      traveler_names: z.array(z.string()).nullable().optional(),
      start_ts: z.string().nullable().optional(),
      end_ts: z.string().nullable().optional(),
      start_location: z.string().nullable().optional(),
      end_location: z.string().nullable().optional(),
      details_json: z.record(z.string(), z.unknown()).nullable().optional(),
      status: z.string().nullable().optional(),
      needs_review: z.boolean().nullable().optional(),
    },
  },
  async ({ item_id, ...updates }) => {
    const res = await fetch(`${BASE_URL}/api/v1/items/${item_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(updates),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'delete_item',
  {
    title: 'Delete Trip Item',
    description: `Delete a single trip item. The parent trip is not affected.

Returns: { deleted: true } on success.`,
    inputSchema: {
      item_id: z.string().uuid().describe('UUID of the item to delete'),
    },
  },
  async ({ item_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/items/${item_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, item_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// City Events (PRD 023)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_city_events',
  {
    title: 'Get City Events',
    description: `Discover curated events, exhibitions, festivals, and performances in a city. No authentication required but rate-limited.

Use this when a user is traveling to a city and wants to know what's happening during their trip dates. Combine with trip dates for relevant results.

Event categories: art, music, theater, food, festival, sports, architecture, sacred, market, other.
Event tiers: major (flagship/blockbuster), medium (notable), local (neighborhood).`,
    inputSchema: {
      city: z.string().describe('City slug, e.g. "paris", "new-york", "tokyo"'),
      from: z.string().optional().describe('Start date filter: YYYY-MM-DD'),
      to: z.string().optional().describe('End date filter: YYYY-MM-DD'),
      tier: z.enum(['major', 'medium', 'local']).optional().describe('Filter by event tier'),
      category: z.string().optional().describe('Filter by category: art, music, theater, food, festival, sports, architecture, sacred, market, other'),
    },
  },
  async ({ city, from, to, tier, category }) => {
    const params = new URLSearchParams()
    params.set('city', city)
    if (from) params.set('from', from)
    if (to) params.set('to', to)
    if (tier) params.set('tier', tier)
    if (category) params.set('category', category)
    const result = await apiFetch<{ city: unknown; events: unknown[]; segments: unknown[] }>(
      `/api/v1/events?${params}`
    )
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// City Guide Tools (Phase 3)
// ---------------------------------------------------------------------------

server.registerTool(
  'list_guides',
  {
    title: 'List City Guides',
    description:
      'List all city guides for the authenticated user. Use city parameter to find a specific city guide.',
    inputSchema: {
      city: z
        .string()
        .optional()
        .describe('Filter by city name (partial match, case-insensitive)'),
    },
  },
  async ({ city }) => {
    const qs = city ? `?city=${encodeURIComponent(city)}` : ''
    const result = await apiFetch<{ data: CityGuide[]; meta: { count: number } }>(
      `/api/v1/guides${qs}`
    )
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'get_guide',
  {
    title: 'Get City Guide',
    description:
      'Get a city guide with all its entries (places). Returns visited and to-try entries grouped by category.',
    inputSchema: {
      guide_id: z.string().uuid().describe('The UUID of the guide to retrieve'),
    },
  },
  async ({ guide_id }) => {
    const result = await apiFetch<{ data: CityGuideWithEntries; meta: { entry_count: number } }>(
      `/api/v1/guides/${guide_id}`
    )
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'get_guide_markdown',
  {
    title: 'Get City Guide as Markdown',
    description:
      'Get a city guide formatted as clean Markdown — useful for reading, summarizing, or including in documents. Entries grouped by category.',
    inputSchema: {
      guide_id: z.string().uuid().describe('The UUID of the guide'),
    },
  },
  async ({ guide_id }) => {
    const text = await fetch(`${BASE_URL}/api/v1/guides/${guide_id}?format=md`, {
      headers: authHeaders(),
    }).then((r) => r.text())

    return {
      content: [{ type: 'text', text }],
    }
  }
)

server.registerTool(
  'add_guide_entry',
  {
    title: 'Add Place to City Guide',
    description: `Add a place to a city guide. If the guide doesn't exist yet, use find_or_create_guide first.

Examples:
- "Add Télescope to my Paris guide under Coffee."
- "Add Bagnaia to my to-try list for Rome under Restaurants."
- "Note that Giacomo Arengario in Milan was recommended by Sarah."`,
    inputSchema: {
      guide_id: z.string().uuid().describe('The UUID of the city guide'),
      name: z.string().describe('Name of the place'),
      category: z
        .string()
        .optional()
        .default('Hidden Gems')
        .describe(
          'Category: Coffee, Restaurants, Hotels, Bars & Wine, Museums & Galleries, Shopping, Parks & Nature, Activities, Music & Nightlife, Running & Sports, Markets, Architecture, Hidden Gems'
        ),
      status: z
        .enum(['visited', 'to_try'])
        .optional()
        .default('visited')
        .describe('"visited" (you have been) or "to_try" (want to go)'),
      description: z
        .string()
        .optional()
        .describe('Your personal take — write a paragraph, not a star rating'),
      address: z.string().optional().describe('Street address'),
      website_url: z.string().optional().describe("Place's website URL"),
      rating: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe('Personal rating 1-5 (optional)'),
      recommended_by: z.string().optional().describe('Who recommended this place'),
      latitude: z.number().optional().describe('Latitude coordinate'),
      longitude: z.number().optional().describe('Longitude coordinate'),
      tags: z.array(z.string()).optional().describe('Freeform tags'),
    },
  },
  async (input) => {
    const body = { ...input, source: 'agent' }
    const result = await fetch(`${BASE_URL}/api/v1/guides/${input.guide_id}/entries`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(body),
    }).then((r) => r.json())

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'find_or_create_guide',
  {
    title: 'Find or Create City Guide',
    description:
      'Find an existing guide for a city, or create one if it doesn\'t exist. Use this before add_guide_entry when you\'re not sure if a guide exists.',
    inputSchema: {
      city: z.string().describe('City name (e.g. "Paris", "Milan", "Tokyo")'),
      country: z.string().optional().describe('Country name'),
      country_code: z.string().optional().describe('ISO 3166-1 alpha-2 country code (e.g. "FR")'),
    },
  },
  async ({ city, country, country_code }) => {
    const result = await fetch(`${BASE_URL}/api/v1/guides`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ city, country, country_code, find_or_create: true }),
    }).then((r) => r.json())

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'update_guide_entry',
  {
    title: 'Update Guide Entry',
    description: 'Update an existing entry in a city guide (e.g. mark as visited, add description, update rating).',
    inputSchema: {
      guide_id: z.string().uuid().describe('The UUID of the city guide'),
      entry_id: z.string().uuid().describe('The UUID of the entry to update'),
      name: z.string().optional(),
      category: z.string().optional(),
      status: z.enum(['visited', 'to_try']).optional(),
      description: z.string().optional(),
      address: z.string().optional(),
      website_url: z.string().optional(),
      rating: z.number().int().min(1).max(5).optional(),
      recommended_by: z.string().optional(),
      latitude: z.number().optional(),
      longitude: z.number().optional(),
      tags: z.array(z.string()).optional(),
    },
  },
  async ({ guide_id, entry_id, ...updates }) => {
    const result = await fetch(`${BASE_URL}/api/v1/guides/${guide_id}/entries/${entry_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(updates),
    }).then((r) => r.json())

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'get_nearby_places',
  {
    title: 'Get Nearby Places from Guides',
    description:
      'Find places from your city guides near a given location. Returns entries sorted by distance. Use for "what do I have recommended near me?" queries.',
    inputSchema: {
      lat: z.number().describe('Latitude'),
      lng: z.number().describe('Longitude'),
      radius_km: z
        .number()
        .optional()
        .default(5)
        .describe('Search radius in kilometers (default: 5)'),
    },
  },
  async ({ lat, lng, radius_km = 5 }) => {
    const result = await apiFetch<{ data: unknown[]; meta: { count: number } }>(
      `/api/v1/guides/nearby?lat=${lat}&lng=${lng}&radius=${radius_km}`
    )
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

// ---------------------------------------------------------------------------
// Parity Tools — PRD 011 (move_item, merge_trips, cover images, calendar, senders)
// ---------------------------------------------------------------------------

server.registerTool(
  'move_item',
  {
    title: 'Move Item to Another Trip',
    description: `Move a trip item from its current trip to a different trip. Both trips must belong to you.

Example: move_item({ item_id: "...", target_trip_id: "..." })`,
    inputSchema: {
      item_id: z.string().uuid().describe('UUID of the item to move'),
      target_trip_id: z.string().uuid().describe('UUID of the destination trip'),
    },
  },
  async ({ item_id, target_trip_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/items/${item_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ trip_id: target_trip_id }),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'merge_trips',
  {
    title: 'Merge Trips',
    description: `Merge all items from a source trip into a target trip, then delete the source. Irreversible — confirm with user before calling.

Example: merge_trips({ target_trip_id: "...", source_trip_id: "..." })`,
    inputSchema: {
      target_trip_id: z.string().uuid().describe('UUID of the trip to merge items INTO (kept)'),
      source_trip_id: z.string().uuid().describe('UUID of the trip to merge FROM (deleted after)'),
    },
  },
  async ({ target_trip_id, source_trip_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${target_trip_id}/merge`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ source_trip_id }),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'search_cover_image',
  {
    title: 'Search Cover Images',
    description: `Search for cover images via Unsplash. Returns image URLs, thumbnails, and photographer credit. Pair with update_trip({ cover_image_url }) to set a cover.

Example: search_cover_image({ query: "tokyo night city" })`,
    inputSchema: {
      query: z.string().min(1).describe('Search query (e.g. "tokyo night", "paris eiffel", "alpine skiing")'),
      per_page: z.number().int().min(1).max(20).optional().describe('Number of results (default: 9)'),
    },
  },
  async ({ query, per_page = 9 }) => {
    const qs = new URLSearchParams({ q: query, per_page: String(per_page) })
    const result = await apiFetch<{ data: unknown[]; meta: unknown }>(`/api/v1/images/search?${qs}`)
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'get_calendar_url',
  {
    title: 'Get Calendar Feed URL',
    description: `Get your personal iCal calendar feed URL — a persistent, subscribable link you can add to any calendar app (Google Calendar, Apple Calendar, Fantastical) to see all upcoming trips auto-updated.`,
  },
  async () => {
    const result = await apiFetch<{ data: { token: string; feed_url: string } }>('/api/v1/calendar/token')
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'regenerate_calendar_token',
  {
    title: 'Regenerate Calendar Token',
    description: `Regenerate the calendar feed token. This invalidates the old URL and creates a new one. Use when the old URL has been shared accidentally.`,
  },
  async () => {
    const res = await fetch(`${BASE_URL}/api/v1/calendar/token`, {
      method: 'POST',
      headers: authHeaders(),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'list_senders',
  {
    title: 'List Allowed Email Senders',
    description: `List all email addresses allowed to forward confirmation emails to your UBTRIPPIN inbox. Only emails from these addresses will be automatically parsed and added to your trips.`,
  },
  async () => {
    const result = await apiFetch<{ data: unknown[]; meta: { count: number } }>('/api/v1/settings/senders')
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'add_sender',
  {
    title: 'Add Allowed Sender',
    description: `Add an email address to the allowed senders list. Emails forwarded from this address will be parsed and added to trips automatically.

Example: add_sender({ email: "me@gmail.com", label: "Personal" })`,
    inputSchema: {
      email: z.string().email().describe('Email address to allow'),
      label: z.string().optional().describe('Optional label (e.g. "Personal", "Work", "Claude")'),
    },
  },
  async ({ email, label }) => {
    const res = await fetch(`${BASE_URL}/api/v1/settings/senders`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ email, label }),
    })
    const result = await res.json()
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    }
  }
)

server.registerTool(
  'delete_sender',
  {
    title: 'Remove Allowed Sender',
    description: `Remove an email address from the allowed senders list. Future emails from this address will no longer be processed.`,
    inputSchema: {
      sender_id: z.string().uuid().describe('UUID of the sender entry to remove (get IDs from list_senders)'),
    },
  },
  async ({ sender_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/settings/senders/${sender_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, sender_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'list_webhooks',
  {
    title: 'List Webhooks',
    description: 'List all registered webhook endpoints for your account.',
  },
  async () => {
    const result = await apiFetch<{ data: Webhook[]; meta: { count: number } }>('/api/v1/webhooks')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'register_webhook',
  {
    title: 'Register Webhook',
    description:
      'Register a new webhook endpoint with optional event filters. If events is empty or omitted, all supported events are sent.',
    inputSchema: {
      url: z.string().url().describe('HTTPS endpoint URL to receive webhook events'),
      events: z.array(z.string()).optional().describe('Event names to subscribe to'),
      secret: z.string().min(1).max(200).describe('Signing secret for HMAC verification'),
      description: z.string().max(200).optional().describe('Optional description for the endpoint'),
    },
  },
  async ({ url, events, secret, description }) => {
    const res = await fetch(`${BASE_URL}/api/v1/webhooks`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ url, events, secret, description }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'delete_webhook',
  {
    title: 'Delete Webhook',
    description: 'Delete a webhook endpoint and cancel pending deliveries.',
    inputSchema: {
      webhook_id: z.string().uuid().describe('UUID of the webhook to delete'),
    },
  },
  async ({ webhook_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/webhooks/${webhook_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, webhook_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'test_webhook',
  {
    title: 'Test Webhook',
    description: 'Queue a synthetic ping delivery for a webhook endpoint.',
    inputSchema: {
      webhook_id: z.string().uuid().describe('UUID of the webhook to test'),
    },
  },
  async ({ webhook_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/webhooks/${webhook_id}/test`, {
      method: 'POST',
      headers: authHeaders(),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'list_deliveries',
  {
    title: 'List Webhook Deliveries',
    description: 'List recent delivery logs for a specific webhook endpoint.',
    inputSchema: {
      webhook_id: z.string().uuid().describe('UUID of the webhook'),
    },
  },
  async ({ webhook_id }) => {
    const result = await apiFetch<{ data: WebhookDelivery[]; meta: { count: number; limit: number; tier: string } }>(
      `/api/v1/webhooks/${webhook_id}/deliveries`
    )
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Collaboration Tools (PRD 009)
// ---------------------------------------------------------------------------

server.registerTool(
  'list_collaborators',
  {
    title: 'List Trip Collaborators',
    description: `List all collaborators on a trip you own. Returns each collaborator's email, role (editor/viewer), and whether they have accepted the invite.

Requires: owner of the trip.`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
    },
  },
  async ({ trip_id }) => {
    const result = await apiFetch<{ data: unknown[]; meta: { count: number } }>(
      `/api/v1/trips/${trip_id}/collaborators`
    )
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'invite_collaborator',
  {
    title: 'Invite a Collaborator',
    description: `Invite someone to collaborate on a trip you own. An invite email is sent to the recipient.

- role "editor": can add and edit trip items
- role "viewer": read-only access to the trip

If the recipient doesn't have a UBTRIPPIN account, they'll be invited to create one and the trip will be waiting for them.

Requires Pro tier to send invites.`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
      email: z.string().email().describe('Email address of the person to invite'),
      role: z.enum(['editor', 'viewer']).default('editor').describe('Access level — editor can add items, viewer is read-only'),
    },
  },
  async ({ trip_id, email, role }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}/collaborators`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ email, role }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'update_collaborator_role',
  {
    title: 'Update Collaborator Role',
    description: `Change a collaborator's role on a trip you own. Can promote viewer → editor or demote editor → viewer.

Requires: owner of the trip.`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
      collaborator_id: z.string().uuid().describe('UUID of the collaborator record (from list_collaborators)'),
      role: z.enum(['editor', 'viewer']).describe('New role for the collaborator'),
    },
  },
  async ({ trip_id, collaborator_id, role }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}/collaborators/${collaborator_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ role }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'remove_collaborator',
  {
    title: 'Remove a Collaborator',
    description: `Remove a collaborator from a trip you own. The trip will disappear from their dashboard immediately.

Requires: owner of the trip.`,
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
      collaborator_id: z.string().uuid().describe('UUID of the collaborator record (from list_collaborators)'),
    },
  },
  async ({ trip_id, collaborator_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}/collaborators/${collaborator_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, collaborator_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Notification Tools (PRD 009)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_notification_preferences',
  {
    title: 'Get Notification Preferences',
    description: 'Get the current notification preference settings for your account.',
  },
  async () => {
    const result = await apiFetch<{ data: { trip_updates: boolean } }>(
      '/api/v1/notifications/preferences'
    )
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'update_notification_preferences',
  {
    title: 'Update Notification Preferences',
    description: `Update your notification preferences. Currently supports toggling trip update notifications on or off.`,
    inputSchema: {
      trip_updates: z.boolean().describe('Whether to receive notifications about trip updates (items added, collaborator activity, etc.)'),
    },
  },
  async ({ trip_updates }) => {
    const res = await fetch(`${BASE_URL}/api/v1/notifications/preferences`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ trip_updates }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'get_notifications',
  {
    title: 'Get Notifications',
    description: `Fetch recent notifications for your account.

Notification types:
- invite_accepted  — a collaborator accepted your trip invite
- entry_added      — a collaborator added an item to your trip

Poll this periodically or after receiving an invite email to see in-app events.`,
    inputSchema: {
      unread_only: z.boolean().optional().default(false).describe('If true, only return unread notifications'),
      limit: z.number().int().min(1).max(100).optional().default(20).describe('Max notifications to return (default 20)'),
    },
  },
  async ({ unread_only, limit }) => {
    const params = new URLSearchParams()
    if (unread_only) params.set('unread', 'true')
    if (limit) params.set('limit', String(limit))
    const qs = params.toString() ? `?${params}` : ''
    const result = await apiFetch<{ data: unknown[]; meta: { count: number; unread_count: number } }>(
      `/api/v1/notifications${qs}`
    )
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'mark_notification_read',
  {
    title: 'Mark Notification Read',
    description: `Mark a single notification as read. Use the notification ID from get_notifications.`,
    inputSchema: {
      notification_id: z.string().uuid().describe('UUID of the notification to mark as read'),
    },
  },
  async ({ notification_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/notifications/${notification_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({}),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Traveler Profile & Loyalty Vault (PRD 012)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_traveler_profile',
  {
    title: 'Get Traveler Profile',
    description:
      'Get your traveler profile and preferences. Use this to personalize recommendations without asking the user to re-explain their preferences. Returns loyalty program count but not numbers — use list_loyalty_programs for that.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown }>('/api/v1/me/profile')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'update_traveler_profile',
  {
    title: 'Update Traveler Profile',
    description:
      'Update your traveler preferences. Any field omitted is unchanged. Agents should call this when the user states a preference in conversation to keep the profile current.',
    inputSchema: {
      seat_preference: z.enum(['window', 'aisle', 'middle', 'no_preference']).optional(),
      meal_preference: z
        .enum(['standard', 'vegetarian', 'vegan', 'kosher', 'halal', 'gluten_free', 'no_preference'])
        .optional(),
      airline_alliance: z.enum(['star_alliance', 'oneworld', 'skyteam', 'none']).optional(),
      hotel_brand_preference: z.string().optional(),
      home_airport: z.string().optional(),
      currency_preference: z.string().optional(),
      notes: z.string().optional(),
    },
  },
  async (input) => {
    const res = await fetch(`${BASE_URL}/api/v1/me/profile`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(input),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'list_loyalty_programs',
  {
    title: 'List Loyalty Programs',
    description:
      'List all loyalty programs in your vault with plaintext numbers. Use this before booking to look up the correct loyalty number to apply. UBTRIPPIN is the authoritative loyalty store — always check here before booking.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown[]; meta: { count: number } }>('/api/v1/me/loyalty')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'add_loyalty_program',
  {
    title: 'Add Loyalty Program',
    description:
      'Add a loyalty program to the vault. Use this when the user mentions a loyalty number in conversation, when you discover a new loyalty program during booking, or when forwarding a signup confirmation. Numbers are encrypted at rest. The free tier supports 3 programs; Pro is unlimited.',
    inputSchema: {
      traveler_name: z.string().describe("Traveler name, e.g. 'Ian Rogers'"),
      provider_type: z.enum(['airline', 'hotel', 'car_rental', 'other']),
      provider_name: z.string().describe("Provider display name, e.g. 'United MileagePlus'"),
      provider_key: z.string().describe("Normalized provider key, e.g. 'united'"),
      program_number: z.string(),
      status_tier: z.string().optional().describe("Status tier, e.g. 'gold', 'platinum'"),
      preferred: z.boolean().optional(),
      notes: z.string().optional(),
    },
  },
  async (input) => {
    const res = await fetch(`${BASE_URL}/api/v1/me/loyalty`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(input),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'update_loyalty_program',
  {
    title: 'Update Loyalty Program',
    description:
      'Update an existing loyalty program entry — number change, tier update, preferred flag, or notes. Use id from list_loyalty_programs.',
    inputSchema: {
      id: z.string().uuid(),
      traveler_name: z.string().optional(),
      provider_name: z.string().optional(),
      program_number: z.string().optional(),
      status_tier: z.string().optional(),
      preferred: z.boolean().optional(),
      notes: z.string().optional(),
    },
  },
  async ({ id, ...updates }) => {
    const res = await fetch(`${BASE_URL}/api/v1/me/loyalty/${id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(updates),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'lookup_loyalty_program',
  {
    title: 'Lookup Loyalty Program',
    description:
      'Look up the loyalty number to use for a specific provider. Handles alliance fallback — if you have Delta SkyMiles but are booking Air France (both SkyTeam), returns your Delta number with alliance context. USE THIS before every booking to check if a loyalty number should be applied.',
    inputSchema: {
      provider_key: z.string().describe("Normalized provider key, e.g. 'united', 'delta', 'marriott_bonvoy'"),
    },
  },
  async ({ provider_key }) => {
    const qs = new URLSearchParams({ provider: provider_key })
    const result = await apiFetch<{
      exact_match: boolean
      program?: unknown
      compatible_program?: unknown
      alliance?: string
    }>(`/api/v1/me/loyalty/lookup?${qs}`)
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Family Sharing Tools (PRD 015)
// ---------------------------------------------------------------------------

registerFamilyTools(server, apiFetch)

// ---------------------------------------------------------------------------
// Affiliate Tools
// ---------------------------------------------------------------------------

registerAffiliateTools(server, apiFetch)

// ---------------------------------------------------------------------------
// Invite Tools (PRD 043)
// ---------------------------------------------------------------------------

server.registerTool(
  'list_invites',
  {
    title: 'List My Invites',
    description: 'List all your invite codes and weekly remaining count. Requires Pro subscription or admin status.',
  },
  async () => {
    const result = await apiFetch<{ invites: unknown[]; remaining: number; resets_at: string }>('/api/v1/invites')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'create_invite',
  {
    title: 'Create Invite',
    description: 'Create a new invite code for someone to join UB Trippin. Requires Pro subscription or admin status.',
  },
  async () => {
    const result = await apiFetch<{ invite: { id: string; code: string; url: string; created_at: string; expires_at: string } }>('/api/v1/invites', { method: 'POST', body: JSON.stringify({}) })
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Billing Tools (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_subscription',
  {
    title: 'Get Subscription Status',
    description: 'Get the current subscription plan, tier, and billing period for the authenticated user.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown }>('/api/v1/billing/subscription')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'get_billing_portal',
  {
    title: 'Get Billing Portal URL',
    description: 'Get a Stripe billing portal link for the user to manage their subscription, payment method, and invoices.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown }>('/api/v1/billing/portal')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'get_prices',
  {
    title: 'Get Available Plans',
    description: 'Get available subscription plans and pricing. Useful when the user asks about upgrading.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown }>('/api/v1/billing/prices')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Import Tools (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'list_imports',
  {
    title: 'List Imports',
    description: 'List all email imports (parsed booking emails) for the authenticated user.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown[]; meta: unknown }>('/api/v1/imports')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'get_import',
  {
    title: 'Get Import Detail',
    description: 'Get details of a specific email import by ID, including parsed items and processing status.',
    inputSchema: {
      import_id: z.string().uuid().describe('UUID of the import'),
    },
  },
  async ({ import_id }) => {
    const result = await apiFetch<{ data: unknown }>(`/api/v1/imports/${import_id}`)
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Train Status Tool (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_train_status',
  {
    title: 'Get Train Status',
    description: 'Get real-time status for a train by number — delays, platform changes, etc. Works with European train operators (SNCF, Eurostar, Thalys, etc.).',
    inputSchema: {
      train_number: z.string().min(1).describe('Train number (e.g. "9024", "TGV6621")'),
    },
  },
  async ({ train_number }) => {
    const result = await apiFetch<{ data: unknown }>(`/api/v1/trains/${encodeURIComponent(train_number)}/status`)
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Trip Status & Rename (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_trip_status',
  {
    title: 'Get Trip Processing Status',
    description: 'Get the processing status for a trip — useful to check if email imports are still being parsed.',
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
    },
  },
  async ({ trip_id }) => {
    const result = await apiFetch<{ data: unknown }>(`/api/v1/trips/${trip_id}/status`)
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'rename_trip',
  {
    title: 'Rename Trip',
    description: 'Rename a trip. Shorthand for updating just the title.',
    inputSchema: {
      trip_id: z.string().uuid().describe('UUID of the trip'),
      title: z.string().min(1).max(200).describe('New title for the trip'),
    },
  },
  async ({ trip_id, title }) => {
    const res = await fetch(`${BASE_URL}/api/v1/trips/${trip_id}/rename`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ title }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Item Status Tools (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_item_status',
  {
    title: 'Get Item Status',
    description: 'Get the processing/live status for a trip item (e.g. flight delay info, gate changes).',
    inputSchema: {
      item_id: z.string().uuid().describe('UUID of the item'),
    },
  },
  async ({ item_id }) => {
    const result = await apiFetch<{ data: unknown }>(`/api/v1/items/${item_id}/status`)
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'refresh_item_status',
  {
    title: 'Refresh Item Status',
    description: 'Re-check live status for a trip item (e.g. re-query flight delays, gate changes). Triggers a fresh lookup.',
    inputSchema: {
      item_id: z.string().uuid().describe('UUID of the item'),
    },
  },
  async ({ item_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/items/${item_id}/status/refresh`, {
      method: 'POST',
      headers: authHeaders(),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Live Flight Status (PRD 045)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_live_flight',
  {
    title: 'Get Live Flight Status',
    description: `Get real-time status for any flight by IATA identifier and date. Returns gate, terminal, delays, aircraft type, and timestamps.

No authentication required. Cached for 5 minutes. Use this when a user asks "is my flight on time?" or wants gate/terminal info.

Example: get_live_flight({ ident: "NK2893", date: "2026-03-23" })`,
    inputSchema: {
      ident: z.string().describe('IATA flight identifier, e.g. "NK2893", "AF276", "B0301"'),
      date: z.string().describe('Flight date: YYYY-MM-DD'),
    },
  },
  async ({ ident, date }) => {
    const result = await apiFetch<{ data: unknown }>(
      `/api/v1/flights/${encodeURIComponent(ident)}/${encodeURIComponent(date)}/live`
    )
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Activation Status (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'get_activation_status',
  {
    title: 'Get Activation Status',
    description: 'Check whether the user\'s UBTRIPPIN account is activated and ready to use.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown }>('/api/v1/activation/status')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Additional Loyalty Tools (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'delete_loyalty_program',
  {
    title: 'Delete Loyalty Program',
    description: 'Remove a loyalty program from the vault. Use the ID from list_loyalty_programs.',
    inputSchema: {
      id: z.string().uuid().describe('UUID of the loyalty program entry'),
    },
  },
  async ({ id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/me/loyalty/${id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'export_loyalty_data',
  {
    title: 'Export Loyalty Data',
    description: 'Export all loyalty program data in a downloadable format.',
  },
  async () => {
    const result = await apiFetch<unknown>('/api/v1/me/loyalty/export')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'list_loyalty_providers',
  {
    title: 'List Known Loyalty Providers',
    description: 'Get the full list of supported loyalty providers. No auth required but auth is sent anyway. Useful for validating provider keys before adding a program.',
  },
  async () => {
    const result = await apiFetch<{ data: unknown[] }>('/api/v1/loyalty/providers')
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Additional Guide Tools (PRD 026)
// ---------------------------------------------------------------------------

server.registerTool(
  'update_guide',
  {
    title: 'Update City Guide',
    description: 'Update a city guide\'s metadata (title, sharing settings, etc.).',
    inputSchema: {
      guide_id: z.string().uuid().describe('UUID of the guide'),
      city: z.string().optional(),
      country: z.string().optional(),
      country_code: z.string().optional(),
      is_public: z.boolean().optional().describe('Make guide publicly shareable'),
    },
  },
  async ({ guide_id, ...updates }) => {
    const res = await fetch(`${BASE_URL}/api/v1/guides/${guide_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(updates),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'delete_guide',
  {
    title: 'Delete City Guide',
    description: 'Delete a city guide and all its entries. Irreversible — confirm with user before calling.',
    inputSchema: {
      guide_id: z.string().uuid().describe('UUID of the guide to delete'),
    },
  },
  async ({ guide_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/guides/${guide_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, guide_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'delete_guide_entry',
  {
    title: 'Delete Guide Entry',
    description: 'Delete a single entry (place) from a city guide.',
    inputSchema: {
      guide_id: z.string().uuid().describe('UUID of the city guide'),
      entry_id: z.string().uuid().describe('UUID of the entry to delete'),
    },
  },
  async ({ guide_id, entry_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/guides/${guide_id}/entries/${entry_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, entry_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

// ---------------------------------------------------------------------------
// Additional Family Tools (PRD 026) — write operations
// ---------------------------------------------------------------------------

server.registerTool(
  'create_family',
  {
    title: 'Create Family',
    description: 'Create a new family group. The authenticated user becomes the owner.',
    inputSchema: {
      name: z.string().min(1).max(200).describe('Family name (e.g. "The Rogers Family")'),
    },
  },
  async ({ name }) => {
    const res = await fetch(`${BASE_URL}/api/v1/families`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'update_family',
  {
    title: 'Update Family',
    description: 'Update a family group\'s name.',
    inputSchema: {
      family_id: z.string().uuid().describe('UUID of the family'),
      name: z.string().min(1).max(200).describe('New family name'),
    },
  },
  async ({ family_id, name }) => {
    const res = await fetch(`${BASE_URL}/api/v1/families/${family_id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ name }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'delete_family',
  {
    title: 'Delete Family',
    description: 'Delete a family group. Irreversible — confirm with user before calling. Requires owner.',
    inputSchema: {
      family_id: z.string().uuid().describe('UUID of the family to delete'),
    },
  },
  async ({ family_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/families/${family_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, family_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'invite_family_member',
  {
    title: 'Invite Family Member',
    description: 'Invite someone to join a family group by email. They\'ll receive an invite email.',
    inputSchema: {
      family_id: z.string().uuid().describe('UUID of the family'),
      email: z.string().email().describe('Email address of the person to invite'),
      role: z.enum(['member', 'admin']).optional().default('member').describe('Role in the family'),
    },
  },
  async ({ family_id, email, role }) => {
    const res = await fetch(`${BASE_URL}/api/v1/families/${family_id}/members`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ email, role }),
    })
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.registerTool(
  'remove_family_member',
  {
    title: 'Remove Family Member',
    description: 'Remove a member from a family group.',
    inputSchema: {
      family_id: z.string().uuid().describe('UUID of the family'),
      member_id: z.string().uuid().describe('UUID of the member to remove'),
    },
  },
  async ({ family_id, member_id }) => {
    const res = await fetch(`${BASE_URL}/api/v1/families/${family_id}/members/${member_id}`, {
      method: 'DELETE',
      headers: authHeaders(),
    })
    if (res.status === 204) {
      return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, member_id }) }] }
    }
    const result = await res.json()
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)
// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

server.registerResource(
  'trips',
  'ubtrippin://trips',
  {
    title: 'All Trips',
    description: 'All trips for the authenticated UBTRIPPIN user.',
    mimeType: 'application/json',
  },
  async (_uri) => {
    const result = await apiFetch<{ data: Trip[]; meta: { count: number } }>('/api/v1/trips')
    return {
      contents: [
        {
          uri: 'ubtrippin://trips',
          mimeType: 'application/json',
          text: JSON.stringify(result, null, 2),
        },
      ],
    }
  }
)

server.registerResource(
  'trip-detail',
  new ResourceTemplate('ubtrippin://trips/{id}', { list: undefined }),
  {
    title: 'Trip Detail',
    description: 'Full detail for a single trip including all items.',
    mimeType: 'application/json',
  },
  async (uri, variables) => {
    const id = variables['id'] as string
    if (!id) throw new Error('Trip ID is required')
    const result = await apiFetch<{ data: TripWithItems; meta: { item_count: number } }>(
      `/api/v1/trips/${id}`
    )
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(result, null, 2),
        },
      ],
    }
  }
)

server.registerResource(
  'guides',
  'ubtrippin://guides',
  {
    title: 'All City Guides',
    description: 'All city guides for the authenticated UBTRIPPIN user.',
    mimeType: 'application/json',
  },
  async (_uri) => {
    const result = await apiFetch<{ data: CityGuide[]; meta: { count: number } }>('/api/v1/guides')
    return {
      contents: [
        {
          uri: 'ubtrippin://guides',
          mimeType: 'application/json',
          text: JSON.stringify(result, null, 2),
        },
      ],
    }
  }
)

server.registerResource(
  'guide-detail',
  new ResourceTemplate('ubtrippin://guides/{id}', { list: undefined }),
  {
    title: 'City Guide Detail',
    description: 'Full detail for a single city guide including all entries.',
    mimeType: 'application/json',
  },
  async (uri, variables) => {
    const id = variables['id'] as string
    if (!id) throw new Error('Guide ID is required')
    const result = await apiFetch<{ data: CityGuideWithEntries; meta: { entry_count: number } }>(
      `/api/v1/guides/${id}`
    )
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(result, null, 2),
        },
      ],
    }
  }
)

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport()
await server.connect(transport)
