const { t, applyI18n, applyDirection } = PulseShared

const isFirefox =
  typeof browser !== 'undefined' &&
  browser.runtime &&
  typeof browser.runtime.getBrowserInfo === 'function'
const debuggingUrl = isFirefox ? 'about:debugging#/runtime/this-firefox' : 'chrome://extensions'

const els = {
  status: document.getElementById('status'),
  statusText: document.getElementById('status-text'),
  connectionDetail: document.getElementById('connection-detail'),
  port: document.getElementById('port'),
  appVersion: document.getElementById('app-version'),
  clients: document.getElementById('clients'),
  test: document.getElementById('test'),
  openPulse: document.getElementById('open-pulse'),
  takeover: document.getElementById('takeover'),
  notifications: document.getElementById('notifications'),
  excluded: document.getElementById('excluded'),
  save: document.getElementById('save'),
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

let state = { connected: false, port: 0, appVersion: '', settings: {} }
let toastTimer = null
let pollTimer = null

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

function renderState(next) {
  if (!next) return
  state = { ...state, ...next, settings: next.settings || state.settings }
  const connected = !!state.connected
  els.status.className = 'status ' + (connected ? 'connected' : 'offline')
  els.statusText.textContent = connected ? t('statusConnected') : t('statusOffline')
  els.connectionDetail.textContent = connected
    ? t('connectedTo', [state.appVersion || 'Pulse'])
    : t('offlineHint')
  els.port.textContent = state.port ? String(state.port) : '-'
  els.appVersion.textContent = state.appVersion || '-'
  els.clients.textContent = connected ? t('connected') : t('offline')
  els.takeover.checked = state.settings.takeover !== false
  els.notifications.checked = state.settings.notifications !== false
  if (document.activeElement !== els.excluded) {
    const list = Array.isArray(state.settings.excluded) ? state.settings.excluded : []
    els.excluded.value = list.join('\n')
  }
}

async function load() {
  const next = await send({ type: 'pulse:get-state' })
  if (next) renderState(next)
  const refreshed = await send({ type: 'pulse:refresh' })
  if (refreshed) renderState(refreshed)
}

async function save() {
  const excluded = els.excluded.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const result = await send({
    type: 'pulse:save-settings',
    settings: {
      takeover: els.takeover.checked,
      notifications: els.notifications.checked,
      excluded
    }
  })
  if (result && result.ok) {
    state.settings = result.settings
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
    showToast(t('connected'), 'ok')
    await load()
  } else {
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
els.takeover.addEventListener('change', () => void save())
els.notifications.addEventListener('change', () => void save())

applyDirection()
applyI18n()
if (isFirefox) {
  els.installText.textContent = t('installTextFirefox')
  els.copyExtensions.textContent = t('copyDebugging')
  void loadFirefoxInfo()
}
els.extVersion.textContent = 'v' + chrome.runtime.getManifest().version
void load()

pollTimer = setInterval(() => {
  void send({ type: 'pulse:refresh' }).then((next) => {
    if (next) renderState(next)
  })
}, 3000)

window.addEventListener('pagehide', () => {
  if (pollTimer) clearInterval(pollTimer)
  if (toastTimer) clearTimeout(toastTimer)
})
