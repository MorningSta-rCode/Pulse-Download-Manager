const {
  DEFAULT_SETTINGS,
  t,
  applyI18n,
  applyDirection,
  applyTheme,
  formatSpeed,
  normalizeDomain,
  normalizeDomainList,
  normalizeExtensions,
  normalizeSettings
} = PulseShared

const isFirefox =
  typeof browser !== 'undefined' &&
  browser.runtime &&
  typeof browser.runtime.getBrowserInfo === 'function'
const debuggingUrl = isFirefox ? 'about:debugging#/runtime/this-firefox' : 'chrome://extensions'

const els = {
  status: document.getElementById('status'),
  statusText: document.getElementById('status-text'),
  dirtyPill: document.getElementById('dirty-pill'),
  connectionDetail: document.getElementById('connection-detail'),
  port: document.getElementById('port'),
  appVersion: document.getElementById('app-version'),
  latency: document.getElementById('latency'),
  activeCount: document.getElementById('active-count'),
  activeSpeed: document.getElementById('active-speed'),
  statSent: document.getElementById('stat-sent'),
  statTakenOver: document.getElementById('stat-taken-over'),
  statStreams: document.getElementById('stat-streams'),
  clearMedia: document.getElementById('clear-media'),
  resetStats: document.getElementById('reset-stats'),
  test: document.getElementById('test'),
  openPulse: document.getElementById('open-pulse'),
  takeover: document.getElementById('takeover'),
  minSize: document.getElementById('min-size'),
  sizePresets: document.getElementById('size-presets'),
  extInput: document.getElementById('ext-input'),
  extAdd: document.getElementById('ext-add'),
  extTags: document.getElementById('ext-tags'),
  domainInput: document.getElementById('domain-input'),
  domainAdd: document.getElementById('domain-add'),
  excluded: document.getElementById('excluded'),
  excludedCount: document.getElementById('excluded-count'),
  save: document.getElementById('save'),
  captureStreams: document.getElementById('capture-streams'),
  sendCookies: document.getElementById('send-cookies'),
  contextMenu: document.getElementById('context-menu'),
  notifications: document.getElementById('notifications'),
  badgeFeedback: document.getElementById('badge-feedback'),
  themePicker: document.getElementById('theme-picker'),
  exportSettings: document.getElementById('export-settings'),
  importSettings: document.getElementById('import-settings'),
  importFile: document.getElementById('import-file'),
  resetSettings: document.getElementById('reset-settings'),
  installText: document.getElementById('install-text'),
  copyExtensions: document.getElementById('copy-extensions'),
  firefoxPanel: document.getElementById('firefox-panel'),
  ffBrowser: document.getElementById('ff-browser'),
  ffAddonId: document.getElementById('ff-addon-id'),
  ffBuildId: document.getElementById('ff-build-id'),
  copyDebugging: document.getElementById('copy-debugging'),
  copyAddons: document.getElementById('copy-addons'),
  extVersion: document.getElementById('ext-version'),
  toast: document.getElementById('toast')
}

let state = {
  connected: false,
  port: 0,
  appVersion: '',
  active: 0,
  speed: 0,
  settings: { ...DEFAULT_SETTINGS },
  stats: { sentCount: 0, takenOverCount: 0, streamCount: 0, batchCount: 0 }
}
let draftExtensions = []
let dirty = false
let toastTimer = null
let pollTimer = null
let resetConfirmTimer = null

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      void chrome.runtime.lastError
      resolve(response)
    })
  })
}

function showToast(message, kind) {
  els.toast.textContent = message
  els.toast.className = 'toast ' + (kind || '')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    els.toast.className = 'toast hidden'
  }, 2800)
}

function setDirty(flag) {
  dirty = !!flag
  els.dirtyPill.classList.toggle('hidden', !dirty)
}

function updateSizePresetHighlight() {
  const value = Number(els.minSize.value) || 0
  for (const btn of els.sizePresets.querySelectorAll('.chip-btn')) {
    const preset = Number(btn.getAttribute('data-size'))
    btn.classList.toggle('active', preset === value)
  }
}

function updateThemeButtons(theme) {
  const current = theme || 'system'
  for (const btn of els.themePicker.querySelectorAll('.seg-btn')) {
    const active = btn.getAttribute('data-theme-value') === current
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-pressed', active ? 'true' : 'false')
  }
}

function updateExcludedCount() {
  const count = normalizeDomainList(els.excluded.value).length
  els.excludedCount.textContent = String(count)
}

function renderExtensionTags() {
  els.extTags.innerHTML = ''
  for (const ext of draftExtensions) {
    const tag = document.createElement('span')
    tag.className = 'tag'
    const label = document.createElement('span')
    label.textContent = '.' + ext
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'tag-remove'
    remove.setAttribute('aria-label', t('removeItem', [ext]))
    remove.textContent = '×'
    remove.addEventListener('click', () => {
      draftExtensions = draftExtensions.filter((item) => item !== ext)
      renderExtensionTags()
      setDirty(true)
    })
    tag.appendChild(label)
    tag.appendChild(remove)
    els.extTags.appendChild(tag)
  }
}

function addExtensionsFromInput(raw) {
  const added = normalizeExtensions(raw)
  if (!added.length) return
  const merged = normalizeExtensions([...draftExtensions, ...added])
  if (merged.length === draftExtensions.length) return
  draftExtensions = merged
  renderExtensionTags()
  setDirty(true)
}

function addDomainFromInput(raw) {
  const domain = normalizeDomain(raw)
  if (!domain) {
    showToast(t('invalidDomain'), 'error')
    return false
  }
  const current = normalizeDomainList(els.excluded.value)
  if (!current.includes(domain)) {
    current.push(domain)
    els.excluded.value = current.join('\n')
    updateExcludedCount()
    setDirty(true)
  }
  return true
}

function renderState(next, forceSettings) {
  if (!next) return
  const prevSettings = state.settings
  state = {
    ...state,
    ...next,
    settings: next.settings ? normalizeSettings(next.settings) : prevSettings,
    stats: next.stats ? { ...state.stats, ...next.stats } : state.stats
  }
  const connected = !!state.connected
  els.status.className = 'status ' + (connected ? 'connected' : 'offline')
  els.statusText.textContent = connected ? t('statusConnected') : t('statusOffline')
  els.connectionDetail.textContent = connected
    ? t('connectedTo', [state.appVersion || 'Pulse'])
    : t('offlineHint')
  els.port.textContent = state.port ? String(state.port) : '-'
  els.appVersion.textContent = state.appVersion || '-'
  els.activeCount.textContent = String(Number(state.active) || 0)
  els.activeSpeed.textContent = connected ? formatSpeed(state.speed || 0) : '0 B/s'

  els.statSent.textContent = String(Number(state.stats.sentCount) || 0)
  els.statTakenOver.textContent = String(Number(state.stats.takenOverCount) || 0)
  els.statStreams.textContent = String(Number(state.stats.streamCount) || 0)

  const cfg = state.settings
  els.takeover.checked = cfg.takeover !== false
  els.notifications.checked = cfg.notifications !== false
  els.badgeFeedback.checked = cfg.badgeFeedback !== false
  els.captureStreams.checked = cfg.captureStreams !== false
  els.sendCookies.checked = cfg.sendCookies !== false
  els.contextMenu.checked = cfg.contextMenu !== false
  applyTheme(cfg.theme)
  updateThemeButtons(cfg.theme)

  if (forceSettings || (!dirty && document.activeElement !== els.excluded && document.activeElement !== els.minSize)) {
    els.minSize.value = String(cfg.minFileSizeMb || 0)
    updateSizePresetHighlight()
    draftExtensions = Array.isArray(cfg.ignoredExtensions) ? cfg.ignoredExtensions.slice() : []
    renderExtensionTags()
    els.excluded.value = (Array.isArray(cfg.excluded) ? cfg.excluded : []).join('\n')
    updateExcludedCount()
  }
}

function collectSettingsFromForm() {
  return normalizeSettings({
    takeover: els.takeover.checked,
    notifications: els.notifications.checked,
    badgeFeedback: els.badgeFeedback.checked,
    captureStreams: els.captureStreams.checked,
    sendCookies: els.sendCookies.checked,
    contextMenu: els.contextMenu.checked,
    minFileSizeMb: Number(els.minSize.value) || 0,
    ignoredExtensions: draftExtensions,
    excluded: els.excluded.value,
    theme: state.settings.theme
  })
}

async function load(forceSettings) {
  const next = await send({ type: 'pulse:get-state' })
  if (next) renderState(next, forceSettings)
  const refreshed = await send({ type: 'pulse:refresh' })
  if (refreshed) renderState(refreshed, false)
}

async function save(patch) {
  const payload = patch
    ? normalizeSettings({ ...state.settings, ...patch })
    : collectSettingsFromForm()
  const result = await send({ type: 'pulse:save-settings', settings: payload })
  if (result && result.ok) {
    state.settings = normalizeSettings(result.settings)
    if (!patch) {
      draftExtensions = state.settings.ignoredExtensions.slice()
      renderExtensionTags()
      els.excluded.value = state.settings.excluded.join('\n')
      els.minSize.value = String(state.settings.minFileSizeMb || 0)
      updateSizePresetHighlight()
      updateExcludedCount()
      setDirty(false)
    }
    applyTheme(state.settings.theme)
    updateThemeButtons(state.settings.theme)
    showToast(t('saved'), 'ok')
  } else {
    showToast(t('addFailed'), 'error')
  }
}

async function testConnection() {
  els.test.disabled = true
  const result = await send({ type: 'pulse:test' })
  els.test.disabled = false
  if (result && result.ok) {
    const ms = Number(result.latencyMs)
    els.latency.textContent = ms > 0 ? ms + ' ms' : '<1 ms'
    showToast(t('connected') + (ms > 0 ? ' (' + ms + ' ms)' : ''), 'ok')
    await load(false)
  } else {
    els.latency.textContent = '-'
    showToast((result && result.error) || t('errOffline'), 'error')
  }
}

async function openPulse() {
  const result = await send({ type: 'pulse:show' })
  if (!result || !result.ok) showToast((result && result.error) || t('errOffline'), 'error')
}

async function copyInternalUrl(url) {
  try {
    await navigator.clipboard.writeText(url)
    showToast(t('copiedUrl', [url]), 'ok')
  } catch {
    showToast(url, 'ok')
  }
}

async function loadFirefoxInfo() {
  if (!isFirefox || !els.firefoxPanel) return
  els.firefoxPanel.classList.remove('hidden')
  const info = await send({ type: 'pulse:get-browser-info' })
  if (!info || !info.ok) return
  const label = [info.name, info.version].filter(Boolean).join(' ')
  els.ffBrowser.textContent = label || 'Firefox'
  els.ffAddonId.textContent = info.addonId || 'pulse@pulse-download-manager'
  els.ffAddonId.title = info.addonId || ''
  els.ffBuildId.textContent = info.buildID || '-'
}

async function openExtensions() {
  if (isFirefox) {
    // Firefox blocks extensions from opening about:debugging directly.
    await copyInternalUrl(debuggingUrl)
    return
  }
  try {
    await chrome.tabs.create({ url: debuggingUrl })
  } catch {
    await copyInternalUrl(debuggingUrl)
  }
}

function exportSettings() {
  const payload = {
    app: 'pulse-download-manager-extension',
    version: chrome.runtime.getManifest().version,
    exportedAt: new Date().toISOString(),
    settings: collectSettingsFromForm()
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'pulse-extension-settings.json'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  showToast(t('exportedSettings'), 'ok')
}

async function importSettingsFromFile(file) {
  if (!file) return
  try {
    const text = await file.text()
    const parsed = JSON.parse(text)
    const rawSettings = parsed && parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : parsed
    const normalized = normalizeSettings(rawSettings)
    const result = await send({ type: 'pulse:save-settings', settings: normalized })
    if (result && result.ok) {
      setDirty(false)
      renderState({ ...state, settings: result.settings }, true)
      showToast(t('importedSettings'), 'ok')
    } else {
      showToast(t('importFailed'), 'error')
    }
  } catch {
    showToast(t('importFailed'), 'error')
  } finally {
    els.importFile.value = ''
  }
}

function handleResetClick() {
  if (!els.resetSettings.classList.contains('danger-solid')) {
    els.resetSettings.classList.remove('danger-ghost')
    els.resetSettings.classList.add('danger-solid')
    els.resetSettings.textContent = t('confirmReset')
    if (resetConfirmTimer) clearTimeout(resetConfirmTimer)
    resetConfirmTimer = setTimeout(() => {
      els.resetSettings.classList.remove('danger-solid')
      els.resetSettings.classList.add('danger-ghost')
      els.resetSettings.textContent = t('resetDefaults')
    }, 3500)
    return
  }
  if (resetConfirmTimer) clearTimeout(resetConfirmTimer)
  els.resetSettings.classList.remove('danger-solid')
  els.resetSettings.classList.add('danger-ghost')
  els.resetSettings.textContent = t('resetDefaults')
  void send({ type: 'pulse:reset-settings' }).then((result) => {
    if (result && result.ok) {
      setDirty(false)
      renderState({ ...state, settings: result.settings }, true)
      showToast(t('saved'), 'ok')
    }
  })
}

els.save.addEventListener('click', () => void save())
els.test.addEventListener('click', () => void testConnection())
els.openPulse.addEventListener('click', () => void openPulse())
els.copyExtensions.addEventListener('click', () => void openExtensions())
if (els.copyDebugging) {
  els.copyDebugging.addEventListener('click', () => void copyInternalUrl('about:debugging#/runtime/this-firefox'))
}
if (els.copyAddons) {
  els.copyAddons.addEventListener('click', () => void copyInternalUrl('about:addons'))
}
els.clearMedia.addEventListener('click', () => {
  void send({ type: 'pulse:clear-media' }).then(() => showToast(t('streamCacheCleared'), 'ok'))
})
els.resetStats.addEventListener('click', () => {
  void send({ type: 'pulse:reset-stats' }).then((res) => {
    if (res && res.ok) renderState({ ...state, stats: res.stats }, false)
    showToast(t('statsReset'), 'ok')
  })
})

for (const toggle of [
  els.takeover,
  els.notifications,
  els.badgeFeedback,
  els.captureStreams,
  els.sendCookies,
  els.contextMenu
]) {
  toggle.addEventListener('change', () => void save({
    takeover: els.takeover.checked,
    notifications: els.notifications.checked,
    badgeFeedback: els.badgeFeedback.checked,
    captureStreams: els.captureStreams.checked,
    sendCookies: els.sendCookies.checked,
    contextMenu: els.contextMenu.checked
  }))
}

els.minSize.addEventListener('input', () => {
  updateSizePresetHighlight()
  setDirty(true)
})
els.sizePresets.addEventListener('click', (event) => {
  const btn = event.target.closest('.chip-btn')
  if (!btn) return
  els.minSize.value = btn.getAttribute('data-size') || '0'
  updateSizePresetHighlight()
  setDirty(true)
})

els.extAdd.addEventListener('click', () => {
  addExtensionsFromInput(els.extInput.value)
  els.extInput.value = ''
})
els.extInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault()
    addExtensionsFromInput(els.extInput.value)
    els.extInput.value = ''
  }
})
document.querySelectorAll('.preset-row [data-ext]').forEach((btn) => {
  btn.addEventListener('click', () => addExtensionsFromInput(btn.getAttribute('data-ext')))
})

els.domainAdd.addEventListener('click', () => {
  if (addDomainFromInput(els.domainInput.value)) els.domainInput.value = ''
})
els.domainInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault()
    if (addDomainFromInput(els.domainInput.value)) els.domainInput.value = ''
  }
})
els.excluded.addEventListener('input', () => {
  updateExcludedCount()
  setDirty(true)
})

els.themePicker.addEventListener('click', (event) => {
  const btn = event.target.closest('.seg-btn')
  if (!btn) return
  const theme = btn.getAttribute('data-theme-value') || 'system'
  state.settings.theme = theme
  applyTheme(theme)
  updateThemeButtons(theme)
  void save({ theme })
})

els.exportSettings.addEventListener('click', exportSettings)
els.importSettings.addEventListener('click', () => els.importFile.click())
els.importFile.addEventListener('change', () => void importSettingsFromFile(els.importFile.files[0]))
els.resetSettings.addEventListener('click', handleResetClick)

document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    void save()
  }
})

applyDirection()
applyI18n()
if (isFirefox) {
  els.installText.textContent = t('installTextFirefox')
  els.copyExtensions.textContent = t('copyDebugging')
  void loadFirefoxInfo()
}
els.extVersion.textContent = 'v' + chrome.runtime.getManifest().version
void load(true)

pollTimer = setInterval(() => {
  void send({ type: 'pulse:refresh' }).then((next) => {
    if (next) renderState(next, false)
  })
}, 3000)

window.addEventListener('pagehide', () => {
  if (pollTimer) clearInterval(pollTimer)
  if (toastTimer) clearTimeout(toastTimer)
  if (resetConfirmTimer) clearTimeout(resetConfirmTimer)
})
