import { base32Encode } from '../../src/lib/totp'

const encoder = new TextEncoder()

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// 80 random bits, shown as XXXX-XXXX-XXXX-XXXX.
export function newRecoveryCode(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(10))).match(/.{4}/g)!.join('-')
}

// Typed back with or without dashes and spaces, in either case.
export function normalizeRecoveryCode(value: string): string | null {
  const clean = value.toUpperCase().replace(/[\s-]/g, '')
  return /^[A-Z2-7]{16}$/.test(clean) ? clean : null
}

export const recoveryCodeHash = (normalized: string): Promise<string> => sha256Hex(`recovery:${normalized}`)
