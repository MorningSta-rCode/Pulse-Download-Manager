import { lookup } from 'node:dns/promises'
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

function isPrivateIpv4Int(n: number): boolean {
  const first = n >>> 24
  const second = (n >>> 16) & 0xff
  if (first === 0) return true // 0.0.0.0/8
  if (first === 10) return true // 10.0.0.0/8
  if (first === 100 && second >= 64 && second <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (first === 127) return true // 127.0.0.0/8 (loopback)
  if (first === 169 && second === 254) return true // 169.254.0.0/16 (link-local / metadata)
  if (first === 172 && second >= 16 && second <= 31) return true // 172.16.0.0/12
  if (first === 192 && second === 0 && ((n >>> 8) & 0xff) === 0) return true // 192.0.0.0/24
  if (first === 192 && second === 0 && ((n >>> 8) & 0xff) === 2) return true // 192.0.2.0/24
  if (first === 192 && second === 168) return true // 192.168.0.0/16
  if (first === 198 && (second === 18 || second === 19)) return true // 198.18.0.0/15
  if (first === 198 && second === 51 && ((n >>> 8) & 0xff) === 100) return true // 198.51.100.0/24
  if (first === 203 && second === 0 && ((n >>> 8) & 0xff) === 113) return true // 203.0.113.0/24
  if (first >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false
}

function expandIpv6Words(ip: string): number[] | null {
  const clean = stripBracketsAndZone(ip)
  if (!clean) return null
  const parts = clean.split('::')
  if (parts.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const words: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = parseIpv4Int(tok)
        if (v4 === null) return null
        words.push((v4 >>> 16) & 0xffff, v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null
        words.push(parseInt(tok, 16))
      }
    }
    return words
  }

  const left = parseSide(parts[0])
  if (!left) return null
  if (parts.length === 1) return left.length === 8 ? left : null
  const right = parseSide(parts[1])
  if (!right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/**
 * Returns true for loopback, private, link-local, CGNAT, multicast, or
 * unspecified IPv4/IPv6 addresses (including IPv4-mapped IPv6 forms like
 * `::ffff:127.0.0.1` and `::ffff:7f00:1`).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = stripBracketsAndZone(rawIp)
  if (!ip) return true
  const v4 = parseIpv4Int(ip)
  if (v4 !== null) return isPrivateIpv4Int(v4)
  if (isIP(ip) !== 6) return true

  const words = expandIpv6Words(ip)
  if (!words) return true

  const isAllZeroPrefix =
    words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0

  // Unspecified :: and loopback ::1
  if (isAllZeroPrefix && words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
    return true
  }
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  if (isAllZeroPrefix && (words[5] === 0xffff || words[5] === 0)) {
    const mappedV4 = ((words[6] << 16) | words[7]) >>> 0
    return isPrivateIpv4Int(mappedV4)
  }
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (words[0] === 0x0064 && words[1] === 0xff9b && (words[2] === 0 || words[2] === 1)) {
    const embedded = ((words[6] << 16) | words[7]) >>> 0
    if (words[2] === 1 || isPrivateIpv4Int(embedded)) return true
  }
  // Discard prefix 100::/64
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return true
  // ULA fc00::/7
  if ((words[0] & 0xfe00) === 0xfc00) return true
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if ((words[0] & 0xffc0) === 0xfe80 || (words[0] & 0xffc0) === 0xfec0) return true
  // Multicast ff00::/8
  if ((words[0] & 0xff00) === 0xff00) return true

  return false
}

export function isSafePublicUrl(
  rawUrl: string,
  allowedProtocols: string[] = ['http:', 'https:']
): { ok: boolean; url?: URL; reason?: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return { ok: false, reason: 'Invalid URL' }
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    return { ok: false, reason: `Unsupported protocol: ${parsed.protocol}` }
  }
  const host = stripBracketsAndZone(parsed.hostname)
  if (!host) return { ok: false, reason: 'Missing hostname' }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return { ok: false, reason: `Blocked internal hostname: ${host}` }
  }
  if (isIP(host) !== 0 || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, reason: `Blocked private or reserved IP: ${host}` }
    }
  } else if (!host.includes('.')) {
    return { ok: false, reason: `Blocked single-label host: ${host}` }
  }
  return { ok: true, url: parsed }
}

/**
 * Validates that a URL is public/safe both syntactically and after DNS
 * resolution, preventing SSRF against loopback, private LANs, and metadata IPs.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  allowedProtocols: string[] = ['http:', 'https:'],
  opts?: { resolveDns?: boolean }
): Promise<URL> {
  const check = isSafePublicUrl(rawUrl, allowedProtocols)
  if (!check.ok || !check.url) {
    throw new Error(check.reason || 'Unsafe URL')
  }
  const host = stripBracketsAndZone(check.url.hostname)
  if (opts?.resolveDns && isIP(host) === 0) {
    const records = await lookup(host, { all: true, verbatim: true })
    if (!records.length) throw new Error(`Host did not resolve: ${host}`)
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error(`Resolved address is private or reserved: ${rec.address}`)
      }
    }
  }
  return check.url
}

/**
 * Strips private/loopback/link-local trackers (`tr`) and webseeds (`ws`/`as`)
 * from a `magnet:` URI while preserving all info-hash (`xt`) and display params.
 */
export function sanitizeMagnetUri(uri: string): string {
  const trimmed = uri.trim()
  if (!/^magnet:\?/i.test(trimmed)) return uri
  const queryStart = trimmed.indexOf('?')
  const rawParams = trimmed.slice(queryStart + 1).split('&').filter(Boolean)
  const kept: string[] = []
  for (const part of rawParams) {
    const eq = part.indexOf('=')
    const key = (eq === -1 ? part : part.slice(0, eq)).toLowerCase()
    const rawVal = eq === -1 ? '' : part.slice(eq + 1)
    if (key === 'tr') {
      try {
        const decoded = decodeURIComponent(rawVal.replace(/\+/g, ' '))
        if (!isSafePublicUrl(decoded, ['udp:', 'http:', 'https:']).ok) continue
      } catch {
        continue
      }
    } else if (key === 'ws' || key === 'as') {
      try {
        const decoded = decodeURIComponent(rawVal.replace(/\+/g, ' '))
        if (!isSafePublicUrl(decoded, ['http:', 'https:']).ok) continue
      } catch {
        continue
      }
    }
    kept.push(part)
  }
  return `magnet:?${kept.join('&')}`
}
