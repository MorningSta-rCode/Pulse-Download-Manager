'use strict'

const readline = require('node:readline')
const process = require('node:process')

const STARTUP_ERROR =
  'Pulse MCP bridge: set a valid HTTP or HTTPS PULSE_MCP_URL and a non-empty PULSE_MCP_TOKEN.'

function startupFail() {
  process.stderr.write(STARTUP_ERROR + '\n')
  process.exit(1)
}

function readConfig() {
  const rawUrl = process.env.PULSE_MCP_URL
  const token = process.env.PULSE_MCP_TOKEN
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) startupFail()
  if (
    typeof token !== 'string' ||
    token.trim().length === 0 ||
    /[\r\n]/.test(token)
  ) {
    startupFail()
  }
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    startupFail()
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') startupFail()
  return { endpoint: rawUrl, token }
}

const config = readConfig()

let sessionId = ''
let protocolVersion = ''
let shuttingDown = false
let inputClosed = false
let exiting = false
let stdoutPending = 0
const pending = new Set()
const controllers = new Set()

function maybeExit() {
  if (!inputClosed || exiting) return
  if (pending.size > 0 || stdoutPending > 0) return
  exiting = true
  process.exitCode = 0
}

function writeMessage(message) {
  if (shuttingDown) return
  let text
  try {
    text = JSON.stringify(message) + '\n'
  } catch {
    return
  }
  stdoutPending += 1
  process.stdout.write(text, () => {
    stdoutPending -= 1
    maybeExit()
  })
}

function emitPayload(payload) {
  if (Array.isArray(payload)) {
    for (const item of payload) writeMessage(item)
    return
  }
  writeMessage(payload)
}

function sendError(id, message, code) {
  writeMessage({
    jsonrpc: '2.0',
    id,
    error: { code: typeof code === 'number' ? code : -32603, message }
  })
}

async function discardBody(response) {
  try {
    if (response.body) await response.body.cancel()
  } catch {
    // Ignore response body cancellation errors.
  }
}

function httpErrorMessage(status) {
  if (status === 401) return 'Unauthorized: check the Pulse MCP token.'
  return `MCP request failed with HTTP ${status}.`
}

async function consumeSse(response, requestId, hasId) {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []

  const dispatch = () => {
    if (dataLines.length === 0) return
    const data = dataLines.join('\n')
    dataLines = []
    if (data.trim().length === 0) return
    let payload
    try {
      payload = JSON.parse(data)
    } catch {
      if (hasId && !shuttingDown) sendError(requestId, 'Invalid MCP response.')
      return
    }
    emitPayload(payload)
  }

  const processLine = (line) => {
    if (line.length === 0) {
      dispatch()
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') dataLines.push(value)
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        let line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        processLine(line)
        index = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.length > 0) {
      let line = buffer
      if (line.endsWith('\r')) line = line.slice(0, -1)
      processLine(line)
    }
    dispatch()
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore reader release errors.
    }
  }
}

async function forward(message) {
  const isObject = typeof message === 'object' && message !== null
  const hasId =
    isObject &&
    !Array.isArray(message) &&
    Object.prototype.hasOwnProperty.call(message, 'id')
  const requestId = hasId ? message.id : undefined
  const controller = new AbortController()
  controllers.add(controller)
  try {
    const headers = {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    }
    if (sessionId) headers['Mcp-Session-Id'] = sessionId
    if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion

    const response = await fetch(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: controller.signal
    })

    const nextSession = response.headers.get('mcp-session-id')
    if (nextSession) sessionId = nextSession
    const nextProtocol = response.headers.get('mcp-protocol-version')
    if (nextProtocol) protocolVersion = nextProtocol

    if (!response.ok) {
      await discardBody(response)
      if (!shuttingDown && hasId) {
        sendError(requestId, httpErrorMessage(response.status))
      }
      return
    }

    if (response.status === 202) {
      await discardBody(response)
      return
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    if (contentType.includes('text/event-stream')) {
      await consumeSse(response, requestId, hasId)
      return
    }

    const text = await response.text()
    if (text.trim().length === 0) return
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      if (!shuttingDown && hasId) sendError(requestId, 'Invalid MCP response.')
      return
    }
    emitPayload(payload)
  } catch {
    if (!shuttingDown && hasId) {
      sendError(requestId, 'Pulse is not running, or MCP is disabled.')
    }
  } finally {
    controllers.delete(controller)
  }
}

function handleLine(rawLine) {
  const line = rawLine.trim()
  if (line.length === 0) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    sendError(null, 'Parse error', -32700)
    return
  }
  const task = forward(message)
  pending.add(task)
  const done = () => {
    pending.delete(task)
    maybeExit()
  }
  task.then(done, done)
}

const input = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
})

input.on('line', handleLine)
input.on('close', () => {
  inputClosed = true
  maybeExit()
})

function handleSignal() {
  shuttingDown = true
  exiting = true
  for (const controller of controllers) {
    try {
      controller.abort()
    } catch {
      // Ignore abort errors during shutdown.
    }
  }
  process.exit(0)
}

process.on('SIGINT', handleSignal)
process.on('SIGTERM', handleSignal)
