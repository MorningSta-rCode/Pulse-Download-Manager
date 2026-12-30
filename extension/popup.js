const { t, applyI18n, applyDirection, applyTheme, formatBytes, formatSpeed } = PulseShared

const els = {
  version: document.getElementById('version'),
  status: document.getElementById('status'),
  statusText: document.getElementById('status-text'),
  offline: document.getElementById('offline'),
  retry: document.getElementById('retry'),
  openPulseOffline: document.getElementById('open-pulse-offline'),
  tabTitle: document.getElementById('tab-title'),
  tabUrl: document.getElementById('tab-url'),
  sendPage: document.getElementById('send-page'),
  url: document.getElementById('url'),
  add: document.getElementById('add'),
  speed: document.getElementById('speed'),
  taskList: document.getElementById('task-list'),
  empty: document.getElementById('empty'),
  mediaCard: document.getElementById('media-card'),
  mediaHint: document.getElementById('media-hint'),
  mediaList: document.getElementById('media-list'),
  takeover: document.getElementById('takeover'),
  settings: document.getElementById('settings'),
  openPulse: document.getElementById('open-pulse'),
  toast: document.getElementById('toast')
}

let state = { connected: false, port: 0, appVersion: '', active: 0, speed: 0, tasks: [], settings: {} }
let currentTab = null
let toastTimer = null
let pollTimer = null
let lastMediaKey = ''
let lastTasksKey = null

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

function setBusy(button, busy) {
  if (!button) return
  button.disabled = busy || !state.connected
}

function applyState(next) {
  if (!next) return
  state = { ...state, ...next, settings: next.settings || state.settings }
  const connected = !!state.connected
  els.status.className = 'status ' + (connected ? 'connected' : 'offline')
  els.statusText.textContent = connected ? t('statusConnected') : t('statusOffline')
  els.offline.classList.toggle('hidden', connected)
  els.version.textContent = 'v' + (state.appVersion || chrome.runtime.getManifest().version)
  els.sendPage.disabled = !connected || !currentTab || !/^https?:/i.test(currentTab.url || '')
  els.add.disabled = !connected
  els.takeover.checked = state.settings.takeover !== false
  applyTheme(state.settings.theme)
  renderTasks(state.tasks || [])
  els.speed.textContent = connected && state.speed ? formatSpeed(state.speed) : ''
}

function renderTasks(tasks) {
  const active = tasks.filter((task) =>
    ['queued', 'connecting', 'downloading'].includes(task.status)
  )
  const key = active
    .slice(0, 4)
    .map((task) => `${task.id}:${task.status}:${task.downloaded}:${task.size}:${task.speed}`)
    .join('|')
  if (key === lastTasksKey) return
  lastTasksKey = key
  els.taskList.replaceChildren()
  els.empty.classList.toggle('hidden', active.length > 0)
  for (const task of active.slice(0, 4)) {
    const percent =
      task.size > 0 ? Math.min(100, Math.round((Number(task.downloaded || 0) / task.size) * 100)) : 0
    const statusText =
      task.status === 'queued'
        ? t('statusQueued')
        : task.status === 'connecting'
          ? t('statusConnecting')
          : percent + '%'
    const meta =
      task.size > 0
        ? formatBytes(task.downloaded) + ' / ' + formatBytes(task.size)
        : formatBytes(task.downloaded)
    const speed = task.speed ? ' · ' + formatSpeed(task.speed) : ''
    const node = document.createElement('div')
    node.className = 'task'
    const top = document.createElement('div')
    top.className = 'task-top'
    const nameEl = document.createElement('span')
    nameEl.className = 'task-name'
    nameEl.title = task.name || ''
    nameEl.textContent = task.name || ''
    const pctEl = document.createElement('span')
    pctEl.className = 'task-pct'
    pctEl.textContent = statusText
    top.append(nameEl, pctEl)
    const bar = document.createElement('div')
    bar.className = 'bar'
    const fill = document.createElement('span')
    fill.style.width = percent + '%'
    bar.appendChild(fill)
    const metaEl = document.createElement('div')
    metaEl.className = 'task-meta'
    metaEl.dir = 'ltr'
    metaEl.textContent = meta + speed
    node.append(top, bar, metaEl)
    els.taskList.appendChild(node)
  }
}

async function refresh() {
  const next = await send({ type: 'pulse:refresh' })
  if (next) applyState(next)
}

function shortMediaUrl(raw) {
  try {
    const parsed = new URL(raw)
    const value = parsed.hostname + parsed.pathname
    return value.length > 58 ? value.slice(0, 28) + '…' + value.slice(-26) : value
  } catch {
    return String(raw).slice(0, 58)
  }
}

function renderMedia(list) {
  const media = Array.isArray(list) ? list : []
  const key = media.map((entry) => entry.kind + ':' + entry.url).join('\n')
  if (key === lastMediaKey) return
  lastMediaKey = key
  els.mediaCard.classList.toggle('hidden', media.length === 0)
  els.mediaList.replaceChildren()
  for (const entry of media) {
    const node = document.createElement('button')
    node.type = 'button'
    node.className = 'media-item'
    node.title = entry.url
    const kindEl = document.createElement('span')
    kindEl.className = 'media-kind'
    kindEl.textContent =
      entry.kind === 'dash' ? 'DASH' : entry.kind === 'mp4' ? 'MP4' : 'HLS'
    const urlEl = document.createElement('span')
    urlEl.className = 'media-url'
    urlEl.textContent = shortMediaUrl(entry.url)
    const sendEl = document.createElement('span')
    sendEl.className = 'media-send'
    sendEl.textContent = t('sendStream')
    node.append(kindEl, urlEl, sendEl)
    node.addEventListener('click', () => void sendStream(entry))
    els.mediaList.appendChild(node)
  }
}

async function loadMedia() {
  if (!currentTab || !Number.isInteger(currentTab.id)) return
  const result = await send({ type: 'pulse:get-media', tabId: currentTab.id })
  renderMedia(result && result.media)
}

async function sendStream(entry) {
  if (!currentTab || !entry) return
  const result = await send({
    type: 'pulse:send-media',
    tabId: currentTab.id,
    url: entry.url,
    title: currentTab.title || ''
  })
  if (result && result.ok) {
    showToast(t('added'), 'ok')
    await refresh()
  } else {
    showToast((result && result.error) || t('addFailed'), 'error')
  }
}

async function loadTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  currentTab = tabs && tabs[0] ? tabs[0] : null
  if (!currentTab) return
  els.tabTitle.textContent = currentTab.title || currentTab.url || ''
  els.tabUrl.textContent = currentTab.url || ''
  els.tabUrl.title = currentTab.url || ''
  els.sendPage.disabled = !state.connected || !/^https?:/i.test(currentTab.url || '')
}

async function sendPage() {
  if (!currentTab || !/^https?:/i.test(currentTab.url || '')) {
    showToast(t('invalidUrl'), 'error')
    return
  }
  setBusy(els.sendPage, true)
  const result = await send({ type: 'pulse:send-page' })
  setBusy(els.sendPage, false)
  if (result && result.ok) {
    showToast(t('added'), 'ok')
    await refresh()
  } else {
    showToast((result && result.error) || t('addFailed'), 'error')
  }
}

async function addUrl() {
  const value = els.url.value.trim()
  let valid = false
  try {
    const parsed = new URL(value)
    valid = parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    valid = false
  }
  if (!valid) {
    showToast(t('invalidUrl'), 'error')
    return
  }
  els.add.disabled = true
  const result = await send({ type: 'pulse:add', url: value })
  els.add.disabled = !state.connected
  if (result && result.ok) {
    els.url.value = ''
    showToast(t('added'), 'ok')
    await refresh()
  } else {
    showToast((result && result.error) || t('addFailed'), 'error')
  }
}

async function openPulse() {
  const result = await send({ type: 'pulse:show' })
  if (!result || !result.ok) {
    showToast((result && result.error) || t('errOffline'), 'error')
  }
}

els.sendPage.addEventListener('click', () => void sendPage())
els.add.addEventListener('click', () => void addUrl())
els.url.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') void addUrl()
})
els.retry.addEventListener('click', () => {
  void send({ type: 'pulse:refresh' }).then((next) => {
    if (next) applyState(next)
  })
})
els.openPulse.addEventListener('click', () => void openPulse())
els.openPulseOffline.addEventListener('click', () => void openPulse())
els.settings.addEventListener('click', () => chrome.runtime.openOptionsPage())
els.takeover.addEventListener('change', () => {
  state.settings.takeover = els.takeover.checked
  void send({ type: 'pulse:set-takeover', value: els.takeover.checked })
})

applyDirection()
applyI18n()
els.version.textContent = 'v' + chrome.runtime.getManifest().version

void loadTab().then(() => void loadMedia())
void send({ type: 'pulse:get-state' }).then((next) => {
  if (next) applyState(next)
  void refresh()
  void loadMedia()
})

pollTimer = setInterval(() => {
  void refresh()
  void loadMedia()
}, 1800)

window.addEventListener('pagehide', () => {
  if (pollTimer) clearInterval(pollTimer)
})

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.theme) {
    applyTheme(changes.theme.newValue)
  }
})
