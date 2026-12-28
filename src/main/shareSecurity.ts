import { timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

function stripBracketsAndZone(host: string): string {
  let clean = host.trim().toLowerCase()
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1)
  }
  const zoneIdx = clean.indexOf('%')
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx)
  return clean
}

function parseIpv4Int(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    out = (out << 8) | n
  }
  return out >>> 0
}

/**
 * Returns true only for unicast private/LAN or link-local IP addresses
 * suitable for Pulse Share peers. Explicitly blocks loopback (`127/8`, `::1`),
 * cloud metadata (`169.254.169.254`), multicast/broadcast, and public IPs.
 */
export function isLanPeerIp(rawIp: string): boolean {
  let ip = stripBracketsAndZone(rawIp)
  if (!ip) return false
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7)
  }
  const v4 = parseIpv4Int(ip)
  if (v4 !== null) {
    const a = v4 >>> 24
    const b = (v4 >>> 16) & 0xff
    const c = (v4 >>> 8) & 0xff
    const d = v4 & 0xff
    if (a === 10) return true // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
    if (a === 192 && b === 168) return true // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT / Tailscale)
    if (a === 169 && b === 254) {
      // Block link-local cloud metadata service (169.254.169.254)
      return !(c === 169 && d === 254)
    }
    return false
  }
  if (isIP(ip) !== 6) return false
  const firstWordHex = ip.split(':')[0] || '0'
  const firstWord = parseInt(firstWordHex, 16)
  if (!Number.isFinite(firstWord)) return false
  // Link-local fe80::/10 or ULA fc00::/7
  return (firstWord & 0xffc0) === 0xfe80 || (firstWord & 0xfe00) === 0xfc00
}

export function validSharePort(port: unknown): number | null {
  if (typeof port !== 'number' || !Number.isInteger(port)) return null
  if (port < 1024 || port > 65535) return null
  return port
}

function normalizeFingerprint(raw: string | undefined): string | null {
  if (!raw) return null
  const hex = raw.replace(/[^0-9a-f]/gi, '').toLowerCase()
  return hex.length === 64 ? hex : null
}

/**
 * Trust-On-First-Use (TOFU) SHA-256 TLS certificate fingerprint verifier for
 * HTTPS LAN peers. Records the peer's certificate on first contact and rejects
 * any subsequent mismatch that could indicate a LAN MITM attack.
 */
export function verifyOrPinCertFingerprint(
  pinned: Map<string, string>,
  peerKey: string,
  fingerprint256: string | undefined
): { ok: boolean; reason?: string } {
  const normalized = normalizeFingerprint(fingerprint256)
  if (!normalized) {
    return { ok: false, reason: 'Peer did not present a valid SHA-256 TLS certificate' }
  }
  const existing = pinned.get(peerKey)
  if (!existing) {
    pinned.set(peerKey, normalized)
    return { ok: true }
  }
  const a = Buffer.from(existing, 'hex')
  const b = Buffer.from(normalized, 'hex')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'Peer TLS certificate changed (possible MITM)' }
  }
  return { ok: true }
}
