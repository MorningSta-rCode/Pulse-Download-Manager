import { join } from 'node:path'
import type { McpClientConfigs } from '../../shared/types.js'

export function buildMcpClientConfigs(
  endpoint: string,
  token: string,
  executablePath: string,
  bridgePath: string
): McpClientConfigs {
  const http = {
    mcpServers: {
      pulse: {
        type: 'http',
        url: endpoint,
        headers: { Authorization: `Bearer ${token}` }
      }
    }
  }
  const stdio = {
    mcpServers: {
      pulse: {
        command: executablePath,
        args: [bridgePath],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          PULSE_MCP_URL: endpoint,
          PULSE_MCP_TOKEN: token
        }
      }
    }
  }
  return {
    http: JSON.stringify(http, null, 2),
    stdio: JSON.stringify(stdio, null, 2)
  }
}

export function resolveMcpBridgePath(
  packaged: boolean,
  resourcesPath: string,
  appPath: string
): string {
  if (packaged) return join(resourcesPath, 'mcp', 'pulse-mcp.cjs')
  return join(appPath, 'resources', 'mcp', 'pulse-mcp.cjs')
}
