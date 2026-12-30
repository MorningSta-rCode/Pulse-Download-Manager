import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_MCP_PORT,
  MCP_PORT_ERROR,
  isValidMcpPort,
  isValidMcpToken,
  mcpEndpoint,
  normalizeMcpPort
} from '../src/shared/mcp.js'
import { generateMcpToken, tokensMatch } from '../src/main/mcp/tokens.js'
import { normalizeMcpSettings, validateMcpSettingsPatch } from '../src/main/mcp/settings.js'
import {
  IMPORTABLE_SETTING_KEYS,
  buildSettingsExportPayload,
  pickImportableSettings
} from '../src/main/settingsTransfer.js'
import type { Settings } from '../src/shared/types.js'

test('MCP port defaults, range validation, normalization and endpoint', () => {
  assert.equal(DEFAULT_MCP_PORT, 47831)
  assert.equal(isValidMcpPort(1024), true)
  assert.equal(isValidMcpPort(47831), true)
  assert.equal(isValidMcpPort(65535), true)
  assert.equal(isValidMcpPort(1023), false)
  assert.equal(isValidMcpPort(65536), false)
  assert.equal(isValidMcpPort(12.5), false)
  assert.equal(isValidMcpPort(Number.NaN), false)
  assert.equal(isValidMcpPort('47831'), false)
  assert.equal(normalizeMcpPort(70000), 47831)
  assert.equal(normalizeMcpPort('8080'), 47831)
  assert.equal(normalizeMcpPort(50000), 50000)
  assert.equal(mcpEndpoint(47831), 'http://127.0.0.1:47831/mcp')
})

test('MCP token validation and generation', () => {
  assert.equal(isValidMcpToken('a'.repeat(32)), true)
  assert.equal(isValidMcpToken('A-z_0'.repeat(8)), true)
  assert.equal(isValidMcpToken('a'.repeat(128)), true)
  assert.equal(isValidMcpToken('a'.repeat(31)), false)
  assert.equal(isValidMcpToken('a'.repeat(129)), false)
  assert.equal(isValidMcpToken('a'.repeat(32) + '+'), false)
  assert.equal(isValidMcpToken('a'.repeat(32) + '='), false)
  assert.equal(isValidMcpToken(''), false)
  assert.equal(isValidMcpToken(undefined), false)

  const first = generateMcpToken()
  const second = generateMcpToken()
  assert.equal(first.length, 43)
  assert.match(first, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(isValidMcpToken(first), true)
  assert.notEqual(first, second)
})

test('token comparison accepts the exact token and rejects others', () => {
  const token = generateMcpToken()
  assert.equal(tokensMatch(token, token), true)
  assert.equal(tokensMatch(token.slice(0, -1) + 'A', token), false)
  assert.equal(tokensMatch(token.slice(0, 20), token), false)
  assert.equal(tokensMatch(token + 'x', token), false)
  assert.equal(tokensMatch('', token), false)
  assert.equal(tokensMatch(undefined, token), false)
})

test('MCP settings normalization applies defaults, bool checks and token repair', () => {
  const empty = normalizeMcpSettings({})
  assert.equal(empty.mcpEnabled, false)
  assert.equal(empty.mcpPort, 47831)
  assert.equal(empty.mcpAllowDeleteFiles, false)
  assert.equal(isValidMcpToken(empty.mcpToken), true)
  assert.equal(empty.mcpToken.length, 43)

  const repaired = normalizeMcpSettings({
    mcpEnabled: 'yes' as unknown as boolean,
    mcpPort: 80,
    mcpToken: 'not-valid',
    mcpAllowDeleteFiles: 1 as unknown as boolean
  })
  assert.equal(repaired.mcpEnabled, false)
  assert.equal(repaired.mcpPort, 47831)
  assert.equal(repaired.mcpAllowDeleteFiles, false)
  assert.equal(isValidMcpToken(repaired.mcpToken), true)
  assert.notEqual(repaired.mcpToken, 'not-valid')

  const kept = normalizeMcpSettings({
    mcpEnabled: true,
    mcpPort: 51234,
    mcpToken: 'k'.repeat(43),
    mcpAllowDeleteFiles: true
  })
  assert.deepEqual(kept, {
    mcpEnabled: true,
    mcpPort: 51234,
    mcpToken: 'k'.repeat(43),
    mcpAllowDeleteFiles: true
  })
})

test('MCP settings patch validation rejects invalid port and token', () => {
  assert.doesNotThrow(() => validateMcpSettingsPatch({}))
  assert.doesNotThrow(() => validateMcpSettingsPatch({ mcpPort: 1024, mcpToken: 't'.repeat(32) }))
  assert.doesNotThrow(() => validateMcpSettingsPatch({ mcpPort: 65535 }))
  assert.throws(() => validateMcpSettingsPatch({ mcpPort: 1023 }), { message: MCP_PORT_ERROR })
  assert.throws(() => validateMcpSettingsPatch({ mcpPort: 65536 }), { message: MCP_PORT_ERROR })
  assert.throws(() => validateMcpSettingsPatch({ mcpPort: 12.5 }), { message: MCP_PORT_ERROR })
  assert.throws(() => validateMcpSettingsPatch({ mcpPort: Number.NaN }), { message: MCP_PORT_ERROR })
  assert.throws(
    () => validateMcpSettingsPatch({ mcpPort: '47831' as unknown as number }),
    { message: MCP_PORT_ERROR }
  )
  assert.throws(() => validateMcpSettingsPatch({ mcpToken: 'short' }), { message: 'MCP token is not valid.' })
})

test('settings export removes MCP token while keeping non-secret MCP options', () => {
  const settings = {
    theme: 'dark',
    mcpEnabled: true,
    mcpPort: 51234,
    mcpToken: 'MCP_EXPORT_SECRET_TOKEN_1234567890',
    mcpAllowDeleteFiles: true,
    token: 'legacy-token-secret'
  } as unknown as Settings
  const payload = buildSettingsExportPayload(settings)
  const exported = payload.settings as unknown as Record<string, unknown>
  assert.equal(exported.theme, 'dark')
  assert.equal(exported.mcpEnabled, true)
  assert.equal(exported.mcpPort, 51234)
  assert.equal(exported.mcpAllowDeleteFiles, true)
  assert.equal('mcpToken' in exported, false)
  assert.equal('token' in exported, false)
  assert.doesNotMatch(JSON.stringify(payload), /MCP_EXPORT_SECRET_TOKEN|legacy-token-secret/)
})

test('settings import accepts only MCP port and rejects other MCP keys', () => {
  const raw = {
    theme: 'light',
    mcpPort: 51234,
    mcpToken: 'MCP_IMPORT_SECRET_TOKEN_1234567890',
    token: 'legacy-token-secret',
    mcpEnabled: true,
    mcpAllowDeleteFiles: true
  }
  const safe = pickImportableSettings(raw)
  assert.deepEqual(safe, { theme: 'light', mcpPort: 51234 })
  assert.equal(IMPORTABLE_SETTING_KEYS.has('mcpPort'), true)
  for (const key of ['mcpToken', 'token', 'mcpEnabled', 'mcpAllowDeleteFiles']) {
    assert.equal(IMPORTABLE_SETTING_KEYS.has(key), false)
  }
})
