import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/** Generates a 256-bit bearer token encoded as base64url. */
export function generateMcpToken(): string {
  return randomBytes(32).toString('base64url')
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/** Compares a supplied token with the configured token in constant time. */
export function tokensMatch(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  if (!provided || !expected) return false
  return timingSafeEqual(digest(provided), digest(expected))
}
