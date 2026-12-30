import { isLmsPageUrl } from '../../shared/urls.js'

export interface LmsCaptureMeta {
  pageUrl: string
  host: string
  streamUrl: string
  manifest: 'hls' | 'mp4'
}

function cleanHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || raw.length > 4096) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.toString()
  } catch {
    return null
  }
}

function manifestFor(streamUrl: string, declared: unknown): 'hls' | 'mp4' | null {
  if (declared === 'mp4') return 'mp4'
  if (declared === 'hls') return 'hls'
  if (declared === 'dash') return null
  if (/\.mp4(?:[?#]|$)/i.test(streamUrl)) return 'mp4'
  if (/\.m3u8(?:[?#]|$)/i.test(streamUrl)) return 'hls'
  if (/\.mpd(?:[?#]|$)/i.test(streamUrl)) return null
  // Token-style stream URLs without an extension are treated as HLS, the
  // dominant shape for protected course video. DASH is never accepted.
  return 'hls'
}

/**
 * Validate the LMS capture metadata an extension sends with a captured
 * stream. The page must be a recognized course video page, the stream must be
 * a valid http(s) URL, and only HLS or MP4 manifests are accepted; anything
 * else returns null so the bridge can reject the request safely.
 */
export function cleanLmsCaptureMeta(raw: unknown): LmsCaptureMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const pageUrl = cleanHttpUrl(value.pageUrl)
  if (!pageUrl || !isLmsPageUrl(pageUrl)) return null
  const streamUrl = cleanHttpUrl(value.streamUrl)
  if (!streamUrl) return null
  const manifest = manifestFor(streamUrl, value.manifest)
  if (!manifest) return null
  let host = ''
  try {
    host = new URL(pageUrl).hostname.toLowerCase()
  } catch {
    return null
  }
  const declaredHost =
    typeof value.host === 'string' ? value.host.trim().toLowerCase().slice(0, 253) : ''
  if (declaredHost && declaredHost !== host) return null
  return { pageUrl, host, streamUrl, manifest }
}