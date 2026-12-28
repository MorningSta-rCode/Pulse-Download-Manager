import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sharedSource = readFileSync(join(root, 'extension/shared.js'), 'utf8')

function loadShared() {
  const context = {
    URL,
    Date,
    Math,
    Number,
    String,
    Array,
    Set,
    Promise,
    console,
    chrome: {
      i18n: { getMessage: (k) => k, getUILanguage: () => 'en' },
      storage: { local: { get: (_d, cb) => cb({}), set: (_v, cb) => cb() } },
      notifications: { create: () => {} },
      action: { setBadgeBackgroundColor: () => {}, setBadgeText: () => {} },
      runtime: { lastError: undefined }
    },
    setTimeout,
    clearTimeout
  }
  context.globalThis = context
  vm.createContext(context)
  vm.runInContext(sharedSource, context, { filename: 'extension/shared.js' })
  return context.PulseShared
}

const S = loadShared()

test('normalizeDomain strips protocol, www, port, and path', () => {
  assert.equal(S.normalizeDomain('https://www.Example.COM:8080/foo/bar?x=1'), 'example.com')
  assert.equal(S.normalizeDomain('  sub.domain.org/  '), 'sub.domain.org')
  assert.equal(S.normalizeDomain('localhost'), 'localhost')
  assert.equal(S.normalizeDomain('not a domain!!'), '')
  assert.equal(S.normalizeDomain('a..b.com'), '')
})

test('normalizeDomainList dedupes and filters invalid entries', () => {
  assert.deepEqual(Array.from(S.normalizeDomainList('https://www.a.com/\na.com\n\nb.org, invalid')), [
    'a.com',
    'b.org'
  ])
})

test('normalizeExtensions strips dots, lowercases, and dedupes', () => {
  assert.deepEqual(Array.from(S.normalizeExtensions('.PDF, txt,  pdf; .Svg | bad!ext')), ['pdf', 'txt', 'svg'])
})

test('normalizeSettings applies defaults and clamps minFileSizeMb', () => {
  const cfg = S.normalizeSettings({ minFileSizeMb: -5, theme: 'invalid', ignoredExtensions: '.PDF' })
  assert.equal(cfg.takeover, true)
  assert.equal(cfg.notifications, true)
  assert.equal(cfg.badgeFeedback, true)
  assert.equal(cfg.captureStreams, true)
  assert.equal(cfg.sendCookies, true)
  assert.equal(cfg.contextMenu, true)
  assert.equal(cfg.minFileSizeMb, 0)
  assert.equal(cfg.theme, 'system')
  assert.deepEqual(Array.from(cfg.ignoredExtensions), ['pdf'])
})

test('shouldIgnoreByRules evaluates domain, extension, and size rules', () => {
  const cfg = S.normalizeSettings({
    excluded: ['docs.google.com'],
    ignoredExtensions: ['pdf', 'svg'],
    minFileSizeMb: 5
  })
  assert.equal(S.shouldIgnoreByRules('https://docs.google.com/file.zip', '', 100 * 1024 * 1024, cfg), 'domain')
  assert.equal(S.shouldIgnoreByRules('https://example.com/manual.PDF?dl=1', '', 100 * 1024 * 1024, cfg), 'extension')
  assert.equal(S.shouldIgnoreByRules('https://example.com/download', 'icon.svg', 100 * 1024 * 1024, cfg), 'extension')
  assert.equal(S.shouldIgnoreByRules('https://example.com/small.zip', '', 1024 * 1024, cfg), 'size')
  assert.equal(S.shouldIgnoreByRules('https://example.com/big.zip', '', 10 * 1024 * 1024, cfg), null)
  assert.equal(S.shouldIgnoreByRules('https://example.com/unknown.zip', '', 0, cfg), null)
})

test('mediaKindFast detects HLS and DASH without URL parsing overhead', () => {
  assert.equal(S.mediaKindFast('https://cdn.example.com/master.m3u8?token=abc', ''), 'hls')
  assert.equal(S.mediaKindFast('https://cdn.example.com/manifest.mpd', ''), 'dash')
  assert.equal(S.mediaKindFast('https://cdn.example.com/stream', 'application/vnd.apple.mpegurl'), 'hls')
  assert.equal(S.mediaKindFast('https://cdn.example.com/stream', 'application/dash+xml'), 'dash')
  assert.equal(S.mediaKindFast('https://cdn.example.com/video.mp4', 'video/mp4'), null)
  assert.equal(S.mediaKindFast('https://cdn.example.com/segment_01.ts', 'video/mp2t'), null)
})

test('shouldTakeOver enforces state, extension origin, and recency', () => {
  const now = new Date().toISOString()
  assert.equal(S.shouldTakeOver({ state: 'in_progress', startTime: now }, 'ext-a', 15000), true)
  assert.equal(S.shouldTakeOver({ state: 'complete', startTime: now }, 'ext-a', 15000), false)
  assert.equal(
    S.shouldTakeOver({ state: 'in_progress', byExtensionId: 'ext-a', startTime: now }, 'ext-a', 15000),
    false
  )
  assert.equal(
    S.shouldTakeOver(
      { state: 'in_progress', startTime: new Date(Date.now() - 60000).toISOString() },
      'ext-a',
      15000
    ),
    false
  )
})

test('background.js no longer contains the isYoutubeUrl typo', () => {
  const bg = readFileSync(join(root, 'extension/background.js'), 'utf8')
  assert.equal(bg.includes('isYoutubeUrl('), false)
  assert.equal(bg.includes('isYouTubeUrl('), true)
})
