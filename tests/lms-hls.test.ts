import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HlsUnsupportedError,
  hlsVariantCandidates,
  parseHlsPlaylist,
  selectHlsVariant,
  type HlsVariant
} from '../src/main/lms/hls.js'

const MASTER = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360
360/chunklist_b400000.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720
720/chunklist_b1200000.m3u8?token=abc
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1920x1080
1080/chunklist_b2800000.m3u8
`

const MEDIA = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="init.mp4?x=1"
#EXTINF:6.0,
seg-000.ts?token=abc
#EXTINF:6.0,
https://cdn.example.com/seg-001.ts
#EXT-X-ENDLIST
`

test('parseHlsPlaylist rejects text without an EXTM3U header', () => {
  assert.throws(
    () => parseHlsPlaylist('<html>not a playlist</html>', 'https://example.com/a.m3u8'),
    (error: unknown) => error instanceof HlsUnsupportedError && error.code === 'invalid'
  )
})

test('parseHlsPlaylist parses master variants with resolved URLs and metadata', () => {
  const parsed = parseHlsPlaylist(MASTER, 'https://cdn.example.com/course/master.m3u8?token=abc')
  assert.equal(parsed.kind, 'master')
  if (parsed.kind !== 'master') return
  assert.equal(parsed.variants.length, 3)
  assert.equal(parsed.variants[0].url, 'https://cdn.example.com/course/360/chunklist_b400000.m3u8')
  assert.equal(parsed.variants[0].bandwidth, 400000)
  assert.equal(parsed.variants[0].height, 360)
  assert.equal(parsed.variants[1].url, 'https://cdn.example.com/course/720/chunklist_b1200000.m3u8?token=abc')
  assert.equal(parsed.variants[2].height, 1080)
})

test('parseHlsPlaylist parses media segments and EXT-X-MAP init segment', () => {
  const parsed = parseHlsPlaylist(MEDIA, 'https://cdn.example.com/course/720/chunklist.m3u8?token=abc')
  assert.equal(parsed.kind, 'media')
  if (parsed.kind !== 'media') return
  assert.equal(parsed.mapUrl, 'https://cdn.example.com/course/720/init.mp4?x=1')
  assert.deepEqual(parsed.segments, [
    'https://cdn.example.com/course/720/seg-000.ts?token=abc',
    'https://cdn.example.com/seg-001.ts'
  ])
})

test('parseHlsPlaylist rejects encrypted playlists and DRM keys', () => {
  const encrypted = [
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:4,\nseg.ts',
    '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"\n#EXTINF:4,\nseg.ts',
    '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="key.bin"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8',
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="skd://x"\n#EXTINF:4,\nseg.ts'
  ]
  for (const text of encrypted) {
    assert.throws(
      () => parseHlsPlaylist(text, 'https://example.com/a.m3u8'),
      (error: unknown) => error instanceof HlsUnsupportedError && error.code === 'encrypted'
    )
  }
  const clear = parseHlsPlaylist(
    '#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST',
    'https://example.com/a.m3u8'
  )
  assert.equal(clear.kind, 'media')
})

test('parseHlsPlaylist rejects media playlists without segments', () => {
  assert.throws(
    () => parseHlsPlaylist('#EXTM3U\n#EXT-X-ENDLIST', 'https://example.com/a.m3u8'),
    (error: unknown) => error instanceof HlsUnsupportedError && error.code === 'empty'
  )
})

test('selectHlsVariant chooses lowest for MD/360 and highest for HD/FHD/720/1080 or unknown quality', () => {
  const parsed = parseHlsPlaylist(MASTER, 'https://cdn.example.com/master.m3u8')
  if (parsed.kind !== 'master') throw new Error('expected master')
  const variants = parsed.variants
  assert.equal(selectHlsVariant(variants, '360').height, 360)
  assert.equal(selectHlsVariant(variants, 'MD').height, 360)
  assert.equal(selectHlsVariant(variants, '720').height, 1080)
  assert.equal(selectHlsVariant(variants, 'HD').height, 1080)
  assert.equal(selectHlsVariant(variants, '1080').height, 1080)
  assert.equal(selectHlsVariant(variants, 'FHD').height, 1080)
  assert.equal(selectHlsVariant(variants, undefined).height, 1080)
  const reversed = [...variants].reverse()
  assert.equal(selectHlsVariant(reversed, '360').height, 360)
  assert.equal(selectHlsVariant(reversed, '720').height, 1080)
})

test('selectHlsVariant falls back to bandwidth and the _b bitrate heuristic', () => {
  const variants: HlsVariant[] = [
    { url: 'https://cdn.example.com/stream_b400_.m3u8', bandwidth: 0 },
    { url: 'https://cdn.example.com/stream_b1800_.m3u8', bandwidth: 0 },
    { url: 'https://cdn.example.com/stream_b900_.m3u8', bandwidth: 0 }
  ]
  assert.equal(selectHlsVariant(variants, '360').url, 'https://cdn.example.com/stream_b400_.m3u8')
  assert.equal(selectHlsVariant(variants, '720').url, 'https://cdn.example.com/stream_b1800_.m3u8')
})

test('hlsVariantCandidates returns resolved, base-path and query-preserving variants without duplicates', () => {
  const candidates = hlsVariantCandidates(
    'https://cdn.example.com/course/master.m3u8?token=abc',
    'chunklist_b1000.m3u8'
  )
  assert.deepEqual(candidates, [
    'https://cdn.example.com/course/chunklist_b1000.m3u8',
    'https://cdn.example.com/course/master.m3u8/chunklist_b1000.m3u8',
    'https://cdn.example.com/course/chunklist_b1000.m3u8?token=abc',
    'https://cdn.example.com/course/master.m3u8/chunklist_b1000.m3u8?token=abc'
  ])

  const withSubdir = hlsVariantCandidates(
    'https://cdn.example.com/course/master.m3u8?token=abc',
    '720/chunklist.m3u8?x=1'
  )
  assert.deepEqual(withSubdir, [
    'https://cdn.example.com/course/720/chunklist.m3u8?x=1',
    'https://cdn.example.com/course/master.m3u8/720/chunklist.m3u8?x=1',
    'https://cdn.example.com/course/720/chunklist.m3u8?x=1&token=abc',
    'https://cdn.example.com/course/master.m3u8/720/chunklist.m3u8?x=1&token=abc'
  ])

  const absolute = hlsVariantCandidates(
    'https://cdn.example.com/course/master.m3u8?token=abc',
    'https://media.example.net/live/chunklist.m3u8'
  )
  assert.deepEqual(absolute, [
    'https://media.example.net/live/chunklist.m3u8',
    'https://media.example.net/live/chunklist.m3u8?token=abc'
  ])
})
