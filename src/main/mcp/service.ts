import { mcpEndpoint } from '../../shared/mcp.js'
import type { McpClientConfigs, McpStatus, Settings } from '../../shared/types.js'
import { buildMcpClientConfigs } from './config.js'
import { McpHttpServer } from './http.js'
import type { McpManager } from './manager.js'

export interface McpServiceDeps {
  manager: McpManager
  getSettings: () => Settings
  appInfo: { name: string; version: string; platform: string }
  browserStatus: () => { enabled: boolean; running: boolean }
  getExecutablePath: () => string
  getBridgePath: () => string
  onError?: (message: string) => void
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === code
  )
}

function bindErrorMessage(error: unknown, port: number): string {
  if (isErrnoCode(error, 'EADDRINUSE')) return `Port ${port} is already in use.`
  if (isErrnoCode(error, 'EACCES')) {
    return `Permission was denied to listen on port ${port}.`
  }
  return 'Could not start the MCP server.'
}

export class McpService {
  private readonly deps: McpServiceDeps
  private settings: Settings
  private server: McpHttpServer | null = null
  private active: { port: number; token: string } | null = null
  private bindError: string | undefined
  private chain: Promise<void> = Promise.resolve()

  constructor(deps: McpServiceDeps) {
    this.deps = deps
    this.settings = deps.getSettings()
  }

  status(): McpStatus {
    const settings = this.settings
    const status: McpStatus = {
      enabled: settings.mcpEnabled,
      running: this.server !== null && this.active !== null,
      port: settings.mcpPort,
      endpoint: mcpEndpoint(settings.mcpPort)
    }
    if (this.bindError !== undefined) status.error = this.bindError
    return status
  }

  configs(): McpClientConfigs {
    const settings = this.settings
    return buildMcpClientConfigs(
      mcpEndpoint(settings.mcpPort),
      settings.mcpToken,
      this.deps.getExecutablePath(),
      this.deps.getBridgePath()
    )
  }

  onSettings(settings: Settings): Promise<void> {
    const run = this.chain.then(() => this.apply(settings))
    this.chain = run.catch(() => undefined)
    return run
  }

  async stop(): Promise<void> {
    const run = this.chain.then(async () => {
      await this.stopServer()
      this.bindError = undefined
    })
    this.chain = run.catch(() => undefined)
    await run
  }

  private async apply(settings: Settings): Promise<void> {
    this.settings = settings
    if (!settings.mcpEnabled) {
      await this.stopServer()
      this.bindError = undefined
      return
    }
    const active = this.active
    if (
      this.server &&
      active &&
      active.port === settings.mcpPort &&
      active.token === settings.mcpToken
    ) {
      return
    }
    await this.stopServer()
    await this.startServer(settings)
  }

  private async startServer(settings: Settings): Promise<void> {
    const port = settings.mcpPort
    const server = new McpHttpServer({
      manager: this.deps.manager,
      appInfo: this.deps.appInfo,
      browserStatus: this.deps.browserStatus,
      mcpStatus: () => ({ running: this.server !== null }),
      onError: () => this.reportError(),
      port
    })
    try {
      await server.start()
    } catch (error) {
      try {
        await server.stop()
      } catch {
        // Ignore cleanup errors after a failed bind.
      }
      this.bindError = bindErrorMessage(error, port)
      this.reportError()
      return
    }
    this.server = server
    this.active = { port, token: settings.mcpToken }
    this.bindError = undefined
  }

  private async stopServer(): Promise<void> {
    const server = this.server
    this.server = null
    this.active = null
    if (!server) return
    try {
      await server.stop()
    } catch {
      this.reportError()
    }
  }

  private reportError(): void {
    this.deps.onError?.('MCP service error.')
  }
}
