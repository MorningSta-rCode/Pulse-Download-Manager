import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import {
  buildDesktopSyncSegments,
  decodePulseSyncHeader,
  encodePulseSyncHeader,
  missingRanges,
  normalizeDownloadedRanges,
  pulseSyncValidatorsMatch,
  validatePulseSyncManifest,
  type PulseSyncManifest
} from '../src/shared/pulseSync.js'

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function manifestFor(data: Buffer, ranges: Array<{ start: number; end: number }>): PulseSyncManifest {
  return validatePulseSyncManifest({
    format: 'pulse-sync',
    version: 1,
    createdAt: 1_735_689_600_000,
    sourcePlatform: 'android',
    url: 'https://example.com/movie.mkv',
    fileName: 'movie.mkv',
    totalSize: data.length,
    etag: '"abc123"',
    ranges: ranges.map((range) => ({
      ...range,
      sha256: sha256(data.subarray(range.start, range.end))
    })),
    downloadedBytes: ranges.reduce((sum, range) => sum + range.end - range.start, 0)
  })
}

test('manifest validation rejects unsafe or inconsistent bundles', () => {
  const data = Buffer.alloc(100, 7)
  const good = manifestFor(data, [{ start: 0, end: 40 }])
  assert.equal(good.downloadedBytes, 40)

  assert.throws(
    () => validatePulseSyncManifest({ ...good, fileName: '../movie.mkv' }),
    /safe file name/
  )
  assert.throws(
    () => validatePulseSyncManifest({ ...good, url: 'https://user:pass@example.com/movie.mkv' }),
    /embedded credentials/
  )
  assert.throws(
    () =>
      validatePulseSyncManifest({
        ...good,
        ranges: [
          { start: 0, end: 60, sha256: sha256(data.subarray(0, 60)) },
          { start: 50, end: 80, sha256: sha256(data.subarray(50, 80)) }
        ],
        downloadedBytes: 90
      }),
    /overlap/
  )
  assert.throws(
    () => validatePulseSyncManifest({ ...good, downloadedBytes: 41 }),
    /does not match/
  )
  assert.throws(
    () =>
      validatePulseSyncManifest({
        ...good,
        ranges: [{ start: 0, end: 101, sha256: sha256(data) }],
        downloadedBytes: 101
      }),
    /outside the file/
  )
})

test('range normalization, missing ranges and desktop segments cover the file', () => {
  const downloaded = normalizeDownloadedRanges(
    [
      { start: 80, end: 100 },
      { start: 0, end: 30 },
      { start: 20, end: 50 }
    ],
    100
  )
  assert.deepEqual(downloaded, [
    { start: 0, end: 50 },
    { start: 80, end: 100 }
  ])
  assert.deepEqual(missingRanges(100, downloaded), [{ start: 50, end: 80 }])

  const segments = buildDesktopSyncSegments(100, downloaded, 4)
  assert.equal(segments[0].start, 0)
  assert.equal(segments[segments.length - 1].end, 100)
  for (let i = 1; i < segments.length; i++) {
    assert.equal(segments[i].start, segments[i - 1].end)
  }
  assert.equal(
    segments.reduce((sum, segment) => sum + segment.position - segment.start, 0),
    70
  )
  assert.ok(segments.filter((segment) => segment.position < segment.end).length <= 4)
})

test('bundle header round-trips and rejects truncation', () => {
  const data = Buffer.from('hello pulse sync')
  const manifest = manifestFor(data, [{ start: 0, end: 5 }])
  const header = encodePulseSyncHeader(manifest)
  const decoded = decodePulseSyncHeader(header)
  assert.deepEqual(decoded.manifest, manifest)
  assert.equal(decoded.headerLength, header.length)
  assert.throws(() => decodePulseSyncHeader(header.subarray(0, 10)), /truncated/)
  const badMagic = Buffer.from(header)
  badMagic[0] = 88
  assert.throws(() => decodePulseSyncHeader(badMagic), /magic/)
})

test('validator comparison only fails on a conclusive mismatch', () => {
  assert.equal(pulseSyncValidatorsMatch({ etag: '"a"' }, { etag: 'W/"a"' }), true)
  assert.equal(pulseSyncValidatorsMatch({ etag: '"a"' }, { etag: '"b"' }), false)
  assert.equal(pulseSyncValidatorsMatch({ etag: '"a"' }, {}), true)
  assert.equal(
    pulseSyncValidatorsMatch(
      { lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT' },
      { lastModified: 'Thu, 02 Jan 2025 00:00:00 GMT' }
    ),
    false
  )
})

test('receiver fetches only missing ranges from a Range server', async () => {
  const data = Buffer.alloc(1024 * 1024)
  for (let i = 0; i < data.length; i++) data[i] = i % 251
  const downloaded = [
    { start: 0, end: 300_000 },
    { start: 600_000, end: 800_000 }
  ]
  const manifest = manifestFor(data, downloaded)
  const header = encodePulseSyncHeader(manifest)
  const payload = Buffer.concat(downloaded.map((range) => data.subarray(range.start, range.end)))
  const bundle = Buffer.concat([Buffer.from(header), payload])

  const decoded = decodePulseSyncHeader(bundle)
  assert.equal(bundle.length, decoded.headerLength + manifest.downloadedBytes)

  // Reconstruct the sparse partial file exactly as the receiver does.
  const reconstructed = Buffer.alloc(manifest.totalSize)
  let cursor = decoded.headerLength
  for (const range of manifest.ranges) {
    const bytes = bundle.subarray(cursor, cursor + range.end - range.start)
    assert.equal(sha256(bytes), range.sha256)
    bytes.copy(reconstructed, range.start)
    cursor += bytes.length
  }

  const requested: string[] = []
  const server = createServer((req, res) => {
    const range = req.headers.range || ''
    requested.push(range)
    const match = /^bytes=(\d+)-(\d+)$/.exec(range)
    if (!match) {
      res.writeHead(416).end()
      return
    }
    const start = Number(match[1])
    const end = Number(match[2])
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${data.length}`,
      'Content-Length': end - start + 1,
      ETag: '"abc123"',
      'Accept-Ranges': 'bytes'
    })
    res.end(data.subarray(start, end + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    for (const range of missingRanges(manifest.totalSize, manifest.ranges)) {
      const response = await fetch(`http://127.0.0.1:${port}/movie.mkv`, {
        headers: { Range: `bytes=${range.start}-${range.end - 1}` }
      })
      assert.equal(response.status, 206)
      const bytes = Buffer.from(await response.arrayBuffer())
      bytes.copy(reconstructed, range.start)
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  assert.deepEqual(requested, ['bytes=300000-599999', 'bytes=800000-1048575'])
  assert.deepEqual(reconstructed, data)
})
