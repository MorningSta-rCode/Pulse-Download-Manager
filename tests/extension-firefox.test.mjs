import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const firefoxManifest = JSON.parse(
  readFileSync(join(root, 'extension/manifest.firefox.json'), 'utf8')
)
const backgroundSource = readFileSync(join(root, 'extension/background.js'), 'utf8')

test('manifest.firefox.json has valid Gecko MV3 metadata', () => {
  assert.equal(firefoxManifest.manifest_version, 3)
  assert.equal(firefoxManifest.browser_specific_settings?.gecko?.id, 'pulse@pulse-download-manager')
  assert.ok(firefoxManifest.browser_specific_settings?.gecko?.strict_min_version)
  assert.deepEqual(
    firefoxManifest.browser_specific_settings?.gecko?.data_collection_permissions?.required,
    ['none']
  )
  assert.equal(firefoxManifest.key, undefined)
  assert.equal(firefoxManifest.background?.service_worker, undefined)
  assert.deepEqual(firefoxManifest.background?.scripts, ['shared.js', 'background.js'])
})

test('manifest.firefox.json avoids injecting selection.js into about:blank frames', () => {
  assert.equal(firefoxManifest.content_scripts?.[0]?.match_about_blank, false)
})

test('background.js fixes isYoutubeUrl typo and narrows webRequest resource types', () => {
  assert.equal(backgroundSource.includes('isYoutubeUrl('), false)
  assert.equal(backgroundSource.includes('isYouTubeUrl('), true)
  assert.equal(backgroundSource.includes('STREAM_REQUEST_TYPES'), true)
  assert.equal(backgroundSource.includes('pulse:get-browser-info'), true)
})
