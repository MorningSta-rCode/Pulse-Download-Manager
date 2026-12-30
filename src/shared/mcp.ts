/** Shared limits and formatting for the local MCP server. */

export const DEFAULT_MCP_PORT = 47831
export const MCP_MIN_PORT = 1024
export const MCP_MAX_PORT = 65535
export const MCP_PORT_ERROR = 'MCP port must be a whole number between 1024 and 65535.'

const MCP_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

export function isValidMcpPort(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MCP_MIN_PORT &&
    value <= MCP_MAX_PORT
  )
}

export function normalizeMcpPort(value: unknown): number {
  return isValidMcpPort(value) ? value : DEFAULT_MCP_PORT
}

export function isValidMcpToken(value: unknown): value is string {
  return typeof value === 'string' && MCP_TOKEN_PATTERN.test(value)
}

export function mcpEndpoint(port: number): string {
  return `http://127.0.0.1:${port}/mcp`
}
