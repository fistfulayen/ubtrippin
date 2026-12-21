/**
 * POST /api/v1/trips/:id/auto-cover
 *
 * Automatically find and set a cover image for a trip based on its items.
 * Only canonical destinations are used for automatic searches.
 * Skips if the trip already has a cover image.
 */

import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isValidUUID } from '@/lib/validation'
import { getDestinationImageUrl } from '@/lib/images/unsplash'
import { getPrimaryLocation } from '@/lib/trips/assignment'

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: tripId } = await params
  if (!isValidUUID(tripId)) {
    return NextResponse.json({ error: 'Invalid ID' }, { status: 400 })
  }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Get trip (check ownership and current image)
  const { data: trip } = await supabase
    .from('trips')
    .select('id, cover_image_url, user_id')
    .eq('id', tripId)
    .single()

  if (!trip || trip.user_id !== user.id) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  // Skip if already has a cover image
  if (trip.cover_image_url) {
    return NextResponse.json({ skipped: true, reason: 'already has cover image' })
  }

  // Get trip items to determine search strategy
  const { data: items } = await supabase
    .from('trip_items')
    .select('kind, details_json, start_location, end_location')
    .eq('trip_id', tripId)

  if (!items || items.length === 0) {
    return NextResponse.json({ skipped: true, reason: 'no items' })
  }

  const location = getPrimaryLocation(items)
  const coverImageUrl = location ? await getDestinationImageUrl(location) : null

  if (coverImageUrl) {
    const { error } = await supabase
      .from('trips')
      .update({ cover_image_url: coverImageUrl })
      .eq('id', tripId)
      .eq('user_id', user.id)
      .select('id')
      .single()
    if (error) return NextResponse.json({ error: 'Could not set cover' }, { status: 409 })
    return NextResponse.json({ set: true, url: coverImageUrl })
  }

  return NextResponse.json({ skipped: true, reason: 'no image found' })
}
