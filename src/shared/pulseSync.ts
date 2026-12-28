/**
 * Pulse Sync bundle format v1.
 *
 * A bundle is one ordinary file so it can travel through the existing Pulse
 * Share (LocalSend v2) approval/transfer flow unchanged:
 *
 *   [8 bytes magic "PULSYNC1"][uint32 BE manifest length][manifest JSON]
 *   [range payloads concatenated in manifest order]
 *
 * Only bytes the sender already downloaded are in the payload. The receiver
 * validates the manifest and every range hash, rebuilds its normal partial
 * download state, and asks the origin server only for the missing ranges.
 * Cookies and request headers are deliberately not part of the format.
 */

export const PULSE_SYNC_MAGIC = 'PULSYNC1'
export const PULSE_SYNC_EXTENSION = '.pulse-sync'
export const PULSE_SYNC_MAX_MANIFEST_BYTES = 256 * 1024
export const PULSE_SYNC_MAX_RANGES = 1024

export interface PulseSyncRange {
  /** Inclusive start offset in the finished file. */
  start: number
  /** Exclusive end offset in the finished file. */
  end: number
  /** SHA-256 (lowercase hex) of this range's payload bytes. */
  sha256: string
}

export interface PulseSyncManifest {
  format: 'pulse-sync'
  version: 1
  createdAt: number
  sourcePlatform: 'desktop' | 'android'
  /** Direct HTTP(S) URL the receiver resumes from. Never carries credentials. */
  url: string
  fileName: string
  totalSize: number
  etag?: string
  lastModified?: string
  /** Downloaded intervals, sorted and non-overlapping. May be empty (link handoff). */
  ranges: PulseSyncRange[]
  downloadedBytes: number
}

export interface ByteRange {
  start: number
  end: number
}

function fail(message: string): never {
  throw new Error(`Invalid Pulse Sync bundle: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanOptionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') fail(`${field} must be a string`)
  const clean = value.trim()
  if (!clean) return undefined
  if (clean.length > maxLength || /[\u0000-\u001f\u007f]/.test(clean)) {
    fail(`${field} is too long or contains control characters`)
  }
  return clean
}

/** Reject names that could escape the receiver's download directory. */
export function validatePulseSyncFileName(value: unknown): string {
  if (typeof value !== 'string') fail('fileName must be a string')
  const name = value.trim()
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.length > 255 ||
    /[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name) ||
    name.endsWith('.') ||
    name.endsWith(' ')
  ) {
    fail('fileName is not a safe file name')
  }
  // Windows reserved device names stay reserved even with an extension.
  const stem = name.split('.')[0]?.toUpperCase()
  if (stem && /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
    fail('fileName is a reserved device name')
  }
  return name
}

export function validatePulseSyncUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192) fail('url is missing or too long')
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    fail('url is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail('only HTTP(S) downloads can be synced')
  }
  if (parsed.username || parsed.password) {
    fail('URLs with embedded credentials are not transferred')
  }
  return parsed.toString()
}

/**
 * Validate and normalize an untrusted manifest. Ranges must already be sorted
 * and non-overlapping because payload order is defined by manifest order.
 */
export function validatePulseSyncManifest(input: unknown): PulseSyncManifest {
  if (!isRecord(input)) fail('manifest must be an object')
  if (input.format !== 'pulse-sync') fail('unknown format')
  if (input.version !== 1) fail(`unsupported version ${String(input.version)}`)
  if (input.sourcePlatform !== 'desktop' && input.sourcePlatform !== 'android') {
    fail('unknown source platform')
  }
  const createdAt = input.createdAt
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt <= 0) {
    fail('createdAt is invalid')
  }
  const totalSize = input.totalSize
  if (typeof totalSize !== 'number' || !Number.isSafeInteger(totalSize) || totalSize <= 0) {
    fail('totalSize must be a positive integer')
  }
  if (!Array.isArray(input.ranges)) fail('ranges must be an array')
  if (input.ranges.length > PULSE_SYNC_MAX_RANGES) fail('too many ranges')

  const ranges: PulseSyncRange[] = []
  let downloadedBytes = 0
  let previousEnd = 0
  for (const raw of input.ranges) {
    if (!isRecord(raw)) fail('range must be an object')
    const { start, end, sha256 } = raw
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start ||
      end > totalSize
    ) {
      fail('range bounds are outside the file')
    }
    if (start < previousEnd) fail('ranges overlap or are out of order')
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
      fail('range sha256 is invalid')
    }
    ranges.push({ start, end, sha256 })
    downloadedBytes += end - start
    previousEnd = end
  }
  if (input.downloadedBytes !== downloadedBytes) {
    fail('downloadedBytes does not match the ranges')
  }

  return {
    format: 'pulse-sync',
    version: 1,
    createdAt,
    sourcePlatform: input.sourcePlatform,
    url: validatePulseSyncUrl(input.url),
    fileName: validatePulseSyncFileName(input.fileName),
    totalSize,
    etag: cleanOptionalString(input.etag, 'etag', 1024),
    lastModified: cleanOptionalString(input.lastModified, 'lastModified', 128),
    ranges,
    downloadedBytes
  }
}

/** Merge adjacent/overlapping downloaded intervals from a local engine. */
export function normalizeDownloadedRanges(ranges: ByteRange[], totalSize: number): ByteRange[] {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) fail('totalSize must be positive')
  const clean = ranges
    .map((range) => ({
      start: Math.max(0, Math.min(totalSize, Math.floor(range.start))),
      end: Math.max(0, Math.min(totalSize, Math.floor(range.end)))
    }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: ByteRange[] = []
  for (const range of clean) {
    const last = merged[merged.length - 1]
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end)
    } else {
      merged.push({ ...range })
    }
  }
  if (merged.length > PULSE_SYNC_MAX_RANGES) fail('too many downloaded ranges to sync')
  return merged
}

export function missingRanges(totalSize: number, downloaded: ByteRange[]): ByteRange[] {
  const ranges = normalizeDownloadedRanges(downloaded, totalSize)
  const missing: ByteRange[] = []
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) missing.push({ start: cursor, end: range.start })
    cursor = Math.max(cursor, range.end)
  }
  if (cursor < totalSize) missing.push({ start: cursor, end: totalSize })
  return missing
}

export interface DesktopSyncSegment {
  start: number
  end: number
  position: number
}

/**
 * Rebuild desktop engine segments: downloaded intervals become completed
 * segments, missing intervals become resumable segments split across at most
 * `maxMissingSegments` connections in total.
 */
export function buildDesktopSyncSegments(
  totalSize: number,
  downloaded: ByteRange[],
  maxMissingSegments: number
): DesktopSyncSegment[] {
  const present = normalizeDownloadedRanges(downloaded, totalSize)
  const missing = missingRanges(totalSize, present)
  const budget = Math.max(1, Math.min(32, Math.floor(maxMissingSegments) || 1))

  // Split the largest missing intervals until the connection budget is used.
  const missingParts: ByteRange[] = missing.map((range) => ({ ...range }))
  while (missingParts.length > 0 && missingParts.length < budget) {
    let largest = -1
    let largestSize = 1
    missingParts.forEach((range, index) => {
      const size = range.end - range.start
      if (size > largestSize) {
        largest = index
        largestSize = size
      }
    })
    if (largest < 0) break
    const range = missingParts[largest]
    const mid = range.start + Math.floor((range.end - range.start) / 2)
    missingParts.splice(
      largest,
      1,
      { start: range.start, end: mid },
      { start: mid, end: range.end }
    )
  }

  const segments: DesktopSyncSegment[] = [
    ...present.map((range) => ({ start: range.start, end: range.end, position: range.end })),
    ...missingParts.map((range) => ({ start: range.start, end: range.end, position: range.start }))
  ]
  return segments.sort((a, b) => a.start - b.start)
}

export function encodePulseSyncHeader(manifest: PulseSyncManifest): Uint8Array {
  const valid = validatePulseSyncManifest(manifest)
  const json = new TextEncoder().encode(JSON.stringify(valid))
  if (json.length > PULSE_SYNC_MAX_MANIFEST_BYTES) fail('manifest is too large')
  const out = new Uint8Array(12 + json.length)
  out.set(new TextEncoder().encode(PULSE_SYNC_MAGIC), 0)
  new DataView(out.buffer).setUint32(8, json.length, false)
  out.set(json, 12)
  return out
}

export interface DecodedPulseSyncHeader {
  manifest: PulseSyncManifest
  headerLength: number
}

/** Decode a header from at least the first bytes of a bundle. */
export function decodePulseSyncHeader(bytes: Uint8Array): DecodedPulseSyncHeader {
  if (bytes.length < 12) fail('bundle is truncated')
  const magic = new TextDecoder().decode(bytes.subarray(0, 8))
  if (magic !== PULSE_SYNC_MAGIC) fail('bundle magic does not match')
  const manifestLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    8,
    false
  )
  if (manifestLength <= 0 || manifestLength > PULSE_SYNC_MAX_MANIFEST_BYTES) {
    fail('manifest length is invalid')
  }
  if (bytes.length < 12 + manifestLength) fail('bundle manifest is truncated')
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + manifestLength)))
  } catch {
    fail('manifest is not valid JSON')
  }
  return {
    manifest: validatePulseSyncManifest(parsed),
    headerLength: 12 + manifestLength
  }
}

export function isPulseSyncFileName(name: string): boolean {
  return name.toLowerCase().endsWith(PULSE_SYNC_EXTENSION)
}

export function pulseSyncBundleFileName(fileName: string): string {
  return `${validatePulseSyncFileName(fileName)}${PULSE_SYNC_EXTENSION}`
}

/**
 * Compare origin validators. A mismatch is only conclusive when both sides
 * supplied the same kind of validator; size is checked separately by callers.
 */
export function pulseSyncValidatorsMatch(
  expected: { etag?: string; lastModified?: string },
  actual: { etag?: string; lastModified?: string }
): boolean {
  const normalizeEtag = (value?: string): string =>
    (value || '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
  const expectedEtag = normalizeEtag(expected.etag)
  const actualEtag = normalizeEtag(actual.etag)
  if (expectedEtag && actualEtag) return expectedEtag === actualEtag
  if (expected.lastModified && actual.lastModified) {
    const expectedTime = Date.parse(expected.lastModified)
    const actualTime = Date.parse(actual.lastModified)
    if (Number.isFinite(expectedTime) && Number.isFinite(actualTime)) {
      return expectedTime === actualTime
    }
    return expected.lastModified === actual.lastModified
  }
  return true
}
