// Chrome loads the shared helpers through importScripts from the service worker.
// Firefox event pages load shared.js before this file through the manifest.
if (typeof importScripts === 'function') importScripts('shared.js')

const {
  PORTS,
  PROTOCOL,
  DEFAULT_SETTINGS,
  t,
  parseUrls,
  shouldTakeOver,
  normalizeSettings,
  shouldIgnoreByRules,
  mediaKindFast,
  mp4CaptureAllowed,
  lmsCaptureRequest,
  notify,
  flashBadge,
  storageGet,
  storageSet
} = PulseShared

const BROWSER_NAME =
  typeof browser !== 'undefined' &&
  browser.runtime &&
  typeof browser.runtime.getBrowserInfo === 'function'
    ? 'firefox'
    : 'chrome'
const MAX_BATCH = 200
const MAX_MEDIA_PER_TAB = 24
const TAKEOVER_MAX_AGE_MS = 15000
const SKIP_ONCE_TTL_MS = 15000
const STREAM_REQUEST_TYPES = ['xmlhttprequest', 'media', 'other']
const DEFAULT_STATS = Object.freeze({
  sentCount: 0,
  takenOverCount: 0,
  streamCount: 0,
  batchCount: 0
})

let settings = { ...DEFAULT_SETTINGS }
let stats = { ...DEFAULT_STATS }
let statsSaveTimer = null
let socket = null
let connected = false
let connecting = false
let handshakeTimer = null
let lastPort = 0
let appVersion = ''
let reconnectTimer = null
let reconnectAttempt = 0
let nextRequestId = 1
const pending = new Map()
const connectionWaiters = []
const skipOnce = new Map()
const mediaByTab = new Map()
let mediaReady = Promise.resolve()
let mediaSaveTimer = null

let state = {
  connected: false,
  port: 0,
  appVersion: '',
  active: 0,
  speed: 0,
  tasks: []
}

function setState(patch) {
  state = { ...state, ...patch }
}

function bumpStat(key, delta) {
  const step = Number(delta) || 1
  stats[key] = (Number(stats[key]) || 0) + step
  if (statsSaveTimer) return
  statsSaveTimer = setTimeout(() => {
    statsSaveTimer = null
    void storageSet({ pulseStats: { ...stats } })
  }, 500)
}

function pruneSkipOnce(now) {
  if (skipOnce.size <= 32) return
  for (const [url, ts] of skipOnce) {
    if (now - ts >= SKIP_ONCE_TTL_MS) skipOnce.delete(url)
  }
}

function settleConnectionWaiters(ok) {
  while (connectionWaiters.length) {
    const waiter = connectionWaiters.shift()
    clearTimeout(waiter.timer)
    waiter.resolve(ok)
  }
}

function sendRaw(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false
  try {
    socket.send(JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

function request(payload, timeoutMs) {
  return new Promise((resolve) => {
    if (!connected) {
      resolve({ ok: false, error: t('errOffline') })
      return
    }
    const requestId = String(nextRequestId++)
    const timer = setTimeout(() => {
      pending.delete(requestId)
      resolve({ ok: false, error: t('errTimeout') })
    }, timeoutMs || 9000)
    pending.set(requestId, { resolve, timer })
    if (!sendRaw({ ...payload, requestId })) {
      clearTimeout(timer)
      pending.delete(requestId)
      resolve({ ok: false, error: t('errOffline') })
    }
  })
}

function rejectPending() {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer)
    entry.resolve({ ok: false, error: t('errOffline') })
  }
  pending.clear()
}

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  const delay = Math.min(15000, 900 * Math.pow(1.6, reconnectAttempt++))
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (!connected) connect()
  }, delay)
}

function handleMessage(event, ws, port) {
  if (socket !== ws) return
  let message
  try {
    message = JSON.parse(String(event.data))
  } catch {
    return
  }
  if (!message || typeof message.type !== 'string') return

  if (message.type === 'welcome') {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer)
      handshakeTimer = null
    }
    connected = true
    connecting = false
    lastPort = Number(message.port) || port || lastPort
    reconnectAttempt = 0
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    appVersion = String(message.appVersion || '')
    setState({ connected: true, port: lastPort, appVersion })
    settleConnectionWaiters(true)
    void refreshStatus()
    return
  }

  if (message.type === 'status') {
    if (!connected) return
    setState({
      appVersion: String(message.appVersion || appVersion || ''),
      active: Number(message.active) || 0,
      speed: Number(message.speed) || 0,
      tasks: Array.isArray(message.tasks) ? message.tasks : []
    })
    return
  }

  if (message.type === 'pong') {
    if (message.requestId && pending.has(message.requestId)) {
      const entry = pending.get(message.requestId)
      pending.delete(message.requestId)
      clearTimeout(entry.timer)
      entry.resolve({ ok: true })
    }
    return
  }

  if (message.requestId && pending.has(message.requestId)) {
    const entry = pending.get(message.requestId)
    pending.delete(message.requestId)
    clearTimeout(entry.timer)
    if (message.type === 'error') {
      entry.resolve({ ok: false, error: String(message.message || t('addFailed')) })
    } else {
      entry.resolve({ ok: true, ...message })
    }
  }
}

function bindSocket(ws, port, onHandshakeClose) {
  ws.addEventListener('message', (event) => handleMessage(event, ws, port))
  ws.addEventListener('close', () => {
    if (socket !== ws) return
    socket = null
    if (handshakeTimer) {
      clearTimeout(handshakeTimer)
      handshakeTimer = null
    }
    const wasConnected = connected
    connected = false
    if (!wasConnected) {
      // The port accepted the socket but never completed the hello/welcome
      // handshake; let the caller try the next port immediately.
      onHandshakeClose()
      return
    }
    connecting = false
    setState({ connected: false, port: 0, active: 0, speed: 0, tasks: [] })
    rejectPending()
    settleConnectionWaiters(false)
    scheduleReconnect()
  })
  ws.addEventListener('error', () => {
    /* the close event drives reconnection */
  })
}

function tryPorts(order, index) {
  if (index >= order.length) {
    connecting = false
    settleConnectionWaiters(false)
    scheduleReconnect()
    return
  }
  const port = order[index]
  let ws
  try {
    ws = new WebSocket('ws://127.0.0.1:' + port)
  } catch {
    tryPorts(order, index + 1)
    return
  }

  let settled = false
  const timer = setTimeout(() => {
    if (settled) return
    settled = true
    try {
      ws.close()
    } catch {
      /* ignore */
    }
    tryPorts(order, index + 1)
  }, 1400)

  ws.addEventListener('open', () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    socket = ws
    connecting = true
    bindSocket(ws, port, () => tryPorts(order, index + 1))
    sendRaw({
      type: 'hello',
      protocol: PROTOCOL,
      version: chrome.runtime.getManifest().version,
      browser: BROWSER_NAME,
      extensionId: chrome.runtime.id
    })
    if (handshakeTimer) clearTimeout(handshakeTimer)
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null
      if (socket !== ws || connected) return
      socket = null
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      tryPorts(order, index + 1)
    }, 4000)
  })

  ws.addEventListener('error', () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    try {
      ws.close()
    } catch {
      /* ignore */
    }
    tryPorts(order, index + 1)
  })
}

function connect() {
  if (connecting) return
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return
  }
  connecting = true
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  const start = lastPort ? Math.max(0, PORTS.indexOf(lastPort)) : 0
  const order = PORTS.slice(start).concat(PORTS.slice(0, start))
  tryPorts(order, 0)
}

function ensureConnected(timeoutMs) {
  if (connected) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const idx = connectionWaiters.findIndex((entry) => entry.timer === timer)
      if (idx !== -1) connectionWaiters.splice(idx, 1)
      resolve(connected)
    }, timeoutMs || 2000)
    connectionWaiters.push({ resolve, timer })
    connect()
  })
}

async function refreshStatus() {
  if (!connected) return state
  const result = await request({ type: 'status' })
  if (result.ok) {
    setState({
      connected: true,
      appVersion: String(result.appVersion || appVersion || ''),
      active: Number(result.active) || 0,
      speed: Number(result.speed) || 0,
      tasks: Array.isArray(result.tasks) ? result.tasks : []
    })
  }
  return state
}

async function cookieHeader(url) {
  if (!settings.sendCookies) return ''
  try {
    const cookies = await chrome.cookies.getAll({ url })
    return cookies.map((cookie) => cookie.name + '=' + cookie.value).join('; ')
  } catch {
    return ''
  }
}

function isYouTubeUrl(value) {
  try {
    const host = new URL(String(value || '')).hostname.toLowerCase()
    return (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtu.be' ||
      host.endsWith('.youtu.be') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    )
  } catch {
    return false
  }
}

/**
 * Reads the browser's YouTube and Google cookies (including httpOnly session
 * cookies, which the cookies API exposes to extensions) so Pulse can hand
 * them to yt-dlp as a cookie file for this one task. Videos that only need a
 * sign-in check pass with the same session the user already has open.
 */
async function youtubeCookieJar() {
  if (!settings.sendCookies) return []
  const seen = new Map()
  const domains = ['youtube.com', 'google.com', 'youtu.be', 'youtube-nocookie.com']
  const lists = await Promise.all(
    domains.map(async (domain) => {
      try {
        return await chrome.cookies.getAll({ domain })
      } catch {
        return []
      }
    })
  )
  for (let i = 0; i < domains.length; i++) {
    const list = lists[i]
    const fallbackDomain = domains[i]
    for (const cookie of Array.isArray(list) ? list : []) {
      if (!cookie || !cookie.name) continue
      const entry = {
        name: String(cookie.name),
        value: String(cookie.value || ''),
        domain: String(cookie.domain || fallbackDomain),
        path: String(cookie.path || '/'),
        expires: typeof cookie.expirationDate === 'number' ? Math.floor(cookie.expirationDate) : 0,
        httpOnly: !!cookie.httpOnly,
        secure: !!cookie.secure,
        sameSite: String(cookie.sameSite || '')
      }
      const key = entry.domain + '\t' + entry.path + '\t' + entry.name
      if (!seen.has(key)) seen.set(key, entry)
    }
  }
  return [...seen.values()]
}

function validUrl(value) {
  try {
    const parsed = new URL(String(value || ''))
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Chrome can suspend the service worker at any time, which would drop the
 * in-memory capture list. session storage keeps captured manifests available
 * until the tab is closed or navigates away.
 */
function loadMediaStore() {
  if (!chrome.storage.session) return Promise.resolve()
  return chrome.storage.session
    .get('pulseMedia')
    .then((saved) => {
      const value = saved && saved.pulseMedia
      if (!value || typeof value !== 'object') return
      for (const [key, list] of Object.entries(value)) {
        const tabId = Number(key)
        if (!Number.isInteger(tabId) || tabId < 0 || !Array.isArray(list)) continue
        if (mediaByTab.has(tabId)) continue
        const clean = list.filter(
          (entry) =>
            entry &&
            validUrl(entry.url) &&
            (entry.kind === 'hls' || entry.kind === 'dash' || entry.kind === 'mp4')
        )
        if (clean.length) mediaByTab.set(tabId, clean.slice(0, MAX_MEDIA_PER_TAB))
      }
    })
    .catch(() => undefined)
}

function persistMedia() {
  if (!chrome.storage.session || mediaSaveTimer) return
  mediaSaveTimer = setTimeout(() => {
    mediaSaveTimer = null
    const snapshot = {}
    for (const [tabId, list] of mediaByTab) snapshot[tabId] = list
    void chrome.storage.session.set({ pulseMedia: snapshot }).catch(() => undefined)
  }, 300)
}

mediaReady = loadMediaStore()

function rememberMedia(tabId, url, contentType, totalBytes, fromRequest) {
  if (!settings.captureStreams) return
  if (!Number.isInteger(tabId) || tabId < 0 || !url) return
  // Fast-path regex check before parsing URL to keep webRequest overhead near zero.
  const kind = mediaKindFast(url, contentType)
  if (!kind || !validUrl(url)) return
  if (kind === 'mp4') {
    // Direct MP4s are only trusted once response headers reveal the type and
    // size, so preflight requests and tiny clips never pollute the list.
    if (fromRequest && !contentType) return
    if (!mp4CaptureAllowed(contentType, totalBytes)) return
  }
  const size = Number(totalBytes) || 0
  const list = mediaByTab.get(tabId) || []
  const existing = list.find((entry) => entry.url === url)
  if (existing) {
    existing.kind = kind
    existing.at = Date.now()
    if (contentType) existing.contentType = String(contentType)
    if (size > 0) existing.size = size
  } else {
    list.unshift({
      url,
      kind,
      contentType: contentType ? String(contentType) : '',
      size,
      at: Date.now()
    })
    if (list.length > MAX_MEDIA_PER_TAB) list.length = MAX_MEDIA_PER_TAB
    bumpStat('streamCount', 1)
  }
  mediaByTab.set(tabId, list)
  persistMedia()
}

function mediaForTab(tabId) {
  if (!Number.isInteger(tabId)) return []
  return (mediaByTab.get(tabId) || []).slice()
}

function bestMediaForTab(tabId) {
  const list = mediaForTab(tabId)
  return (
    list.find((entry) => /master|manifest|index/i.test(entry.url)) ||
    list[0] ||
    null
  )
}

function safeMediaFileName(title) {
  return String(title || '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 160)
}

async function sendMedia(entry, tab, title) {
  if (!entry) return { ok: false, error: t('notifNoStreams') }
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 180)
  const fileStem = safeMediaFileName(cleanTitle)
  const pageUrl = tab && validUrl(tab.url) ? tab.url : ''
  // On a course page the capture becomes a native LMS task; everywhere else
  // the existing yt-dlp media flow is unchanged.
  const lms = lmsCaptureRequest(pageUrl, entry)
  let cookies = ''
  let cookieJar
  if (settings.sendCookies) {
    const pageCookies = pageUrl ? await cookieHeader(pageUrl) : ''
    const streamCookies = await cookieHeader(entry.url)
    cookies = [pageCookies, streamCookies].filter(Boolean).join('; ')
    if (pageUrl && isYouTubeUrl(pageUrl)) {
      const jar = await youtubeCookieJar()
      if (jar.length) cookieJar = jar
    }
  }
  const result = await addDownload({
    url: entry.url,
    referrer: pageUrl,
    media: true,
    title: cleanTitle,
    fileName: fileStem ? fileStem + '.mp4' : '',
    cookies,
    cookieJar: cookieJar && cookieJar.length ? cookieJar : undefined,
    lms: lms || undefined
  })
  feedback(result, cleanTitle || entry.url)
  return result
}

async function addDownload(input) {
  const url = String(input.url || '').trim()
  if (!validUrl(url)) return { ok: false, error: t('invalidUrl') }
  if (!(await ensureConnected(2000))) return { ok: false, error: t('errOffline') }
  let cookieJar =
    settings.sendCookies && Array.isArray(input.cookieJar) && input.cookieJar.length
      ? input.cookieJar
      : undefined
  if (settings.sendCookies && !cookieJar && isYouTubeUrl(url)) {
    const fetched = await youtubeCookieJar()
    if (fetched.length) cookieJar = fetched
  }
  const cookies = !settings.sendCookies
    ? ''
    : input.cookies === undefined
      ? cookieJar
        ? ''
        : await cookieHeader(url)
      : input.cookies
  const result = await request({
    type: 'add',
    url,
    fileName: input.fileName || '',
    title: input.title || '',
    media: input.media === true,
    referrer: input.referrer || '',
    cookies: cookies || '',
    cookieJar: cookieJar || [],
    userAgent: navigator.userAgent,
    ...(input.lms ? { lms: input.lms } : {})
  })
  if (result.ok) bumpStat('sentCount', 1)
  return result
}

async function addBatch(urls, referrer) {
  const unique = [...new Set((urls || []).filter(validUrl))].slice(0, MAX_BATCH)
  if (!unique.length) return { ok: false, error: t('noLinks') }
  if (!(await ensureConnected(2000))) return { ok: false, error: t('errOffline') }
  let youtubeJarPromise = null
  const items = await Promise.all(
    unique.map(async (url) => {
      if (!settings.sendCookies) return { url, cookies: '' }
      if (isYouTubeUrl(url)) {
        youtubeJarPromise = youtubeJarPromise || youtubeCookieJar()
        const jar = await youtubeJarPromise
        if (jar.length) return { url, cookies: '', cookieJar: jar }
      }
      return { url, cookies: await cookieHeader(url) }
    })
  )
  const result = await request(
    {
      type: 'addBatch',
      items,
      referrer: referrer || '',
      userAgent: navigator.userAgent
    },
    20000
  )
  if (result.ok) {
    const count = Number(result.added) || unique.length
    bumpStat('batchCount', 1)
    bumpStat('sentCount', count)
  }
  return result
}

function feedback(result, name) {
  if (result.ok) {
    flashBadge('✓', '#2f5fd0', settings.badgeFeedback)
    if (settings.notifications) {
      notify(t('notifSentTitle'), t('notifSent', [name || t('added')]))
    }
    return
  }
  flashBadge('!', '#c81e3f', settings.badgeFeedback)
  if (settings.notifications) {
    notify(t('notifFailedTitle'), result.error || t('notifFailed'))
  }
}

async function sendWithFeedback(url, referrer) {
  const result = await addDownload({ url, referrer })
  feedback(result, result.name || url)
  return result
}

async function sendBatchWithFeedback(urls, referrer) {
  const unique = [...new Set((urls || []).filter(validUrl))].slice(0, MAX_BATCH)
  if (!unique.length) {
    if (settings.notifications) notify(t('notifFailedTitle'), t('notifNoLinks'))
    return { ok: false, error: t('noLinks') }
  }
  const result = await addBatch(unique, referrer)
  if (result.ok) {
    flashBadge('✓', '#2f5fd0', settings.badgeFeedback)
    if (settings.notifications) {
      notify(t('notifSentTitle'), t('notifBatch', [String(result.added || unique.length)]))
    }
  } else {
    feedback(result)
  }
  return result
}

async function sendCurrentPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab || !tab.url || !validUrl(tab.url)) {
    feedback({ ok: false, error: t('invalidUrl') })
    return { ok: false, error: t('invalidUrl') }
  }
  const result = await addDownload({ url: tab.url, referrer: tab.url })
  feedback(result, tab.title || tab.url)
  return result
}

async function collectLinks(tab) {
  if (!tab || !Number.isInteger(tab.id)) return []
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () =>
        Array.from(document.querySelectorAll('a[href]'))
          .map((anchor) => anchor.href)
          .filter((href) => /^https?:/i.test(href))
    })
    const all = []
    for (const entry of Array.isArray(results) ? results : []) {
      if (entry && Array.isArray(entry.result)) all.push(...entry.result)
    }
    return [...new Set(all)].slice(0, MAX_BATCH)
  } catch {
    return []
  }
}

/**
 * Collects the links covered by the current text selection. Selected link text
 * does not contain the destination URL, so the anchors that intersect the
 * selection range are read directly from the page.
 */
async function collectSelectedLinks(tab, frameId, fallbackText) {
  if (!tab || !tab.id) return parseUrls(fallbackText)
  try {
    const target = { tabId: tab.id }
    if (Number.isInteger(frameId)) target.frameIds = [frameId]
    const results = await chrome.scripting.executeScript({
      target,
      func: () => {
        // selection.js caches links on contextmenu, before Chrome can collapse
        // the selection. Prefer that cache, then re-read the live selection.
        const cached =
          typeof window.__pulseSelectedLinks === 'function'
            ? window.__pulseSelectedLinks()
            : []
        const collected = []
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed && selection.rangeCount) {
          const range = selection.getRangeAt(0)
          for (const anchor of document.querySelectorAll('a[href]')) {
            try {
              if (!range.intersectsNode(anchor)) continue
            } catch {
              continue
            }
            const href = anchor.href || ''
            if (/^https?:/i.test(href)) collected.push(href)
          }
          const text = selection.toString()
          const matches = text.match(/https?:\/\/[^\s<>"']+/gi) || []
          for (const match of matches) collected.push(match)
        }
        return { cached: Array.isArray(cached) ? cached : [], live: collected }
      }
    })
    const cached = []
    const live = []
    for (const entry of Array.isArray(results) ? results : []) {
      const value = entry && entry.result
      if (!value || typeof value !== 'object') continue
      if (Array.isArray(value.cached)) cached.push(...value.cached)
      if (Array.isArray(value.live)) live.push(...value.live)
    }
    const clean = (list) => {
      const seen = new Set()
      const urls = []
      for (const raw of list) {
        const url = String(raw || '').replace(/[),.;!?]+$/g, '')
        if (!validUrl(url) || seen.has(url)) continue
        seen.add(url)
        urls.push(url)
      }
      return urls
    }
    const selected = clean(cached.length ? cached : live)
    return selected.length ? selected.slice(0, MAX_BATCH) : parseUrls(fallbackText)
  } catch {
    return parseUrls(fallbackText)
  }
}

let menuChain = Promise.resolve()
let menuRebuildPending = false

function createMenus() {
  menuRebuildPending = true
  menuChain = menuChain.then(
    () =>
      new Promise((resolve) => {
        if (!menuRebuildPending) {
          resolve()
          return
        }
        menuRebuildPending = false
        chrome.contextMenus.removeAll(() => {
          void chrome.runtime.lastError
          if (!settings.contextMenu) {
            resolve()
            return
          }
          const items = [
            { id: 'pulse-link', title: t('menuLink'), contexts: ['link'] },
            { id: 'pulse-image', title: t('menuImage'), contexts: ['image'] },
            { id: 'pulse-media', title: t('menuMedia'), contexts: ['video', 'audio'] },
            { id: 'pulse-stream', title: t('menuStream'), contexts: ['page', 'video', 'audio', 'frame'] },
            { id: 'pulse-page', title: t('menuPage'), contexts: ['page'] },
            { id: 'pulse-selection', title: t('menuSelection'), contexts: ['selection'] },
            { id: 'pulse-all-links', title: t('menuAllLinks'), contexts: ['page', 'frame'] }
          ]
          for (const item of items) {
            try {
              chrome.contextMenus.create(item, () => void chrome.runtime.lastError)
            } catch {
              /* the menu may be recreated concurrently during startup */
            }
          }
          resolve()
        })
      })
  )
  return menuChain
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const referrer = info.pageUrl || (tab && tab.url) || ''
  if (info.menuItemId === 'pulse-link' && info.linkUrl) {
    void collectSelectedLinks(tab, info.frameId, info.selectionText).then((urls) => {
      const unique = [...new Set(urls.filter(validUrl))]
      if (unique.length > 1) return sendBatchWithFeedback(unique, referrer)
      return sendWithFeedback(info.linkUrl, referrer)
    })
    return
  }
  if ((info.menuItemId === 'pulse-image' || info.menuItemId === 'pulse-media') && info.srcUrl) {
    void sendWithFeedback(info.srcUrl, referrer)
    return
  }
  if (info.menuItemId === 'pulse-stream') {
    void mediaReady.then(() => {
      const entry = bestMediaForTab(tab && tab.id)
      if (!entry) {
        feedback({ ok: false, error: t('notifNoStreams') })
        return
      }
      void sendMedia(entry, tab, (tab && tab.title) || '')
    })
    return
  }
  if (info.menuItemId === 'pulse-page' && referrer) {
    void sendWithFeedback(referrer, referrer)
    return
  }
  if (info.menuItemId === 'pulse-selection') {
    void collectSelectedLinks(tab, info.frameId, info.selectionText).then((urls) =>
      sendBatchWithFeedback(urls, referrer)
    )
    return
  }
  if (info.menuItemId === 'pulse-all-links') {
    void collectLinks(tab).then((urls) => sendBatchWithFeedback(urls, referrer))
  }
})

chrome.commands.onCommand.addListener((command) => {
  if (command === 'send-page') void sendCurrentPage()
})

// Manifest capture runs at the event-page/service-worker top level so streams
// are captured even when the popup has never been opened. Narrowing resource
// types avoids waking the listener for images, stylesheets, scripts, and fonts.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => rememberMedia(details.tabId, details.url, '', 0, true),
  { urls: ['<all_urls>'], types: STREAM_REQUEST_TYPES }
)

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!settings.captureStreams) return
    const headers = details.responseHeaders || []
    const contentType = headers.find(
      (header) => String(header.name || '').toLowerCase() === 'content-type'
    )
    const value = contentType && contentType.value ? contentType.value.split(';')[0].trim() : ''
    const length = headers.find(
      (header) => String(header.name || '').toLowerCase() === 'content-length'
    )
    const totalBytes = length && Number(length.value) > 0 ? Number(length.value) : 0
    if (value || totalBytes) rememberMedia(details.tabId, details.url, value, totalBytes, false)
  },
  { urls: ['<all_urls>'], types: STREAM_REQUEST_TYPES },
  ['responseHeaders']
)

chrome.tabs.onRemoved.addListener((tabId) => {
  mediaByTab.delete(tabId)
  persistMedia()
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    mediaByTab.delete(tabId)
    persistMedia()
  }
})

chrome.downloads.onCreated.addListener((item) => {
  void (async () => {
    if (!shouldTakeOver(item, chrome.runtime.id, TAKEOVER_MAX_AGE_MS)) return
    if (!settings.takeover) return
    if (!item.url || !validUrl(item.url)) return

    const fileName = item.filename ? item.filename.split(/[\\/]/).pop() : ''
    if (shouldIgnoreByRules(item.url, fileName, item.totalBytes || item.fileSize || 0, settings)) {
      return
    }

    const now = Date.now()
    pruneSkipOnce(now)
    const skippedAt = skipOnce.get(item.url)
    if (skippedAt && now - skippedAt < SKIP_ONCE_TTL_MS) {
      skipOnce.delete(item.url)
      return
    }
    if (!(await ensureConnected(2500))) return

    try {
      await chrome.downloads.cancel(item.id)
    } catch {
      /* the download may have finished already */
    }
    try {
      await chrome.downloads.erase({ id: item.id })
    } catch {
      /* ignore */
    }

    const youtubeTask = isYouTubeUrl(item.url)
    const result = await addDownload({
      url: item.url,
      fileName,
      referrer: item.referrer || '',
      cookies: youtubeTask || !settings.sendCookies ? undefined : await cookieHeader(item.url)
    })

    if (result.ok) {
      bumpStat('takenOverCount', 1)
      flashBadge('✓', '#2f5fd0', settings.badgeFeedback)
      return
    }

    skipOnce.set(item.url, Date.now())
    try {
      await chrome.downloads.download({ url: item.url, conflictAction: 'uniquify' })
    } catch {
      /* ignore */
    }
    if (settings.notifications) notify(t('notifFailedTitle'), result.error || t('notifFailed'))
  })()
})

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return

  if (message.type === 'pulse:get-state') {
    sendResponse({
      connected,
      port: state.port,
      appVersion: state.appVersion,
      active: state.active,
      speed: state.speed,
      tasks: state.tasks,
      settings,
      stats
    })
    return true
  }

  if (message.type === 'pulse:refresh') {
    void (async () => {
      if (!connected) await ensureConnected(2500)
      const next = await refreshStatus()
      sendResponse({
        connected,
        port: next.port,
        appVersion: next.appVersion,
        active: next.active,
        speed: next.speed,
        tasks: next.tasks,
        settings,
        stats
      })
    })()
    return true
  }

  if (message.type === 'pulse:add') {
    void addDownload({ url: message.url, referrer: message.referrer || '' }).then(sendResponse)
    return true
  }

  if (message.type === 'pulse:get-media') {
    void mediaReady.then(() =>
      sendResponse({ ok: true, media: mediaForTab(Number(message.tabId)) })
    )
    return true
  }

  if (message.type === 'pulse:clear-media') {
    const tabId = Number(message.tabId)
    if (Number.isInteger(tabId) && tabId >= 0) {
      mediaByTab.delete(tabId)
    } else {
      mediaByTab.clear()
    }
    persistMedia()
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'pulse:send-media') {
    void mediaReady
      .then(async () => {
        const tabId = Number(message.tabId)
        const entry = mediaForTab(tabId).find((item) => item.url === message.url) || null
        let tab = null
        try {
          tab = await chrome.tabs.get(tabId)
        } catch {
          /* the tab may have closed */
        }
        const result = await sendMedia(entry, tab, message.title || (tab && tab.title) || '')
        sendResponse(result)
      })
      .catch(() => {
        sendResponse({ ok: false, error: t('notifFailed') })
      })
    return true
  }

  if (message.type === 'pulse:send-page') {
    void sendCurrentPage().then(sendResponse)
    return true
  }

  if (message.type === 'pulse:show') {
    void request({ type: 'show' }).then(sendResponse)
    return true
  }

  if (message.type === 'pulse:get-browser-info') {
    void (async () => {
      if (BROWSER_NAME === 'firefox' && typeof browser.runtime.getBrowserInfo === 'function') {
        try {
          const info = await browser.runtime.getBrowserInfo()
          sendResponse({
            ok: true,
            isFirefox: true,
            name: String(info.name || 'Firefox'),
            vendor: String(info.vendor || 'Mozilla'),
            version: String(info.version || ''),
            buildID: String(info.buildID || ''),
            addonId: chrome.runtime.id
          })
          return
        } catch {
          /* fall through to generic info */
        }
      }
      sendResponse({
        ok: true,
        isFirefox: BROWSER_NAME === 'firefox',
        name: BROWSER_NAME === 'firefox' ? 'Firefox' : 'Chrome',
        vendor: '',
        version: '',
        buildID: '',
        addonId: chrome.runtime.id
      })
    })()
    return true
  }

  if (message.type === 'pulse:test') {
    void (async () => {
      const started = Date.now()
      if (!connected && !(await ensureConnected(2500))) {
        sendResponse({ ok: false, error: t('errOffline') })
        return
      }
      const res = await request({ type: 'ping' })
      sendResponse(res.ok ? { ...res, latencyMs: Math.max(1, Date.now() - started) } : res)
    })()
    return true
  }

  if (message.type === 'pulse:get-stats') {
    sendResponse({ ok: true, stats })
    return true
  }

  if (message.type === 'pulse:reset-stats') {
    stats = { ...DEFAULT_STATS }
    void storageSet({ pulseStats: { ...stats } })
    sendResponse({ ok: true, stats })
    return true
  }

  if (message.type === 'pulse:set-takeover') {
    settings.takeover = !!message.value
    void storageSet({ takeover: settings.takeover })
    sendResponse({ ok: true, settings })
    return true
  }

  if (message.type === 'pulse:save-settings') {
    const prevContextMenu = settings.contextMenu
    const prevCaptureStreams = settings.captureStreams
    settings = normalizeSettings({ ...settings, ...(message.settings || {}) })
    void storageSet(settings)
    if (settings.contextMenu !== prevContextMenu) createMenus()
    if (!settings.captureStreams && prevCaptureStreams) {
      mediaByTab.clear()
      persistMedia()
    }
    sendResponse({ ok: true, settings })
    return true
  }

  if (message.type === 'pulse:reset-settings') {
    const prevContextMenu = settings.contextMenu
    settings = normalizeSettings(DEFAULT_SETTINGS)
    void storageSet(settings)
    if (settings.contextMenu !== prevContextMenu) createMenus()
    sendResponse({ ok: true, settings })
    return true
  }
})

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  const patch = {}
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (changes[key]) patch[key] = changes[key].newValue
  }
  if (Object.keys(patch).length) {
    const prevContextMenu = settings.contextMenu
    settings = normalizeSettings({ ...settings, ...patch })
    if (settings.contextMenu !== prevContextMenu) createMenus()
  }
  if (changes.pulseStats && changes.pulseStats.newValue) {
    stats = { ...DEFAULT_STATS, ...changes.pulseStats.newValue }
  }
})

chrome.runtime.onInstalled.addListener((details) => {
  createMenus()
  connect()
  if (details.reason === 'install') {
    void chrome.runtime.openOptionsPage()
  }
})

chrome.runtime.onStartup.addListener(() => {
  createMenus()
  connect()
})

chrome.alarms.create('pulse-reconnect', { periodInMinutes: 1 })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'pulse-reconnect' && !connected) connect()
})

void storageGet({ ...DEFAULT_SETTINGS, pulseStats: { ...DEFAULT_STATS } }).then((loaded) => {
  settings = normalizeSettings(loaded)
  if (loaded.pulseStats && typeof loaded.pulseStats === 'object') {
    stats = { ...DEFAULT_STATS, ...loaded.pulseStats }
  }
  createMenus()
  connect()
})
