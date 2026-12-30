import assert from 'node:assert/strict'
import test from 'node:test'
import {
  IMPORTABLE_SETTING_KEYS,
  buildSettingsExportPayload,
  pickImportableSettings
} from '../src/main/settingsTransfer.js'
import type { Settings } from '../src/shared/types.js'

test('settings export omits credentials, account data and proxy credentials', () => {
  const settings = {
    theme: 'dark',
    language: 'en',
    cookiesFile: 'C:/secret/cookies.txt',
    githubToken: 'ghp_secret',
    proxy: 'http://user:pass@127.0.0.1:8080',
    lmsAccounts: [{ password: 'secret' }],
    accounts: [{ password: 'secret' }],
    lmsPassword: 'secret',
    ytDlpPath: 'C:/tools/yt-dlp.exe',
    ffmpegPath: 'C:/tools/ffmpeg.exe'
  } as unknown as Settings

  const payload = buildSettingsExportPayload(settings)
  assert.equal(payload.format, 'pulse-settings')
  assert.equal(payload.version, 1)
  assert.equal(typeof payload.exportedAt, 'string')
  const exported = payload.settings as unknown as Record<string, unknown>
  assert.equal(exported.theme, 'dark')
  assert.equal(exported.language, 'en')
  assert.equal(exported.proxy, 'http://127.0.0.1:8080')
  assert.equal('cookiesFile' in exported, false)
  assert.equal('githubToken' in exported, false)
  assert.equal('lmsAccounts' in exported, false)
  assert.equal('accounts' in exported, false)
  assert.equal('lmsPassword' in exported, false)
  assert.doesNotMatch(JSON.stringify(payload), /ghp_secret|user:pass|secret\/cookies|secret/)
})

test('settings import allowlist rejects account, password, token and executable path keys', () => {
  const raw = {
    theme: 'light',
    language: 'fa',
    cookiesFile: 'C:/secret/cookies.txt',
    githubToken: 'ghp_secret',
    ytDlpPath: 'C:/tools/yt-dlp.exe',
    ffmpegPath: 'C:/tools/ffmpeg.exe',
    downloadDir: 'C:/evil',
    lmsAccounts: [{ password: 'secret' }],
    accounts: [{ password: 'secret' }],
    lmsAccount: { password: 'secret' },
    password: 'secret',
    mobile: '09120000000',
    encrypted: 'abc',
    token: 'tok'
  }
  const safe = pickImportableSettings(raw)
  assert.deepEqual(safe, { theme: 'light', language: 'fa' })
  for (const key of ['lmsAccounts', 'accounts', 'password', 'encrypted', 'token']) {
    assert.equal(IMPORTABLE_SETTING_KEYS.has(key), false)
  }
})
