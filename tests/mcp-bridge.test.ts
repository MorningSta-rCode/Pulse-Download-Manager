import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { resolve } from 'node:path'
import {
  Client,
  LATEST_PROTOCOL_VERSION
} from '@modelcontextprotocol/client'
import {
  StdioClientTransport,
  getDefaultEnvironment
} from '@modelcontextprotocol/client/stdio'
import { McpHttpServer } from '../src/main/mcp/http.js'
import {
  FakeMcpManager,
  assertNoSentinels,
  makeToolContext
} from './mcp-helpers.js'

const BRIDGE_PATH = resolve(__dirname, '..', '..', 'resources', 'mcp', 'pulse-mcp.cjs')

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function bridgeEnv(url?: string, token?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.PULSE_MCP_URL
  delete env.PULSE_MCP_TOKEN
  if (url !== undefined) env.PULSE_MCP_URL = url
  if (token !== undefined) env.PULSE_MCP_TOKEN = token
  return env
}

interface BridgeExit {
  code: number | null
  signal: NodeJS.Signals | null
}

class Bridge {
  readonly child: ChildProcessWithoutNullStreams
  readonly lines: string[] = []
  readonly invalidLines: string[] = []
  readonly messages: unknown[] = []
  readonly exitInfo: Promise<BridgeExit>
  stdoutRaw = ''
  stderr = ''
  private buffered = ''
  private exited: BridgeExit | null = null

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [BRIDGE_PATH], {
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      this.stdoutRaw += chunk
      this.buffered += chunk
      const parts = this.buffered.split('\n')
      this.buffered = parts.pop() ?? ''
      for (const part of parts) this.acceptLine(part.replace(/\r$/, ''))
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk
    })
    this.exitInfo = new Promise((resolveExit) => {
      this.child.once('exit', (code, signal) => {
        if (this.buffered.length > 0) {
          this.acceptLine(this.buffered.replace(/\r$/, ''))
          this.buffered = ''
        }
        this.exited = { code, signal }
        resolveExit(this.exited)
      })
      this.child.once('error', () => {
        if (!this.exited) {
          this.exited = { code: null, signal: null }
          resolveExit(this.exited)
        }
      })
    })
  }

  get hasExited(): boolean {
    return this.exited !== null
  }

  private acceptLine(line: string): void {
    if (line.length === 0) return
    this.lines.push(line)
    try {
      this.messages.push(JSON.parse(line))
    } catch {
      this.invalidLines.push(line)
    }
  }

  send(message: unknown): void {
    this.sendRaw(`${JSON.stringify(message)}\n`)
  }

  sendRaw(text: string): void {
    this.child.stdin.write(text)
  }

  endInput(): void {
    this.child.stdin.end()
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (!this.hasExited) {
      try {
        this.child.kill(signal)
      } catch {
        // Process already exited.
      }
    }
  }

  async waitForMessage(
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs = 5000
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = this.messages.find((message) => {
        return (
          typeof message === 'object' &&
          message !== null &&
          predicate(message as Record<string, unknown>)
        )
      })
      if (found !== undefined) return found as Record<string, unknown>
      await delay(10)
    }
    throw new Error(
      `Timed out waiting for message. stdout=${JSON.stringify(this.stdoutRaw)} stderr=${JSON.stringify(this.stderr)}`
    )
  }

  async waitForExit(timeoutMs = 5000): Promise<BridgeExit> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for bridge exit. stderr=${JSON.stringify(this.stderr)}`
          )
        )
      }, timeoutMs)
    })
    try {
      return await Promise.race([this.exitInfo, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

async function startMcpServer(
  t: test.TestContext,
  manager: FakeMcpManager = new FakeMcpManager()
): Promise<{ server: McpHttpServer; manager: FakeMcpManager; token: string }> {
  const server = new McpHttpServer({
    ...makeToolContext(manager),
    manager,
    port: 0
  })
  await server.start()
  t.after(async () => {
    await server.stop()
  })
  return { server, manager, token: manager.settings().mcpToken }
}

interface FakeRequest {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  body: string
}

async function startFakeServer(
  t: test.TestContext,
  handler: (req: FakeRequest, res: http.ServerResponse) => void
): Promise<{ url: string; requests: FakeRequest[]; connections: Set<http.ServerResponse> }> {
  const requests: FakeRequest[] = []
  const connections = new Set<http.ServerResponse>()
  const server = http.createServer((req, res) => {
    connections.add(res)
    res.once('close', () => connections.delete(res))
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const info: FakeRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }
      requests.push(info)
      handler(info, res)
    })
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Fake server did not receive a TCP port')
  }
  const url = `http://127.0.0.1:${address.port}/mcp`
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  })
  return { url, requests, connections }
}

test('bridge forwards newline JSON-RPC through the real MCP server', async (t) => {
  const { server, token } = await startMcpServer(t)
  const bridge = new Bridge(bridgeEnv(server.endpoint, token))
  t.after(() => bridge.kill())

  bridge.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'pulse-bridge-raw-test', version: '1.0.0' }
    }
  })
  const init = await bridge.waitForMessage((m) => m.id === 1)
  const initResult = init.result as {
    serverInfo: { name: string }
  }
  assert.equal(initResult.serverInfo.name, 'Pulse')

  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const list = await bridge.waitForMessage((m) => m.id === 2)
  const listResult = list.result as { tools: Array<{ name: string }> }
  assert.equal(listResult.tools.length, 14)
  assert.equal(
    listResult.tools.some((tool) => tool.name === 'pulse_get_status'),
    true
  )

  bridge.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'pulse_get_status', arguments: { format: 'json' } }
  })
  const call = await bridge.waitForMessage((m) => m.id === 3)
  const callResult = call.result as {
    isError: boolean
    content: Array<{ type: string; text: string }>
  }
  assert.equal(callResult.isError, false)
  const text = callResult.content[0]?.text ?? ''
  const status = JSON.parse(text) as { app: { name: string } }
  assert.equal(status.app.name, 'Pulse')
  assertNoSentinels(text)

  bridge.endInput()
  const exit = await bridge.waitForExit()
  assert.equal(exit.code, 0)
  assert.equal(bridge.invalidLines.length, 0)
  assert.equal(bridge.stderr.trim(), '')
})

test('real MCP SDK stdio client calls a tool through the bridge', async (t) => {
  const { server, token } = await startMcpServer(t)
  const env: Record<string, string> = {
    ...getDefaultEnvironment(),
    PULSE_MCP_URL: server.endpoint,
    PULSE_MCP_TOKEN: token
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE_PATH],
    env,
    stderr: 'pipe'
  })
  const client = new Client({ name: 'pulse-bridge-sdk-test', version: '1.0.0' })
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await client.close()
  }
  t.after(close)

  await client.connect(transport)
  const listed = await client.listTools()
  assert.equal(listed.tools.length, 14)

  const result = await client.callTool({
    name: 'pulse_get_status',
    arguments: { format: 'json' }
  })
  assert.equal(result.isError, false)
  const first = result.content[0]
  assert.equal(first?.type, 'text')
  if (!first || first.type !== 'text') throw new Error('Expected text content')
  const parsed = JSON.parse(first.text) as { app: { name: string } }
  assert.equal(parsed.app.name, 'Pulse')
  assertNoSentinels(first.text)
  await close()
})

test('bridge joins SSE data lines, ignores keepalives and forwards session headers', async (t) => {
  const token = 'SENTINEL_MCP_TOKEN_bridge_sse_0123456789'
  let requestCount = 0
  const fake = await startFakeServer(t, (_req, res) => {
    requestCount += 1
    if (requestCount === 1) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'mcp-session-id': 'session-123',
        'mcp-protocol-version': '2025-06-18'
      })
      res.write(': keepalive\n\n')
      res.write('event: message\ndata: {"jsonrpc":"2.0","id":1,\n')
      res.write('data: "result":{"joined":true}}\n\n')
      res.write(': comment line\n\n')
      res.write(
        'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"second":true}}\n\n'
      )
      res.end()
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { ok: true } }))
    }
  })
  const bridge = new Bridge(bridgeEnv(fake.url, token))
  t.after(() => bridge.kill())

  bridge.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  const first = await bridge.waitForMessage((m) => m.id === 1)
  assert.deepEqual(first.result, { joined: true })
  const second = await bridge.waitForMessage((m) => m.id === 2)
  assert.deepEqual(second.result, { second: true })
  await delay(50)
  assert.equal(bridge.messages.length, 2)
  assert.equal(bridge.invalidLines.length, 0)

  bridge.send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })
  const third = await bridge.waitForMessage((m) => m.id === 3)
  assert.deepEqual(third.result, { ok: true })

  assert.equal(fake.requests.length, 2)
  const firstRequest = fake.requests[0]
  assert.equal(firstRequest.headers.authorization, `Bearer ${token}`)
  assert.equal(firstRequest.headers['content-type'], 'application/json')
  assert.equal(
    firstRequest.headers.accept,
    'application/json, text/event-stream'
  )
  const secondRequest = fake.requests[1]
  assert.equal(secondRequest.headers.authorization, `Bearer ${token}`)
  assert.equal(secondRequest.headers['mcp-session-id'], 'session-123')
  assert.equal(secondRequest.headers['mcp-protocol-version'], '2025-06-18')

  bridge.endInput()
  const exit = await bridge.waitForExit()
  assert.equal(exit.code, 0)
  assert.equal(bridge.lines.length, 3)
  assert.equal(bridge.invalidLines.length, 0)
  assert.equal(bridge.stderr.trim(), '')
})

test('bridge rejects missing or invalid connection environment', async (t) => {
  const cases = [
    bridgeEnv(undefined, 'token-value'),
    bridgeEnv('http://127.0.0.1:1/mcp', undefined),
    bridgeEnv('http://127.0.0.1:1/mcp', ''),
    bridgeEnv('ftp://127.0.0.1/mcp', 'token-value'),
    bridgeEnv('not a url', 'token-value')
  ]
  for (const env of cases) {
    const bridge = new Bridge(env)
    t.after(() => bridge.kill())
    const exit = await bridge.waitForExit()
    assert.equal(exit.code, 1)
    assert.equal(bridge.stdoutRaw, '')
    assert.equal(bridge.lines.length, 0)
    assert.equal(bridge.invalidLines.length, 0)
    const stderr = bridge.stderr.trim()
    assert.equal(stderr.length > 0, true)
    assert.equal(stderr.includes('\n'), false)
    assert.equal(stderr.includes('token-value'), false)
  }
})

test('bridge maps HTTP errors safely and suppresses notification errors', async (t) => {
  const token = 'SENTINEL_MCP_TOKEN_bridge_errors_0123456789'
  const serverBody = `upstream body ${token} SENTINEL_BRIDGE_BODY`
  const fake = await startFakeServer(t, (_req, res) => {
    res.writeHead(401, {
      'Content-Type': 'text/plain',
      'WWW-Authenticate': 'Bearer'
    })
    res.end(serverBody)
  })
  const bridge = new Bridge(bridgeEnv(fake.url, token))
  t.after(() => bridge.kill())

  bridge.send({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} })
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const first = await bridge.waitForMessage((m) => m.id === 7)
  const firstError = first.error as { code: number; message: string }
  assert.equal(firstError.message, 'Unauthorized: check the Pulse MCP token.')

  bridge.send({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} })
  await bridge.waitForMessage((m) => m.id === 8)
  await delay(50)
  assert.equal(bridge.messages.length, 2)
  assert.equal(bridge.invalidLines.length, 0)
  assert.equal(bridge.stdoutRaw.includes(token), false)
  assert.equal(bridge.stdoutRaw.includes('SENTINEL_BRIDGE_BODY'), false)
  assert.equal(bridge.stderr.includes(token), false)
  assert.equal(bridge.stderr.includes('SENTINEL_BRIDGE_BODY'), false)
  assert.equal(fake.requests.length, 3)

  bridge.endInput()
  const exit = await bridge.waitForExit()
  assert.equal(exit.code, 0)
})

test('bridge maps unexpected HTTP statuses to generic errors', async (t) => {
  const fake = await startFakeServer(t, (_req, res) => {
    res.writeHead(503, { 'Content-Type': 'text/plain' })
    res.end('SENTINEL_BRIDGE_BODY unavailable')
  })
  const bridge = new Bridge(bridgeEnv(fake.url, 'bridge-token'))
  t.after(() => bridge.kill())

  bridge.send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} })
  const reply = await bridge.waitForMessage((m) => m.id === 4)
  const error = reply.error as { code: number; message: string }
  assert.equal(error.message, 'MCP request failed with HTTP 503.')
  assert.equal(bridge.stdoutRaw.includes('SENTINEL_BRIDGE_BODY'), false)
  bridge.endInput()
  const exit = await bridge.waitForExit()
  assert.equal(exit.code, 0)
})

test('bridge reports an unreachable server as Pulse not running', async (t) => {
  const probe = http.createServer()
  await new Promise<void>((resolveListen, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => resolveListen())
  })
  const address = probe.address()
  if (!address || typeof address === 'string') {
    throw new Error('No port assigned')
  }
  const closedPort = address.port
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()))

  const bridge = new Bridge(
    bridgeEnv(`http://127.0.0.1:${closedPort}/mcp`, 'bridge-token')
  )
  t.after(() => bridge.kill())
  bridge.send({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} })
  const reply = await bridge.waitForMessage((m) => m.id === 5)
  const error = reply.error as { message: string }
  assert.equal(error.message, 'Pulse is not running, or MCP is disabled.')
  bridge.endInput()
  const exit = await bridge.waitForExit()
  assert.equal(exit.code, 0)
})

test('bridge returns a parse error for invalid JSON and keeps reading', async (t) => {
  const fake = await startFakeServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }))
  })
  const bridge = new Bridge(bridgeEnv(fake.url, 'bridge-token'))
  t.after(() => bridge.kill())

  bridge.sendRaw('{"jsonrpc":"2.0","id":\n')
  const parseError = await bridge.waitForMessage(
    (m) => m.id === null && typeof m.error === 'object' && m.error !== null
  )
  const error = parseError.error as { code: number; message: string }
  assert.equal(error.code, -32700)
  assert.equal(error.message, 'Parse error')
  assert.equal(parseError.jsonrpc, '2.0')

  bridge.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
  const reply = await bridge.waitForMessage((m) => m.id === 1)
  assert.deepEqual(reply.result, { ok: true })
  assert.equal(fake.requests.length, 1)
  assert.equal(bridge.invalidLines.length, 0)

  bridge.endInput()
  const exit = await bridge.waitForExit()
  assert.equal(exit.code, 0)
})

test('bridge waits for pending requests when stdin closes', async (t) => {
  let release: (() => void) | null = null
  const fake = await startFakeServer(t, (_req, res) => {
    release = () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { delayed: true } }))
    }
  })
  const bridge = new Bridge(bridgeEnv(fake.url, 'bridge-token'))
  t.after(() => bridge.kill())

  bridge.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
  const deadline = Date.now() + 5000
  while (fake.requests.length === 0 && Date.now() < deadline) await delay(10)
  assert.equal(fake.requests.length, 1)
  assert.equal(typeof release, 'function')

  bridge.endInput()
  await delay(100)
  assert.equal(bridge.hasExited, false)
  ;(release as unknown as () => void)()
  const reply = await bridge.waitForMessage((m) => m.id === 1)
  assert.deepEqual(reply.result, { delayed: true })
  const exit = await bridge.waitForExit()
  assert.equal(exit.code, 0)
  assert.equal(bridge.invalidLines.length, 0)
})

test('bridge aborts pending requests on SIGINT and SIGTERM', async (t) => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const fake = await startFakeServer(t, () => {
      // Keep the response open to simulate a pending request.
    })
    const bridge = new Bridge(bridgeEnv(fake.url, 'bridge-token'))
    t.after(() => bridge.kill())

    bridge.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
    const deadline = Date.now() + 5000
    while (fake.requests.length === 0 && Date.now() < deadline) await delay(10)
    assert.equal(fake.requests.length, 1, signal)

    bridge.kill(signal)
    await bridge.waitForExit(3000)
    assert.equal(bridge.hasExited, true)
    assert.equal(bridge.lines.length, 0, signal)
    assert.equal(bridge.invalidLines.length, 0, signal)
  }
})
