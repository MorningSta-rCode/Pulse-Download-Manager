import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server'
import { tokensMatch } from './tokens.js'
import { createPulseMcpServer, type McpToolContext } from './tools.js'

export const MAX_MCP_BODY_BYTES = 1024 * 1024

export interface McpHttpServerOptions extends McpToolContext {
  onError?: (message: string) => void
}

const ALLOWED_METHODS = new Set(['POST', 'GET', 'DELETE'])
const GENERIC_ERROR_MESSAGE = 'MCP request failed.'
const LINGER_DRAIN_LIMIT_BYTES = MAX_MCP_BODY_BYTES * 2
const LINGER_DRAIN_TIMEOUT_MS = 1000
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload too large')
    this.name = 'PayloadTooLargeError'
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false

    const cleanup = (): void => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const finish = (error: Error | null, body?: Buffer): void => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(body ?? Buffer.alloc(0))
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buffer.length
      if (total > limit) {
        req.pause()
        finish(new PayloadTooLargeError())
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => finish(null, Buffer.concat(chunks))
    const onError = (error: Error): void => finish(error)
    const onAborted = (): void => finish(new Error('Request aborted'))

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}

function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else {
      headers.set(name, value)
    }
  }
  return headers
}

export class McpHttpServer {
  private readonly context: McpToolContext
  private readonly requestedPort: number
  private readonly onError?: (message: string) => void
  private server: Server | null = null
  private handler: McpHttpHandler | null = null
  private boundPort: number | null = null
  private boundAddr: string | null = null
  private readonly sockets = new Set<Socket>()

  constructor(options: McpHttpServerOptions & { port: number }) {
    this.requestedPort = options.port
    this.onError = options.onError
    this.context = {
      manager: options.manager,
      get appInfo() {
        return options.appInfo
      },
      browserStatus: () => options.browserStatus(),
      mcpStatus: () => options.mcpStatus()
    }
  }

  get port(): number {
    return this.boundPort ?? this.requestedPort
  }

  get boundAddress(): string | null {
    return this.boundAddr
  }

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}/mcp`
  }

  async start(): Promise<void> {
    if (this.server) return
    const handler = createMcpHandler(
      () => createPulseMcpServer(this.context),
      {
        legacy: 'stateless',
        maxRequestBodySize: MAX_MCP_BODY_BYTES,
        logger: { debug() {}, warn() {} },
        onerror: (error) => this.reportError(error)
      }
    )
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((error) => {
        this.reportError(error)
        if (!res.headersSent) {
          this.sendText(res, 500, 'Internal server error', { close: true })
        } else if (!res.destroyed) {
          res.destroy()
        }
      })
    })
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    server.on('clientError', (_error, socket) => {
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      }
    })
    this.handler = handler
    this.server = server
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = (): void => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(this.requestedPort, '127.0.0.1')
      })
    } catch (error) {
      this.server = null
      this.handler = null
      this.boundPort = null
      this.boundAddr = null
      for (const socket of this.sockets) socket.destroy()
      this.sockets.clear()
      try {
        await handler.close()
      } catch {
        // Ignore cleanup errors after a failed bind.
      }
      try {
        server.close()
      } catch {
        // Ignore cleanup errors after a failed bind.
      }
      throw error
    }
    const address = server.address()
    if (address && typeof address === 'object') {
      this.boundPort = address.port
      this.boundAddr = address.address
    }
    server.on('error', (error) => this.reportError(error))
  }

  async stop(): Promise<void> {
    const server = this.server
    const handler = this.handler
    this.server = null
    this.handler = null
    this.boundPort = null
    this.boundAddr = null
    const sockets = [...this.sockets]
    this.sockets.clear()
    if (server) {
      await new Promise<void>((resolve) => {
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          resolve()
        }
        try {
          server.close(() => done())
        } catch {
          done()
        }
        for (const socket of sockets) socket.destroy()
        if (typeof server.closeAllConnections === 'function') {
          try {
            server.closeAllConnections()
          } catch {
            // Ignore already closed connections.
          }
        }
      })
    }
    if (handler) {
      try {
        await handler.close()
      } catch {
        // Ignore handler shutdown errors.
      }
    }
  }

  private reportError(error: unknown): void {
    void error
    this.onError?.(GENERIC_ERROR_MESSAGE)
  }

  private sendText(
    res: ServerResponse,
    status: number,
    text: string,
    options: { authenticate?: boolean; close?: boolean } = {}
  ): void {
    if (res.writableEnded || res.destroyed) return
    res.statusCode = status
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Content-Length', String(Buffer.byteLength(text)))
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (options.authenticate) res.setHeader('WWW-Authenticate', 'Bearer')
    if (options.close) res.setHeader('Connection', 'close')
    res.end(text)
  }

  private sendTooLarge(req: IncomingMessage, res: ServerResponse): void {
    if (res.writableEnded || res.destroyed) {
      req.resume()
      return
    }
    const text = 'Payload too large'
    res.statusCode = 413
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Content-Length', String(Buffer.byteLength(text)))
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Connection', 'close')
    res.write(text)

    // Discard a bounded remainder so closing the socket does not reset the
    // connection before the client reads the 413 response.
    let drained = 0
    let finished = false
    let timer: NodeJS.Timeout | undefined
    const finish = (destroy: boolean): void => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('close', onEnd)
      req.off('error', onEnd)
      if (!res.writableEnded && !res.destroyed) res.end()
      if (destroy) req.socket?.destroy()
    }
    const onData = (chunk: Buffer | string): void => {
      drained += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
      if (drained > LINGER_DRAIN_LIMIT_BYTES) {
        req.pause()
        finish(true)
      }
    }
    const onEnd = (): void => finish(false)
    timer = setTimeout(() => finish(true), LINGER_DRAIN_TIMEOUT_MS)
    timer.unref()
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('close', onEnd)
    req.once('error', onEnd)
    req.resume()
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    let parsedUrl: URL
    try {
      parsedUrl = new URL(req.url ?? '', `http://127.0.0.1:${this.port}`)
    } catch {
      this.sendText(res, 404, 'Not found')
      return
    }
    if (parsedUrl.pathname !== '/mcp' || parsedUrl.search !== '') {
      this.sendText(res, 404, 'Not found')
      return
    }

    const method = req.method ?? ''
    if (!ALLOWED_METHODS.has(method)) {
      this.sendText(res, 405, 'Method not allowed')
      return
    }

    const port = this.boundPort ?? this.requestedPort
    if (req.headers.host !== `127.0.0.1:${port}`) {
      this.sendText(res, 403, 'Forbidden')
      return
    }

    if (req.headers.origin !== undefined) {
      if (req.headers.origin !== `http://127.0.0.1:${port}`) {
        this.sendText(res, 403, 'Forbidden')
        return
      }
    }

    const expectedToken = this.context.manager.settings().mcpToken
    const authHeader = req.headers.authorization
    const tokenMatch =
      typeof authHeader === 'string'
        ? /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(authHeader)
        : null
    if (!tokenMatch || !tokensMatch(tokenMatch[1], expectedToken)) {
      this.sendText(res, 401, 'Unauthorized', { authenticate: true })
      return
    }

    const declaredLength = req.headers['content-length']
    if (typeof declaredLength === 'string') {
      const length = Number(declaredLength)
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_MCP_BODY_BYTES) {
        this.sendTooLarge(req, res)
        return
      }
    }

    let body: Buffer | undefined
    if (method === 'POST') {
      try {
        body = await readBody(req, MAX_MCP_BODY_BYTES)
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          this.sendTooLarge(req, res)
          return
        }
        throw error
      }
    }

    const handler = this.handler
    if (!handler) {
      this.sendText(res, 500, 'Internal server error', { close: true })
      return
    }

    const abortController = new AbortController()
    res.once('close', () => abortController.abort())
    const headers = toHeaders(req)
    const init: RequestInit = {
      method,
      headers,
      signal: abortController.signal
    }
    if (method === 'POST') {
      const bytes = new Uint8Array(body ?? Buffer.alloc(0))
      init.body = bytes
    }
    const webRequest = new Request(`http://127.0.0.1:${port}/mcp`, init)
    const response = await handler.fetch(webRequest)

    if (response.status === 500) {
      try {
        await response.body?.cancel()
      } catch {
        // Ignore body cancellation errors on error responses.
      }
      this.sendText(res, 500, 'Internal server error', { close: true })
      return
    }

    res.statusCode = response.status
    response.headers.forEach((value, name) => {
      const lower = name.toLowerCase()
      if (lower.startsWith('access-control-')) return
      if (HOP_BY_HOP_HEADERS.has(lower)) return
      if (lower === 'cache-control' || lower === 'x-content-type-options') return
      try {
        res.setHeader(name, value)
      } catch {
        // Skip headers Node rejects.
      }
    })
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    if (!response.body) {
      if (!res.writableEnded && !res.destroyed) res.end()
      return
    }

    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        if (res.destroyed || res.writableEnded) {
          try {
            await reader.cancel()
          } catch {
            // Ignore cancellation after client disconnect.
          }
          break
        }
        if (!res.write(value)) await waitForDrainOrClose(res)
      }
    } catch (error) {
      if (!res.destroyed) throw error
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // Ignore release errors.
      }
      if (!res.writableEnded && !res.destroyed) res.end()
    }
  }
}
