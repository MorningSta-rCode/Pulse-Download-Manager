import type { Settings } from '../../shared/types.js'
import { MCP_PORT_ERROR, isValidMcpPort, isValidMcpToken, normalizeMcpPort } from '../../shared/mcp.js'
import { generateMcpToken } from './tokens.js'

type McpSettings = Pick<Settings, 'mcpEnabled' | 'mcpPort' | 'mcpToken' | 'mcpAllowDeleteFiles'>

export function normalizeMcpSettings(input: Partial<McpSettings>): McpSettings {
  return {
    mcpEnabled: input.mcpEnabled === true,
    mcpPort: normalizeMcpPort(input.mcpPort),
    mcpToken: isValidMcpToken(input.mcpToken) ? input.mcpToken : generateMcpToken(),
    mcpAllowDeleteFiles: input.mcpAllowDeleteFiles === true
  }
}

export function validateMcpSettingsPatch(patch: Partial<Settings>): void {
  if (patch.mcpPort !== undefined && !isValidMcpPort(patch.mcpPort)) {
    throw new Error(MCP_PORT_ERROR)
  }
  if (patch.mcpToken !== undefined && !isValidMcpToken(patch.mcpToken)) {
    throw new Error('MCP token is not valid.')
  }
}
