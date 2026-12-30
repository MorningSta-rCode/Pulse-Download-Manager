import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  Client,
  StreamableHTTPClientTransport
} from '@modelcontextprotocol/client'
import {
  MAX_MCP_BODY_BYTES,
  McpHttpServer,
  type McpHttpServerOptions
} from '../src/main/mcp/http.js'
import {
  FakeMcpManager,
  assertNoSentinels,
  makeSettings,
  makeToolContext
} from './mcp-helpers.js'

const VALID_TOKEN = makeSettings().mcpToken
const TOOLS_LIST_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/list',
  params: {}
})
const PROBE_CALL_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: {
    name: 'pulse_probe_url',
    arguments: { url: 'https://files.example.test/a', format: 'json' }
  }
})

interface RawResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

interface RawRequestOptions {
  method?: string
  path?: string
  headers?: http.OutgoingHttpHeaders
  body?: string | Buffer
}

function rawRequest(port: number, options: RawRequestOptions = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false
    let sawResponse = false
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'POST',
        path: options.path ?? '/mcp',
        headers: options.headers
      },
      (res) => {
        sawResponse = true
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          if (settled) return
          settled = true
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
        res.on('error', (error) => {
          if (settled || sawResponse) return
          settled = true
          reject(error)
        })
      }
    )
    req.on('error', (error) => {
      if (settled || sawResponse) return
      settled = true
      reject(error)
    })
    if (options.body !== undefined) req.end(options.body)
    else req.end()
  })
}

function assertCommonHeaders(response: RawResponse): void {
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  for (const name of Object.keys(response.headers)) {
    assert.equal(
      name.toLowerCase().startsWith('access-control-'),
      false,
      `unexpected CORS header: ${name}`
    )
  }
}

function baseHeaders(port: number, token = VALID_TOKEN): http.OutgoingHttpHeaders {
  return {
    Host: `127.0.0.1:${port}`,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  }
}

async function startServer(
  t: test.TestContext,
  overrides: Partial<McpHttpServerOptions> = {}
): Promise<{ server: McpHttpServer; manager: FakeMcpManager }> {
  const manager = overrides.manager instanceof FakeMcpManager
    ? overrides.manager
    : new FakeMcpManager()
  const options: McpHttpServerOptions & { port: number } = {
    ...makeToolContext(manager),
    ...overrides,
    manager,
    port: 0
  }
  const server = new McpHttpServer(options)
  await server.start()
  t.after(async () => {
    await server.stop()
  })
  return { server, manager }
}

test('MCP HTTP server binds locally and serves a real MCP client', async (t) => {
  const { server, manager } = await startServer(t)
  assert.equal(server.port > 0, true)
  assert.equal(server.boundAddress, '127.0.0.1')
  assert.equal(server.endpoint, `http://127.0.0.1:${server.port}/mcp`)
  assert.equal(server.endpoint.endsWith('/mcp'), true)

  const token = manager.settings().mcpToken
  const transport = new StreamableHTTPClientTransport(new URL(server.endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  })
  const client = new Client({ name: 'pulse-mcp-test', version: '1.0.0' })
  await client.connect(transport)
  try {
    const listed = await client.listTools()
    assert.equal(listed.tools.length, 14)
    assert.equal(
      listed.tools.some((tool) => tool.name === 'pulse_add_download'),
      true
    )

    const result = await client.callTool({
      name: 'pulse_get_status',
      arguments: { format: 'json' }
    })
    assert.equal(result.isError, false)
    const first = result.content[0]
    assert.equal(first?.type, 'text')
    if (!first || first.type !== 'text') throw new Error('expected text content')
    const parsed = JSON.parse(first.text)
    assert.equal(parsed.app.name, 'Pulse')
    assert.equal(parsed.mcp.running, true)
    assertNoSentinels(first.text)
  } finally {
    await client.close()
  }
})

test('MCP HTTP server rejects missing and wrong bearer tokens without CORS', async (t) => {
  const { server, manager } = await startServer(t)
  const port = server.port
  const token = manager.settings().mcpToken
  const headers = baseHeaders(port, token)
  delete headers.Authorization

  const missing = await rawRequest(port, {
    headers,
    body: TOOLS_LIST_BODY
  })
  assert.equal(missing.status, 401)
  assert.equal(missing.body, 'Unauthorized')
  assert.equal(missing.headers['www-authenticate'], 'Bearer')
  assertCommonHeaders(missing)

  const wrongSecret = 'WRONG_TOKEN_SENTINEL_abcdefghijklmnopqrstuvwxyz'
  const wrong = await rawRequest(port, {
    headers: { ...headers, Authorization: `Bearer ${wrongSecret}` },
    body: TOOLS_LIST_BODY
  })
  assert.equal(wrong.status, 401)
  assert.equal(wrong.body, 'Unauthorized')
  assert.equal(wrong.headers['www-authenticate'], 'Bearer')
  assert.equal(wrong.body.includes(wrongSecret), false)
  for (const value of Object.values(wrong.headers)) {
    assert.equal(String(value).includes(wrongSecret), false)
  }
  assertCommonHeaders(wrong)

  const lower = await rawRequest(port, {
    headers: { ...headers, Authorization: `bearer ${token}` },
    body: TOOLS_LIST_BODY
  })
  assert.equal(lower.status, 200)
  assertCommonHeaders(lower)
})

test('MCP HTTP server enforces Host and Origin before authorization', async (t) => {
  const { server, manager } = await startServer(t)
  const port = server.port
  const headers = baseHeaders(port, manager.settings().mcpToken)

  const badHost = await rawRequest(port, {
    headers: { ...headers, Host: `localhost:${port}` },
    body: TOOLS_LIST_BODY
  })
  assert.equal(badHost.status, 403)
  assertCommonHeaders(badHost)

  const unauthenticatedHeaders = baseHeaders(port)
  delete unauthenticatedHeaders.Authorization
  const badHostNoAuth = await rawRequest(port, {
    headers: { ...unauthenticatedHeaders, Host: `evil.example:${port}` },
    body: TOOLS_LIST_BODY
  })
  assert.equal(badHostNoAuth.status, 403)
  assertCommonHeaders(badHostNoAuth)

  const goodNoOrigin = await rawRequest(port, {
    headers,
    body: TOOLS_LIST_BODY
  })
  assert.equal(goodNoOrigin.status, 200)
  assertCommonHeaders(goodNoOrigin)

  const goodOrigin = await rawRequest(port, {
    headers: { ...headers, Origin: `http://127.0.0.1:${port}` },
    body: TOOLS_LIST_BODY
  })
  assert.equal(goodOrigin.status, 200)
  assertCommonHeaders(goodOrigin)

  const deniedOrigins = [
    'null',
    `http://localhost:${port}`,
    `https://127.0.0.1:${port}`,
    `http://127.0.0.1:${port + 1}`,
    'http://evil.example'
  ]
  for (const origin of deniedOrigins) {
    const response = await rawRequest(port, {
      headers: { ...headers, Origin: origin },
      body: TOOLS_LIST_BODY
    })
    assert.equal(response.status, 403, origin)
    assertCommonHeaders(response)
  }

  const badOriginNoAuth = await rawRequest(port, {
    headers: { ...unauthenticatedHeaders, Origin: 'null' },
    body: TOOLS_LIST_BODY
  })
  assert.equal(badOriginNoAuth.status, 403)
  assertCommonHeaders(badOriginNoAuth)
})

test('MCP HTTP server enforces paths, methods and response headers', async (t) => {
  const { server, manager } = await startServer(t)
  const port = server.port
  const headers = baseHeaders(port, manager.settings().mcpToken)

  const otherPath = await rawRequest(port, {
    method: 'POST',
    path: '/other',
    headers,
    body: TOOLS_LIST_BODY
  })
  assert.equal(otherPath.status, 404)
  assertCommonHeaders(otherPath)

  const otherPathBadMethod = await rawRequest(port, {
    method: 'DELETE',
    path: '/other?x=1',
    headers: { Host: 'bad', Authorization: 'Bearer bad' }
  })
  assert.equal(otherPathBadMethod.status, 404)
  assertCommonHeaders(otherPathBadMethod)

  for (const method of ['OPTIONS', 'PUT', 'PATCH', 'HEAD']) {
    const response = await rawRequest(port, {
      method,
      path: '/mcp',
      headers: { Host: `127.0.0.1:${port}` }
    })
    assert.equal(response.status, 405, method)
    assertCommonHeaders(response)
  }

  const preflight = await rawRequest(port, {
    method: 'OPTIONS',
    path: '/mcp',
    headers: {
      ...headers,
      Origin: `http://127.0.0.1:${port}`,
      'Access-Control-Request-Method': 'POST'
    }
  })
  assert.equal(preflight.status, 405)
  assertCommonHeaders(preflight)
  assert.equal(preflight.headers['access-control-allow-origin'], undefined)
  assert.equal(preflight.headers['access-control-allow-methods'], undefined)
})

test('MCP HTTP server rejects declared and streamed oversized bodies', async (t) => {
  const { server, manager } = await startServer(t)
  const port = server.port
  const headers = baseHeaders(port, manager.settings().mcpToken)
  const oversized = PROBE_CALL_BODY + ' '.repeat(MAX_MCP_BODY_BYTES + 16)

  const declared = await rawRequest(port, {
    headers: { ...headers, 'Content-Length': String(Buffer.byteLength(oversized)) },
    body: oversized
  })
  assert.equal(declared.status, 413)
  assertCommonHeaders(declared)
  assert.equal(manager.probeCalls.length, 0)

  const streamed = await rawRequest(port, {
    headers: { ...headers, 'Transfer-Encoding': 'chunked' },
    body: oversized
  })
  assert.equal(streamed.status, 413)
  assertCommonHeaders(streamed)
  assert.equal(manager.probeCalls.length, 0)
})

test('MCP HTTP server validates in order before checking body size', async (t) => {
  const { server, manager } = await startServer(t)
  const port = server.port
  const oversized = PROBE_CALL_BODY + ' '.repeat(MAX_MCP_BODY_BYTES + 16)
  const oversizedHeaders = {
    'Content-Length': String(Buffer.byteLength(oversized)),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  }

  const unknownPath = await rawRequest(port, {
    method: 'OPTIONS',
    path: '/unknown',
    headers: { Host: 'bad', Origin: 'null' }
  })
  assert.equal(unknownPath.status, 404)
  assertCommonHeaders(unknownPath)

  const badMethod = await rawRequest(port, {
    method: 'OPTIONS',
    path: '/mcp',
    headers: { Host: 'bad', Origin: 'null' }
  })
  assert.equal(badMethod.status, 405)
  assertCommonHeaders(badMethod)

  const badHost = await rawRequest(port, {
    path: '/mcp',
    headers: { ...oversizedHeaders, Host: `localhost:${port}` },
    body: oversized
  })
  assert.equal(badHost.status, 403)
  assertCommonHeaders(badHost)

  const badOrigin = await rawRequest(port, {
    path: '/mcp',
    headers: {
      ...oversizedHeaders,
      Host: `127.0.0.1:${port}`,
      Origin: 'null'
    },
    body: oversized
  })
  assert.equal(badOrigin.status, 403)
  assertCommonHeaders(badOrigin)

  const unauthenticated = await rawRequest(port, {
    path: '/mcp',
    headers: { ...oversizedHeaders, Host: `127.0.0.1:${port}` },
    body: oversized
  })
  assert.equal(unauthenticated.status, 401)
  assert.equal(unauthenticated.headers['www-authenticate'], 'Bearer')
  assertCommonHeaders(unauthenticated)
  assert.equal(manager.probeCalls.length, 0)
})

test('MCP HTTP server sanitizes invalid protocol traffic and handler errors', async (t) => {
  const { server, manager } = await startServer(t)
  const port = server.port
  const headers = baseHeaders(port, manager.settings().mcpToken)

  const invalid = await rawRequest(port, {
    headers,
    body: '{"jsonrpc":"2.0","id":'
  })
  assert.equal(invalid.status === 400 || invalid.status === 200, true)
  assertCommonHeaders(invalid)
  assertNoSentinels(invalid.body)
  assert.equal(invalid.body.includes('SyntaxError'), false)
  assert.equal(invalid.body.includes('at '), false)
  assert.equal(invalid.body.length < 1000, true)

  const unknown = await rawRequest(port, {
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'unknown/method'
    })
  })
  assert.equal(unknown.status === 400 || unknown.status === 200, true)
  assertCommonHeaders(unknown)
  assertNoSentinels(unknown.body)
  assert.equal(unknown.body.includes('at '), false)

  const crashErrors: string[] = []
  const crashManager = new FakeMcpManager()
  const crashOptions: McpHttpServerOptions & { port: number } = {
    manager: crashManager,
    appInfo: { name: 'Pulse', version: '1.0.0', platform: 'win32' },
    browserStatus: () => ({ enabled: false, running: false }),
    mcpStatus: () => ({ running: true }),
    onError: (message) => crashErrors.push(message),
    port: 0
  }
  Object.defineProperty(crashOptions, 'appInfo', {
    get() {
      throw new Error(
        'SENTINEL_MCP_TOKEN crash https://secret.example.test/path?token=SENTINEL_MCP_TOKEN'
      )
    }
  })
  const crashing = new McpHttpServer(crashOptions)
  await crashing.start()
  t.after(async () => {
    await crashing.stop()
  })
  try {
    const crash = await rawRequest(crashing.port, {
      headers: baseHeaders(crashing.port, crashManager.settings().mcpToken),
      body: TOOLS_LIST_BODY
    })
    assert.equal(crash.status, 500)
    assertCommonHeaders(crash)
    assertNoSentinels(crash.body)
    assert.equal(crash.body.includes('secret.example.test'), false)
    assert.equal(crash.body.includes('at '), false)
    assert.equal(crashErrors.length > 0, true)
    for (const message of crashErrors) {
      assertNoSentinels(message)
      assert.equal(message.includes('secret.example.test'), false)
    }
  } finally {
    await crashing.stop()
  }
})

test('MCP HTTP server stop releases the port for immediate reuse', async () => {
  const manager = new FakeMcpManager()
  const first = new McpHttpServer({
    ...makeToolContext(manager),
    port: 0
  })
  await first.start()
  const port = first.port
  assert.equal(first.boundAddress, '127.0.0.1')
  await first.stop()
  assert.equal(first.boundAddress, null)

  const second = new McpHttpServer({
    ...makeToolContext(manager),
    port
  })
  await second.start()
  try {
    assert.equal(second.boundAddress, '127.0.0.1')
    assert.equal(second.port, port)
    assert.equal(second.endpoint, `http://127.0.0.1:${port}/mcp`)
  } finally {
    await second.stop()
  }
})
