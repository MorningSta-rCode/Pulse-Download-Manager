import type { LmsPageInfo } from '../../shared/urls.js'
import { isVideoPlatformUrl, lmsPageInfo, manifestKind } from '../../shared/urls.js'
import { magnetSummary, safeUrl, type MagnetSummary } from './redact.js'

export type McpUrlClassification =
  | { kind: 'magnet'; magnet: MagnetSummary }
  | { kind: 'lms'; url: string; page: LmsPageInfo }
  | { kind: 'manifest'; url: string; manifest: 'hls' | 'dash' }
  | { kind: 'video'; url: string }
  | { kind: 'direct'; url: string }

const FTP_MESSAGE = 'FTP and FTPS links are not supported over MCP. Use Pulse directly.'
const CREDENTIALS_MESSAGE = 'URLs with embedded credentials are not accepted.'

export function classifyMcpUrl(raw: string): McpUrlClassification {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) throw new Error('URL is required.')

  if (/^magnet:/i.test(value)) {
    const summary = magnetSummary(value)
    if (!summary) throw new Error('This magnet link is not valid.')
    return { kind: 'magnet', magnet: summary }
  }

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('This does not look like a valid URL.')
  }

  if (url.protocol === 'ftp:' || url.protocol === 'ftps:') {
    throw new Error(FTP_MESSAGE)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme: ${url.protocol}`)
  }
  if (url.username || url.password) {
    throw new Error(CREDENTIALS_MESSAGE)
  }

  const safe = safeUrl(value)
  const page = lmsPageInfo(value)
  if (page) return { kind: 'lms', url: safe, page }

  const manifest = manifestKind(value)
  if (manifest) return { kind: 'manifest', url: safe, manifest }

  if (isVideoPlatformUrl(value)) return { kind: 'video', url: safe }

  return { kind: 'direct', url: safe }
}
