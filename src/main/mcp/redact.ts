import type {
  DownloadTask,
  FtpMeta,
  LmsProbeResult,
  LmsTaskMeta,
  ProbeResult,
  TorrentMeta,
  YoutubeMeta,
  YoutubeProbe
} from '../../shared/types.js'

export interface McpTaskSummary {
  id: string
  kind: DownloadTask['kind']
  name: string
  status: DownloadTask['status']
  progress: number
  size: number
  downloaded: number
  speed: number
  eta: number
  queueId: string
  priority: number
  createdAt: number
  updatedAt: number
  completedAt?: number
  scheduledAt?: number
  error?: string
  linkExpired?: boolean
  syncNeedsFreshLink?: boolean
  queuedForLater?: boolean
  heldByQueue?: boolean
}

export interface McpYoutubeTask {
  title: string
  uploader?: string
  duration?: number
  extractor?: string
  quality?: string
  formatId?: string
  audioOnly?: boolean
  audioFormat?: 'm4a' | 'mp3'
  subtitles?: boolean
  videoId?: string
  vod?: boolean
  manifest?: 'hls' | 'dash'
}

export interface McpTorrentFile {
  name: string
  length: number
  downloaded: number
  selected: boolean
}

export interface McpTorrentTask {
  infoHash: string
  peers: number
  seeds: number
  uploadSpeed: number
  uploaded: number
  ratio: number
  sequential: boolean
  seeding: boolean
  selectedFiles: number
  fileCount: number
  files: McpTorrentFile[]
}

export interface McpFtpTask {
  host: string
  port: number
  secure: boolean
  remotePath: string
  direction: FtpMeta['direction']
  remoteSize?: number
}

export interface McpLmsTask {
  profileId: string
  host: string
  resourceId?: string
  quality?: string
  qualityLabel?: string
  manifest?: 'hls' | 'mp4'
  captured?: boolean
  capturedAt?: number
  pageUrl: string
}

export interface McpPodcastTask {
  showTitle: string
  episodeTitle: string
  publisher?: string
  publishedAt?: string
  duration?: number
}

export interface McpTaskDetail extends McpTaskSummary {
  fileName: string
  dir: string
  filePath?: string
  category?: string
  url: string
  connections: number
  maxConnections: number
  networkCount: number
  resumable: boolean
  youtube?: McpYoutubeTask
  torrent?: McpTorrentTask
  ftp?: McpFtpTask
  lms?: McpLmsTask
  podcast?: McpPodcastTask
}

export interface McpHttpProbe {
  kind: 'http'
  url: string
  fileName: string
  size: number
  resumable: boolean
  contentType?: string
}

export interface McpYoutubeFormat {
  id: string
  label: string
  selector: string
  height: number
  ext: string
  audioOnly: boolean
  vcodec?: string
  acodec?: string
  filesize?: number
  tbr?: number
  fps?: number
  note?: string
}

export interface McpYoutubeProbe {
  kind: 'video' | 'manifest'
  url: string
  title: string
  uploader?: string
  duration?: number
  extractor?: string
  isPlaylist: boolean
  playlistCount?: number
  vod: boolean
  manifest?: 'hls' | 'dash'
  formats: McpYoutubeFormat[]
}

export interface McpLmsProbe {
  kind: 'lms'
  status: LmsProbeResult['status']
  profileId?: string
  profileName?: string
  host?: string
  resourceId?: string
  title?: string
  pageUrl?: string
  qualities?: Array<{ id: string; label: string }>
  defaultQuality?: string
  usedSavedAccount?: boolean
  reason?: string
  message?: string
  nextStep?: string
}

export interface McpMagnetProbe {
  kind: 'torrent'
  infoHash: string
  displayName: string
}

export interface MagnetSummary {
  infoHash: string
  displayName: string
}

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'ftp:'])
const SENSITIVE_KEY =
  '(?:api[\\s_-]?key|access[\\s_-]?key|refresh[\\s_-]?key|session[\\s_-]?id|set-cookie|authorization|proxy-authorization|cookie|access[\\s_-]?token|refresh[\\s_-]?token|auth[\\s_-]?token|password|passwd|secret|signature|session|token|sig|key)'
const URL_PATTERN = /\b(?:https?|ftps?):\/\/[^\s"'<>]+/gi
const MAGNET_PATTERN = /magnet:\?[^\s"'<>]+/gi
const HEADER_PATTERN = /\b(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const KEY_VALUE_PATTERN = new RegExp(
  `(["']?)\\b(${SENSITIVE_KEY})\\b\\1(\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s&;,\\r\\n]+)`,
  'gi'
)

/** Returns a URL with only scheme, host and path for HTTP, HTTPS and FTP. */
export function safeUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return ''
  }
  if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) return ''
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
}

function replaceUrlMatch(match: string): string {
  let end = match.length
  while (end > 0 && '.,;:!?)]}'.includes(match[end - 1])) end--
  const candidate = match.slice(0, end)
  const tail = match.slice(end)
  return `${safeUrl(candidate) || '[link]'}${tail}`
}

/** Removes credentials, signed query strings and other secrets from free text. */
export function redactText(value: unknown, maxLength = 2000): string {
  if (value === null || value === undefined) return ''
  let text = String(value)
  text = text.replace(MAGNET_PATTERN, '[torrent link]')
  text = text.replace(URL_PATTERN, replaceUrlMatch)
  text = text.replace(HEADER_PATTERN, '$1: [redacted]')
  text = text.replace(BEARER_PATTERN, '$1 [redacted]')
  text = text.replace(KEY_VALUE_PATTERN, '$1$2$1$3[redacted]')
  if (Number.isFinite(maxLength) && maxLength >= 0 && text.length > maxLength) {
    text = text.slice(0, maxLength)
  }
  return text
}

/** Converts an unknown error into a safe single-line message. */
export function redactError(error: unknown): string {
  let raw = ''
  if (error instanceof Error) {
    raw = error.message
  } else if (typeof error === 'string') {
    raw = error
  } else if (
    error &&
    typeof error === 'object' &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    raw = (error as { message: string }).message
  }
  const text = raw ? redactText(raw) : ''
  return text.trim() ? text : 'Unknown error'
}

/** Extracts safe metadata from a magnet URI without trackers or the raw URI. */
export function magnetSummary(raw: string): MagnetSummary | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!/^magnet:\?/i.test(trimmed)) return null
  let params: URLSearchParams
  try {
    params = new URL(trimmed).searchParams
  } catch {
    return null
  }
  const xt = params.getAll('xt').find((value) => /^urn:btih:/i.test(value)) || ''
  const match = /^urn:btih:([A-Za-z0-9]+)$/i.exec(xt.trim())
  if (!match) return null
  const infoHash = match[1]
  if (!/^(?:[0-9a-fA-F]{40}|[A-Z2-7a-z]{32})$/.test(infoHash)) return null
  const displayName = redactText(params.get('dn') || '', 200)
  return { infoHash, displayName: displayName || infoHash }
}

function projectYoutubeTask(meta: YoutubeMeta): McpYoutubeTask {
  return {
    title: redactText(meta.title),
    ...(meta.uploader !== undefined ? { uploader: redactText(meta.uploader) } : {}),
    ...(meta.duration !== undefined ? { duration: meta.duration } : {}),
    ...(meta.extractor !== undefined ? { extractor: redactText(meta.extractor) } : {}),
    ...(meta.quality !== undefined ? { quality: redactText(meta.quality) } : {}),
    ...(meta.formatId !== undefined ? { formatId: redactText(meta.formatId) } : {}),
    ...(meta.audioOnly !== undefined ? { audioOnly: meta.audioOnly } : {}),
    ...(meta.audioFormat !== undefined ? { audioFormat: meta.audioFormat } : {}),
    ...(meta.subtitles !== undefined ? { subtitles: meta.subtitles } : {}),
    ...(meta.videoId !== undefined ? { videoId: redactText(meta.videoId) } : {}),
    ...(meta.vod !== undefined ? { vod: meta.vod } : {}),
    ...(meta.manifest !== undefined ? { manifest: meta.manifest } : {})
  }
}

function projectTorrentTask(meta: TorrentMeta): McpTorrentTask {
  const files: McpTorrentFile[] = meta.files.map((file) => ({
    name: redactText(file.name),
    length: file.length,
    downloaded: file.downloaded,
    selected: file.selected
  }))
  return {
    infoHash: meta.infoHash,
    peers: meta.peers,
    seeds: meta.seeds,
    uploadSpeed: meta.uploadSpeed,
    uploaded: meta.uploaded,
    ratio: meta.ratio,
    sequential: meta.sequential,
    seeding: meta.seeding,
    selectedFiles: files.filter((file) => file.selected).length,
    fileCount: files.length,
    files
  }
}

function projectFtpTask(meta: FtpMeta): McpFtpTask {
  return {
    host: redactText(meta.host),
    port: meta.port,
    secure: meta.secure,
    remotePath: redactText(meta.remotePath),
    direction: meta.direction,
    ...(meta.remoteSize !== undefined ? { remoteSize: meta.remoteSize } : {})
  }
}

function projectLmsTask(meta: LmsTaskMeta): McpLmsTask {
  return {
    profileId: redactText(meta.profileId),
    host: redactText(meta.host),
    ...(meta.resourceId !== undefined ? { resourceId: redactText(meta.resourceId) } : {}),
    ...(meta.quality !== undefined ? { quality: redactText(meta.quality) } : {}),
    ...(meta.qualityLabel !== undefined ? { qualityLabel: redactText(meta.qualityLabel) } : {}),
    ...(meta.manifest !== undefined ? { manifest: meta.manifest } : {}),
    ...(meta.captured !== undefined ? { captured: meta.captured } : {}),
    ...(meta.capturedAt !== undefined ? { capturedAt: meta.capturedAt } : {}),
    pageUrl: safeUrl(meta.pageUrl)
  }
}

function projectPodcastTask(meta: NonNullable<DownloadTask['podcast']>): McpPodcastTask {
  return {
    showTitle: redactText(meta.showTitle),
    episodeTitle: redactText(meta.episodeTitle),
    ...(meta.publisher !== undefined ? { publisher: redactText(meta.publisher) } : {}),
    ...(meta.publishedAt !== undefined ? { publishedAt: redactText(meta.publishedAt) } : {}),
    ...(meta.duration !== undefined ? { duration: meta.duration } : {})
  }
}

export function projectTaskSummary(task: DownloadTask): McpTaskSummary {
  let progress = 0
  if (task.status === 'completed') {
    progress = 1
  } else if (task.size > 0) {
    progress = Math.max(0, Math.min(1, task.downloaded / task.size))
  }
  return {
    id: task.id,
    kind: task.kind,
    name: redactText(task.name),
    status: task.status,
    progress,
    size: task.size,
    downloaded: task.downloaded,
    speed: task.speed,
    eta: task.eta,
    queueId: task.queueId,
    priority: task.priority ?? 0,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
    ...(task.scheduledAt !== undefined ? { scheduledAt: task.scheduledAt } : {}),
    ...(task.error !== undefined ? { error: redactText(task.error) } : {}),
    ...(task.linkExpired !== undefined ? { linkExpired: task.linkExpired } : {}),
    ...(task.syncNeedsFreshLink !== undefined ? { syncNeedsFreshLink: task.syncNeedsFreshLink } : {}),
    ...(task.queuedForLater !== undefined ? { queuedForLater: task.queuedForLater } : {}),
    ...(task.heldByQueue !== undefined ? { heldByQueue: task.heldByQueue } : {})
  }
}

export function projectTaskDetail(task: DownloadTask): McpTaskDetail {
  return {
    ...projectTaskSummary(task),
    fileName: task.fileName,
    dir: task.dir,
    ...(task.filePath !== undefined ? { filePath: task.filePath } : {}),
    ...(task.category !== undefined ? { category: task.category } : {}),
    url: safeUrl(task.url),
    connections: task.connections,
    maxConnections: task.maxConnections ?? 0,
    networkCount: task.networkCount ?? 0,
    resumable: task.resumable ?? false,
    ...(task.youtube ? { youtube: projectYoutubeTask(task.youtube) } : {}),
    ...(task.torrent ? { torrent: projectTorrentTask(task.torrent) } : {}),
    ...(task.ftp ? { ftp: projectFtpTask(task.ftp) } : {}),
    ...(task.lms ? { lms: projectLmsTask(task.lms) } : {}),
    ...(task.podcast ? { podcast: projectPodcastTask(task.podcast) } : {})
  }
}

export function projectHttpProbe(result: ProbeResult): McpHttpProbe {
  return {
    kind: 'http',
    url: safeUrl(result.url),
    fileName: redactText(result.fileName),
    size: result.size,
    resumable: result.resumable,
    ...(result.contentType !== undefined ? { contentType: redactText(result.contentType) } : {})
  }
}

export function projectYoutubeProbe(
  probe: YoutubeProbe,
  kind: 'video' | 'manifest' = probe.vod || probe.manifest ? 'manifest' : 'video'
): McpYoutubeProbe {
  return {
    kind,
    url: safeUrl(probe.url),
    title: redactText(probe.title),
    ...(probe.uploader !== undefined ? { uploader: redactText(probe.uploader) } : {}),
    ...(probe.duration !== undefined ? { duration: probe.duration } : {}),
    ...(probe.extractor !== undefined ? { extractor: redactText(probe.extractor) } : {}),
    isPlaylist: probe.isPlaylist,
    ...(probe.playlistCount !== undefined ? { playlistCount: probe.playlistCount } : {}),
    vod: probe.vod === true,
    ...(probe.manifest !== undefined ? { manifest: probe.manifest } : {}),
    formats: probe.formats.map((format) => ({
      id: redactText(format.id),
      label: redactText(format.label),
      selector: redactText(format.selector),
      height: format.height,
      ext: redactText(format.ext),
      audioOnly: format.audioOnly === true,
      ...(format.vcodec !== undefined ? { vcodec: redactText(format.vcodec) } : {}),
      ...(format.acodec !== undefined ? { acodec: redactText(format.acodec) } : {}),
      ...(format.filesize !== undefined ? { filesize: format.filesize } : {}),
      ...(format.tbr !== undefined ? { tbr: format.tbr } : {}),
      ...(format.fps !== undefined ? { fps: format.fps } : {}),
      ...(format.note !== undefined ? { note: redactText(format.note) } : {})
    }))
  }
}

export function projectLmsProbe(result: LmsProbeResult): McpLmsProbe {
  if (result.status === 'ready') {
    return {
      kind: 'lms',
      status: 'ready',
      profileId: redactText(result.profileId),
      profileName: redactText(result.profileName),
      host: redactText(result.host),
      resourceId: redactText(result.resourceId),
      title: redactText(result.title),
      pageUrl: safeUrl(result.pageUrl),
      qualities: result.qualities.map((quality) => ({
        id: redactText(quality.id),
        label: redactText(quality.label)
      })),
      defaultQuality: redactText(result.defaultQuality),
      usedSavedAccount: result.usedSavedAccount
    }
  }
  if (result.status === 'auth-required') {
    return {
      kind: 'lms',
      status: 'auth-required',
      profileId: redactText(result.profileId),
      profileName: redactText(result.profileName),
      host: redactText(result.host),
      reason: result.reason,
      message: redactText(result.message),
      nextStep: 'Open Settings > Accounts in Pulse to add or check the course account, then try again.'
    }
  }
  if (result.status === 'capture-required') {
    return {
      kind: 'lms',
      status: 'capture-required',
      ...(result.profileId !== undefined ? { profileId: redactText(result.profileId) } : {}),
      host: redactText(result.host),
      pageUrl: safeUrl(result.pageUrl),
      message: redactText(result.message),
      nextStep:
        'Play the lesson in your browser with the Pulse browser extension installed, capture the stream, then try again.'
    }
  }
  return {
    kind: 'lms',
    status: 'error',
    host: redactText(result.host),
    message: redactText(result.message)
  }
}

export function projectMagnetProbe(raw: string): McpMagnetProbe | null {
  const summary = magnetSummary(raw)
  if (!summary) return null
  return { kind: 'torrent', infoHash: summary.infoHash, displayName: summary.displayName }
}
