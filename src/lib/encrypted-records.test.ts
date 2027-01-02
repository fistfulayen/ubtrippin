import crypto from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'

import { decryptLoyaltyNumber, encryptLoyaltyNumber } from './loyalty-crypto'
import { decryptWebhookSecret, encryptWebhookSecret } from './webhook-crypto'

vi.mock('server-only', () => ({}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

for (const [label, encrypt, decrypt] of [
  ['loyalty', encryptLoyaltyNumber, decryptLoyaltyNumber],
  ['webhook', encryptWebhookSecret, decryptWebhookSecret],
] as const) {
  it(`${label} keeps the stored layout and explicitly requires a 16-byte authentication tag`, () => {
    vi.stubEnv('LOYALTY_ENCRYPTION_KEY', crypto.randomBytes(32).toString('hex'))
    const text = 'synthetic record'
    const encoded = encrypt(text)
    const payload = Buffer.from(encoded, 'base64')
    expect(payload.length).toBe(12 + 16 + Buffer.byteLength(text))
    const reader = vi.spyOn(crypto, 'createDecipheriv')
    expect(decrypt(encoded)).toBe(text)
    // Inspect only the options. Do not include key arguments in assertion output.
    expect(reader.mock.calls.map(call => call[3])).toEqual([{ authTagLength: 16 }])
    expect(() => decrypt('')).toThrow(/invalid/i)
  })
}
