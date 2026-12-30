import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { DEFAULT_QUEUE_ID, resolveQueueId } from '../../shared/queues.js'
import type {
  AddDownloadInput,
  DownloadQueue,
  DownloadTask,
  TaskKind,
  TaskStatus
} from '../../shared/types.js'
import { classifyMcpUrl } from './classify.js'
import { formatJson, markdownTable, paginate } from './format.js'
import type { McpManager } from './manager.js'
import {
  projectHttpProbe,
  projectLmsProbe,
  projectTaskDetail,
  projectTaskSummary,
  projectYoutubeProbe,
  redactError,
  redactText,
  type McpHttpProbe,
  type McpLmsProbe,
  type McpMagnetProbe,
  type McpTaskDetail,
  type McpTaskSummary,
  type McpYoutubeFormat,
  type McpYoutubeProbe
} from './redact.js'
import { aggregateUsage } from './usage.js'

export interface McpToolContext {
  manager: McpManager
  appInfo: { name: string; version: string; platform: string }
  browserStatus: () => { enabled: boolean; running: boolean }
  mcpStatus: () => { running: boolean }
}

export interface McpToolCallResult {
  text: string
  isError: boolean
}

export interface McpToolService {
  names: string[]
  call(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>
}

interface StatusCounts extends Record<TaskStatus, number> {}

interface StatusOutput {
  app: { name: string; version: string; platform: string }
  counts: StatusCounts
  totals: { downloaded: number; active: number; queued: number; completed: number }
  speeds: { down: number; up: number }
  tools: { ytdlp: boolean; ffmpeg: boolean }
  browser: { enabled: boolean; running: boolean }
  mcp: { running: boolean; allowDeleteFiles: boolean }
}

interface QueueSummary extends DownloadQueue {
  taskCount: number
  activeTaskCount: number
}

type Format = 'markdown' | 'json'

const STATUSES: TaskStatus[] = [
  'queued',
  'scheduled',
  'connecting',
  'downloading',
  'paused',
  'verifying',
  'completed',
  'error',
  'canceled'
]

const KINDS: TaskKind[] = ['http', 'youtube', 'podcast', 'torrent', 'ftp', 'lms']

const ACTIVE_STATUSES = new Set<TaskStatus>(['connecting', 'downloading', 'verifying'])
const DAY_MS = 24 * 60 * 60 * 1000

const formatField = z.enum(['markdown', 'json']).default('markdown')
const limitField = z.number().int().min(1).max(100).default(20)
const offsetField = z.number().int().min(0).default(0)

const statusSchema = z.object({ format: formatField })

const listDownloadsSchema = z.object({
  status: z.enum(STATUSES as [TaskStatus, ...TaskStatus[]]).optional(),
  kind: z.enum(KINDS as [TaskKind, ...TaskKind[]]).optional(),
  queueId: z.string().min(1).optional(),
  query: z.string().min(1).max(200).optional(),
  limit: limitField,
  offset: offsetField,
  format: formatField
})

const getDownloadSchema = z.object({
  id: z.string().min(1),
  format: formatField
})

const listQueuesSchema = z.object({
  limit: limitField,
  offset: offsetField,
  format: formatField
})

const getUsageSchema = z.object({
  from: z.number().int().min(0).optional(),
  to: z.number().int().min(0).optional(),
  limit: limitField,
  offset: offsetField,
  includeTasks: z.boolean().default(true),
  format: formatField
})

const probeUrlSchema = z.object({
  url: z.string().min(1).max(4096),
  format: formatField
})

const taskIdField = z.string().min(1)

const taskActionSchema = z.object({
  id: taskIdField,
  format: formatField
})

const removeDownloadSchema = z.object({
  id: taskIdField,
  deleteFiles: z.boolean().default(false),
  format: formatField
})

const setQueueSchema = z.object({
  id: taskIdField,
  queueId: z.string().min(1),
  format: formatField
})

const setPrioritySchema = z.object({
  id: taskIdField,
  priority: z.number().int().min(-2).max(2),
  format: formatField
})

const addDownloadSchema = z.object({
  url: z.string().trim().min(1).max(4096),
  formatId: z.string().trim().min(1).max(200).optional(),
  fileName: z.string().trim().min(1).max(255).optional(),
  queueId: z.string().min(1).optional(),
  start: z.boolean().default(true),
  format: formatField
})

type AddDownloadArgs = z.infer<typeof addDownloadSchema>

interface TaskChangeResult {
  changed: boolean
  task: McpTaskSummary
}

interface SelectedOption {
  id: string
  label: string
}

interface AddResult {
  changed: true
  task: McpTaskSummary
  selectedOption: SelectedOption | null
  probe: McpHttpProbe | McpMagnetProbe | McpLmsProbe | McpYoutubeProbe
}

interface ToolDefinition {
  name: string
  title: string
  description: string
  schema: z.ZodTypeAny
  handler: (args: any) => string | Promise<string>
}

function describe(text: string): string {
  return `${text} Credentials are not accepted in tool arguments. LMS sign-in belongs in Settings > Accounts.`
}

function singleLine(value: unknown): string {
  return String(value ?? '').replace(/\r?\n|\r/g, ' ')
}

function output(
  format: Format,
  value: unknown,
  renderMarkdown: () => string
): string {
  return format === 'json' ? formatJson(value) : renderMarkdown()
}

function statusCounts(tasks: DownloadTask[]): StatusCounts {
  const counts = Object.fromEntries(STATUSES.map((status) => [status, 0])) as StatusCounts
  for (const task of tasks) counts[task.status]++
  return counts
}

function buildStatus(ctx: McpToolContext): StatusOutput {
  const stats = ctx.manager.stats()
  const settings = ctx.manager.settings()
  const browser = ctx.browserStatus()
  return {
    app: {
      name: ctx.appInfo.name,
      version: ctx.appInfo.version,
      platform: ctx.appInfo.platform
    },
    counts: statusCounts(ctx.manager.list()),
    totals: {
      downloaded: stats.totalDownloaded,
      active: stats.activeCount,
      queued: stats.queuedCount,
      completed: stats.completedCount
    },
    speeds: { down: stats.downSpeed, up: stats.upSpeed },
    tools: {
      ytdlp: stats.ytdlp.available === true,
      ffmpeg: stats.ffmpeg.available === true
    },
    browser: { enabled: browser.enabled === true, running: browser.running === true },
    mcp: {
      running: ctx.mcpStatus().running === true,
      allowDeleteFiles: settings.mcpAllowDeleteFiles === true
    }
  }
}

function renderStatus(info: StatusOutput): string {
  return [
    `# ${info.app.name} status`,
    '',
    `- App: ${info.app.name} ${info.app.version} (${info.app.platform})`,
    `- Downloaded: ${info.totals.downloaded} bytes`,
    `- Speed: down ${info.speeds.down} B/s, up ${info.speeds.up} B/s`,
    `- Active: ${info.totals.active}, queued: ${info.totals.queued}, completed: ${info.totals.completed}`,
    `- Tools: yt-dlp ${info.tools.ytdlp ? 'available' : 'unavailable'}, ffmpeg ${info.tools.ffmpeg ? 'available' : 'unavailable'}`,
    `- Browser bridge: ${info.browser.enabled ? 'enabled' : 'disabled'}, ${info.browser.running ? 'running' : 'stopped'}`,
    `- MCP server: ${info.mcp.running ? 'running' : 'stopped'}, file deletion ${info.mcp.allowDeleteFiles ? 'allowed' : 'not allowed'}`,
    '',
    '## Downloads by status',
    '',
    markdownTable(
      ['Status', 'Count'],
      STATUSES.map((status) => [status, info.counts[status]])
    )
  ].join('\n')
}

function renderSummaryTable(items: McpTaskSummary[]): string {
  return markdownTable(
    ['ID', 'Name', 'Kind', 'Status', 'Progress', 'Size', 'Downloaded', 'Speed', 'ETA', 'Queue', 'Priority'],
    items.map((task) => [
      task.id,
      task.name,
      task.kind,
      task.status,
      `${Math.round(task.progress * 100)}%`,
      task.size,
      task.downloaded,
      task.speed,
      task.eta,
      task.queueId,
      task.priority
    ])
  )
}

function renderTaskDetail(task: McpTaskDetail): string {
  const lines = [
    `# Download: ${singleLine(task.name)}`,
    '',
    `- ID: ${task.id}`,
    `- Kind: ${task.kind}`,
    `- Status: ${task.status}`,
    `- Progress: ${Math.round(task.progress * 100)}%`,
    `- Size: ${task.size} bytes`,
    `- Downloaded: ${task.downloaded} bytes`,
    `- Speed: ${task.speed} B/s`,
    `- ETA: ${task.eta} seconds`,
    `- Queue: ${task.queueId}`,
    `- Priority: ${task.priority}`,
    `- File name: ${singleLine(task.fileName)}`,
    `- Directory: ${singleLine(task.dir)}`
  ]
  if (task.filePath) lines.push(`- Path: ${singleLine(task.filePath)}`)
  if (task.category) lines.push(`- Category: ${singleLine(task.category)}`)
  lines.push(`- URL: ${singleLine(task.url)}`)
  lines.push(`- Connections: ${task.connections} of ${task.maxConnections}, networks: ${task.networkCount}`)
  lines.push(`- Resumable: ${task.resumable ? 'yes' : 'no'}`)
  lines.push(`- Created: ${task.createdAt}, updated: ${task.updatedAt}`)
  if (task.completedAt !== undefined) lines.push(`- Completed: ${task.completedAt}`)
  if (task.scheduledAt !== undefined) lines.push(`- Scheduled: ${task.scheduledAt}`)
  if (task.error) lines.push(`- Error: ${singleLine(task.error)}`)

  if (task.youtube) {
    const yt = task.youtube
    lines.push(
      '',
      '## YouTube',
      '',
      `- Title: ${singleLine(yt.title)}`,
      `- Uploader: ${singleLine(yt.uploader || '')}`,
      `- Duration: ${yt.duration ?? ''}`,
      `- Extractor: ${singleLine(yt.extractor || '')}`,
      `- Quality: ${singleLine(yt.quality || '')}`,
      `- Format: ${singleLine(yt.formatId || '')}`,
      `- Audio only: ${yt.audioOnly ? 'yes' : 'no'}`,
      `- Audio format: ${yt.audioFormat || ''}`,
      `- Subtitles: ${yt.subtitles ? 'yes' : 'no'}`,
      `- Video ID: ${singleLine(yt.videoId || '')}`,
      `- VOD: ${yt.vod ? 'yes' : 'no'}`,
      `- Manifest: ${yt.manifest || ''}`
    )
  }

  if (task.torrent) {
    const torrent = task.torrent
    lines.push(
      '',
      '## Torrent',
      '',
      `- Info hash: ${torrent.infoHash}`,
      `- Peers: ${torrent.peers}, seeds: ${torrent.seeds}`,
      `- Upload speed: ${torrent.uploadSpeed} B/s, uploaded: ${torrent.uploaded} bytes`,
      `- Ratio: ${torrent.ratio}`,
      `- Sequential: ${torrent.sequential ? 'yes' : 'no'}`,
      `- Seeding: ${torrent.seeding ? 'yes' : 'no'}`,
      `- Selected files: ${torrent.selectedFiles} of ${torrent.fileCount}`,
      '',
      markdownTable(
        ['File', 'Length', 'Downloaded', 'Selected'],
        torrent.files.map((file) => [
          file.name,
          file.length,
          file.downloaded,
          file.selected ? 'yes' : 'no'
        ])
      )
    )
  }

  if (task.ftp) {
    const ftp = task.ftp
    lines.push(
      '',
      '## FTP',
      '',
      `- Host: ${singleLine(ftp.host)}`,
      `- Port: ${ftp.port}`,
      `- Secure: ${ftp.secure ? 'yes' : 'no'}`,
      `- Remote path: ${singleLine(ftp.remotePath)}`,
      `- Direction: ${ftp.direction}`,
      `- Remote size: ${ftp.remoteSize ?? ''}`
    )
  }

  if (task.lms) {
    const lms = task.lms
    lines.push(
      '',
      '## LMS',
      '',
      `- Profile: ${singleLine(lms.profileId)}`,
      `- Host: ${singleLine(lms.host)}`,
      `- Resource: ${singleLine(lms.resourceId || '')}`,
      `- Quality: ${singleLine(lms.quality || '')} ${singleLine(lms.qualityLabel || '')}`.trimEnd(),
      `- Manifest: ${lms.manifest || ''}`,
      `- Captured: ${lms.captured ? 'yes' : 'no'}`,
      `- Page URL: ${singleLine(lms.pageUrl)}`
    )
  }

  if (task.podcast) {
    const podcast = task.podcast
    lines.push(
      '',
      '## Podcast',
      '',
      `- Show: ${singleLine(podcast.showTitle)}`,
      `- Episode: ${singleLine(podcast.episodeTitle)}`,
      `- Publisher: ${singleLine(podcast.publisher || '')}`,
      `- Published: ${singleLine(podcast.publishedAt || '')}`,
      `- Duration: ${podcast.duration ?? ''}`
    )
  }

  return lines.join('\n')
}

function queueSummaries(queues: DownloadQueue[], tasks: DownloadTask[]): QueueSummary[] {
  const counts = new Map<string, { total: number; active: number }>()
  for (const queue of queues) counts.set(queue.id, { total: 0, active: 0 })
  for (const task of tasks) {
    const queueId = resolveQueueId(queues, task.queueId)
    const current = counts.get(queueId)
    if (!current) continue
    current.total++
    if (ACTIVE_STATUSES.has(task.status)) current.active++
  }
  return queues.map((queue) => {
    const count = counts.get(queue.id) || { total: 0, active: 0 }
    return {
      ...queue,
      name: redactText(queue.name),
      taskCount: count.total,
      activeTaskCount: count.active
    }
  })
}

function amountRows(map: Record<string, { down: number; up: number }>): unknown[][] {
  return Object.entries(map).map(([name, amount]) => [
    redactText(name),
    amount.down,
    amount.up
  ])
}

function renderProbe(probe: McpHttpProbe | McpYoutubeProbe | McpLmsProbe | McpMagnetProbe): string {
  if (probe.kind === 'http') {
    return [
      '# Probe result',
      '',
      `- Kind: ${probe.kind}`,
      `- URL: ${singleLine(probe.url)}`,
      `- File name: ${singleLine(probe.fileName)}`,
      `- Size: ${probe.size} bytes`,
      `- Resumable: ${probe.resumable ? 'yes' : 'no'}`,
      `- Content type: ${singleLine(probe.contentType || '')}`
    ].join('\n')
  }
  if (probe.kind === 'torrent') {
    return [
      '# Probe result',
      '',
      `- Kind: ${probe.kind}`,
      `- Info hash: ${probe.infoHash}`,
      `- Display name: ${singleLine(probe.displayName)}`
    ].join('\n')
  }
  if (probe.kind === 'lms') {
    const lines = [
      '# Probe result',
      '',
      `- Kind: ${probe.kind}`,
      `- Status: ${probe.status}`
    ]
    if (probe.profileId) lines.push(`- Profile: ${singleLine(probe.profileId)} ${singleLine(probe.profileName || '')}`.trimEnd())
    if (probe.host) lines.push(`- Host: ${singleLine(probe.host)}`)
    if (probe.resourceId) lines.push(`- Resource: ${singleLine(probe.resourceId)}`)
    if (probe.title) lines.push(`- Title: ${singleLine(probe.title)}`)
    if (probe.pageUrl) lines.push(`- Page URL: ${singleLine(probe.pageUrl)}`)
    if (probe.defaultQuality) lines.push(`- Default quality: ${singleLine(probe.defaultQuality)}`)
    if (probe.usedSavedAccount !== undefined) {
      lines.push(`- Used saved account: ${probe.usedSavedAccount ? 'yes' : 'no'}`)
    }
    if (probe.reason) lines.push(`- Reason: ${singleLine(probe.reason)}`)
    if (probe.message) lines.push(`- Message: ${singleLine(probe.message)}`)
    if (probe.nextStep) lines.push(`- Next step: ${singleLine(probe.nextStep)}`)
    if (probe.qualities?.length) {
      lines.push(
        '',
        markdownTable(
          ['Quality ID', 'Label'],
          probe.qualities.map((quality) => [quality.id, quality.label])
        )
      )
    }
    return lines.join('\n')
  }
  const lines = [
    '# Probe result',
    '',
    `- Kind: ${probe.kind}`,
    `- URL: ${singleLine(probe.url)}`,
    `- Title: ${singleLine(probe.title)}`,
    `- Uploader: ${singleLine(probe.uploader || '')}`,
    `- Duration: ${probe.duration ?? ''}`,
    `- Extractor: ${singleLine(probe.extractor || '')}`,
    `- Playlist: ${probe.isPlaylist ? 'yes' : 'no'}`,
    `- VOD: ${probe.vod ? 'yes' : 'no'}`,
    `- Manifest: ${probe.manifest || ''}`
  ]
  if (probe.formats.length) {
    lines.push(
      '',
      '## Formats',
      '',
      markdownTable(
        ['ID', 'Label', 'Selector', 'Height', 'Ext', 'Audio only', 'Size', 'Note'],
        probe.formats.map((format) => [
          format.id,
          format.label,
          format.selector,
          format.height,
          format.ext,
          format.audioOnly ? 'yes' : 'no',
          format.filesize ?? '',
          format.note ?? ''
        ])
      )
    )
  }
  return lines.join('\n')
}

function requireTask(ctx: McpToolContext, id: string): DownloadTask {
  const task = ctx.manager.get(id)
  if (!task) throw new Error(`Download not found: ${id}`)
  return task
}

function requireQueue(ctx: McpToolContext, queueId: string): void {
  if (!ctx.manager.queues().some((queue) => queue.id === queueId)) {
    throw new Error(`Queue not found: ${queueId}`)
  }
}

function taskChangeResult(changed: boolean, task: DownloadTask): TaskChangeResult {
  return { changed, task: projectTaskSummary(task) }
}

function renderTaskChange(
  title: string,
  result: TaskChangeResult,
  note?: string
): string {
  const lines = [`# ${title}`, '']
  if (note) lines.push(note, '')
  else if (!result.changed) lines.push('No change was made.', '')
  lines.push(renderSummaryTable([result.task]))
  return lines.join('\n')
}

function renderAdd(result: AddResult): string {
  const lines = [
    '# Download added',
    '',
    renderSummaryTable([result.task]),
    '',
    `- Selected option: ${
      result.selectedOption
        ? `${singleLine(result.selectedOption.label)} (${singleLine(result.selectedOption.id)})`
        : 'none'
    }`,
    `- Probe kind: ${result.probe.kind}`
  ]
  if (result.probe.kind === 'http') {
    lines.push(
      `- File name: ${singleLine(result.probe.fileName)}`,
      `- Size: ${result.probe.size} bytes`
    )
  } else if (result.probe.kind === 'torrent') {
    lines.push(`- Torrent: ${singleLine(result.probe.displayName)}`)
  } else if (result.probe.title) {
    lines.push(`- Title: ${singleLine(result.probe.title)}`)
  }
  return lines.join('\n')
}

function addingResult(
  format: Format,
  task: DownloadTask,
  probe: AddResult['probe'],
  selectedOption: SelectedOption | null
): string {
  const result: AddResult = {
    changed: true,
    task: projectTaskSummary(task),
    selectedOption,
    probe
  }
  return output(format, result, () => renderAdd(result))
}

function videoIdFromUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw)
    let id: string | undefined
    if (parsed.hostname.includes('youtu.be')) {
      id = parsed.pathname.slice(1) || undefined
    } else {
      const searchId = parsed.searchParams.get('v')
      if (searchId) {
        id = searchId
      } else {
        const parts = parsed.pathname.split('/').filter(Boolean)
        const index = parts.findIndex((part) => ['shorts', 'embed', 'live'].includes(part))
        if (index >= 0) id = parts[index + 1]
      }
    }
    return id ? redactText(id, 128) : undefined
  } catch {
    return undefined
  }
}

function chooseYoutubeFormat(
  probe: McpYoutubeProbe,
  formatId: string | undefined
): McpYoutubeFormat {
  if (formatId !== undefined) {
    const match = probe.formats.find((format) => format.id === formatId)
    if (!match) {
      const valid = probe.formats.map((format) => format.id).join(', ') || 'none'
      throw new Error(`Unknown formatId "${formatId}". Valid ids: ${valid}.`)
    }
    return match
  }
  if (!probe.formats.length) {
    throw new Error('No downloadable formats were found for this URL.')
  }
  const videos = probe.formats.filter((format) => !format.audioOnly && format.height > 0)
  if (!videos.length) return probe.formats[0]
  return videos.reduce((best, format) => (format.height > best.height ? format : best))
}

function youtubeFields(
  probe: McpYoutubeProbe,
  format: McpYoutubeFormat,
  manifest: 'hls' | 'dash' | undefined,
  videoId: string | undefined
): NonNullable<AddDownloadInput['youtube']> {
  const fields: NonNullable<AddDownloadInput['youtube']> = {
    selector: format.selector,
    quality: format.label,
    audioOnly: format.audioOnly,
    subtitles: false,
    thumbnail: false
  }
  if (format.audioOnly && format.ext.toLowerCase() === 'mp3') {
    fields.audioFormat = 'mp3'
  }
  if (manifest !== undefined) {
    fields.vod = true
    fields.manifest = probe.manifest ?? manifest
  } else if (videoId) {
    fields.videoId = videoId
  }
  if (probe.duration !== undefined) fields.duration = probe.duration
  if (probe.uploader !== undefined) fields.uploader = probe.uploader
  return fields
}

function buildDefinitions(ctx: McpToolContext): ToolDefinition[] {
  return [
    {
      name: 'pulse_get_status',
      title: 'Pulse status',
      description: describe('Get Pulse app info, download counts, speeds and feature availability.'),
      schema: statusSchema,
      handler: (args: { format: Format }) => {
        const status = buildStatus(ctx)
        return output(args.format, status, () => renderStatus(status))
      }
    },
    {
      name: 'pulse_list_downloads',
      title: 'List downloads',
      description: describe('List and filter Pulse downloads with pagination.'),
      schema: listDownloadsSchema,
      handler: (args: z.infer<typeof listDownloadsSchema>) => {
        let tasks = ctx.manager.list()
        if (args.status) tasks = tasks.filter((task) => task.status === args.status)
        if (args.kind) tasks = tasks.filter((task) => task.kind === args.kind)
        if (args.queueId) tasks = tasks.filter((task) => task.queueId === args.queueId)
        if (args.query !== undefined) {
          const query = args.query.trim().toLowerCase()
          if (!query) throw new Error('Query must not be blank.')
          tasks = tasks.filter(
            (task) =>
              task.id.toLowerCase().includes(query) ||
              task.name.toLowerCase().includes(query) ||
              task.fileName.toLowerCase().includes(query)
          )
        }
        const page = paginate(tasks, args.limit, args.offset)
        const result = {
          ...page,
          items: page.items.map(projectTaskSummary)
        }
        return output(args.format, result, () => {
          const lines = ['# Downloads', '']
          if (!result.items.length) {
            lines.push('No downloads matched.')
          } else {
            lines.push(renderSummaryTable(result.items))
          }
          lines.push('', `Total: ${result.total}, showing ${result.items.length} from offset ${result.offset}.`)
          if (result.hasMore && result.nextOffset !== null) {
            lines.push(`More downloads are available. Use offset ${result.nextOffset} to continue.`)
          }
          return lines.join('\n')
        })
      }
    },
    {
      name: 'pulse_get_download',
      title: 'Get download details',
      description: describe('Get safe details for one download by ID.'),
      schema: getDownloadSchema,
      handler: (args: z.infer<typeof getDownloadSchema>) => {
        const task = ctx.manager.get(args.id)
        if (!task) throw new Error(`Download not found: ${args.id}`)
        const detail = projectTaskDetail(task)
        return output(args.format, detail, () => renderTaskDetail(detail))
      }
    },
    {
      name: 'pulse_list_queues',
      title: 'List queues',
      description: describe('List download queues with schedules, limits and task counts.'),
      schema: listQueuesSchema,
      handler: (args: z.infer<typeof listQueuesSchema>) => {
        const settings = ctx.manager.settings()
        const queues = ctx.manager.queues()
        const summaries = queueSummaries(queues, ctx.manager.list())
        const page = paginate(summaries, args.limit, args.offset)
        const defaultQueueId = resolveQueueId(queues, settings.defaultQueueId) || DEFAULT_QUEUE_ID
        const result = { defaultQueueId, ...page }
        return output(args.format, result, () => {
          const lines = [
            '# Queues',
            '',
            `- Default queue: ${defaultQueueId}`,
            ''
          ]
          if (!page.items.length) {
            lines.push('No queues were found.')
          } else {
            lines.push(
              markdownTable(
                ['ID', 'Name', 'Enabled', 'Schedule', 'Days', 'Start', 'End', 'Max concurrent', 'Tasks', 'Active'],
                page.items.map((queue) => [
                  queue.id,
                  queue.name || 'Default',
                  queue.enabled ? 'yes' : 'no',
                  queue.schedule,
                  queue.days.join(', '),
                  queue.start,
                  queue.end,
                  queue.maxConcurrent,
                  queue.taskCount,
                  queue.activeTaskCount
                ])
              )
            )
          }
          lines.push('', `Total: ${page.total}, showing ${page.items.length} from offset ${page.offset}.`)
          if (page.hasMore && page.nextOffset !== null) {
            lines.push(`More queues are available. Use offset ${page.nextOffset} to continue.`)
          }
          return lines.join('\n')
        })
      }
    },
    {
      name: 'pulse_get_usage',
      title: 'Get usage',
      description: describe('Get aggregated download usage by kind, category, host and task.'),
      schema: getUsageSchema,
      handler: (args: z.infer<typeof getUsageSchema>) => {
        const to = args.to ?? Date.now()
        const from = args.from ?? Math.max(0, to - DAY_MS)
        const usage = aggregateUsage(ctx.manager.usageSnapshot(), {
          from,
          to,
          limit: args.limit,
          offset: args.offset,
          includeTasks: args.includeTasks
        })
        return output(args.format, usage, () => {
          const lines = [
            '# Usage',
            '',
            `- From: ${usage.from}`,
            `- To: ${usage.to}`,
            `- Downloaded: ${usage.totals.down} bytes`,
            `- Uploaded: ${usage.totals.up} bytes`,
            '',
            '## Kinds',
            '',
            markdownTable(['Kind', 'Down', 'Up'], amountRows(usage.kinds)),
            '',
            '## Categories',
            '',
            markdownTable(['Category', 'Down', 'Up'], amountRows(usage.categories)),
            '',
            '## Hosts',
            '',
            markdownTable(['Host', 'Down', 'Up'], amountRows(usage.hosts))
          ]
          if (usage.hostsTruncated) {
            lines.push('', 'Hosts are capped at the top 20 by total bytes.')
          }
          lines.push('', '## Tasks', '')
          if (usage.tasks === null) {
            lines.push('Task breakdown was not included.')
          } else if (!usage.tasks.items.length) {
            lines.push('No task usage was found in this range.')
          } else {
            lines.push(
              markdownTable(
                ['ID', 'Name', 'Kind', 'Host', 'Category', 'Down', 'Up'],
                usage.tasks.items.map((task) => [
                  task.id,
                  task.name,
                  task.kind,
                  task.host,
                  task.category,
                  task.down,
                  task.up
                ])
              ),
              '',
              `Task rows: ${usage.tasks.total}, showing ${usage.tasks.items.length} from offset ${usage.tasks.offset}.`
            )
            if (usage.tasks.hasMore && usage.tasks.nextOffset !== null) {
              lines.push(`More task rows are available. Use offset ${usage.tasks.nextOffset} to continue.`)
            }
          }
          return lines.join('\n')
        })
      }
    },
    {
      name: 'pulse_probe_url',
      title: 'Probe URL',
      description: describe('Inspect a direct link, video page, manifest, magnet or recognized LMS page without adding it.'),
      schema: probeUrlSchema,
      handler: async (args: z.infer<typeof probeUrlSchema>) => {
        const trimmed = args.url.trim()
        const classification = classifyMcpUrl(trimmed)
        let probe: McpHttpProbe | McpYoutubeProbe | McpLmsProbe | McpMagnetProbe
        if (classification.kind === 'magnet') {
          probe = {
            kind: 'torrent',
            infoHash: classification.magnet.infoHash,
            displayName: classification.magnet.displayName
          }
        } else if (classification.kind === 'lms') {
          probe = projectLmsProbe(await ctx.manager.probeLms(trimmed))
        } else if (classification.kind === 'manifest') {
          probe = projectYoutubeProbe(await ctx.manager.probeYoutube(trimmed), 'manifest')
        } else if (classification.kind === 'video') {
          probe = projectYoutubeProbe(await ctx.manager.probeYoutube(trimmed), 'video')
        } else {
          probe = projectHttpProbe(await ctx.manager.probe(trimmed))
        }
        return output(args.format, probe, () => renderProbe(probe))
      }
    },
    {
      name: 'pulse_add_download',
      title: 'Add download',
      description: describe('Add a download from a magnet, direct link, video page, manifest or recognized LMS course page.'),
      schema: addDownloadSchema,
      handler: async (args: AddDownloadArgs) => {
        const url = args.url
        if (args.queueId !== undefined) requireQueue(ctx, args.queueId)
        const classification = classifyMcpUrl(url)

        if (classification.kind === 'magnet') {
          if (args.formatId !== undefined || args.fileName !== undefined) {
            throw new Error('Magnet links do not accept formatId or fileName.')
          }
          const input: AddDownloadInput = {
            url,
            ...(args.queueId !== undefined ? { queueId: args.queueId } : {}),
            start: args.start
          }
          const task = await ctx.manager.addDownload(input)
          const probe: McpMagnetProbe = {
            kind: 'torrent',
            infoHash: classification.magnet.infoHash,
            displayName: classification.magnet.displayName
          }
          return addingResult(args.format, task, probe, null)
        }

        if (classification.kind === 'lms') {
          const probe = projectLmsProbe(await ctx.manager.probeLms(url))
          if (probe.status !== 'ready') {
            const detail = [probe.message, probe.nextStep].filter(Boolean).join(' ')
            throw new Error(detail || 'The course video could not be checked.')
          }
          const qualities = probe.qualities ?? []
          let selected: SelectedOption | undefined
          if (args.formatId !== undefined) {
            selected = qualities.find((quality) => quality.id === args.formatId)
            if (!selected) {
              const valid = qualities.map((quality) => quality.id).join(', ') || 'none'
              throw new Error(`Unknown formatId "${args.formatId}". Valid ids: ${valid}.`)
            }
          } else {
            selected =
              qualities.find((quality) => quality.id === probe.defaultQuality) ?? qualities[0]
            if (!selected) {
              throw new Error('No downloadable qualities were found for this course video.')
            }
          }
          const fileName = args.fileName?.replace(/\.mp4$/i, '').trim() || undefined
          const input: AddDownloadInput = {
            url,
            kind: 'lms',
            title: probe.title ?? '',
            ...(fileName !== undefined ? { fileName } : {}),
            ...(args.queueId !== undefined ? { queueId: args.queueId } : {}),
            start: args.start,
            lms: {
              profileId: probe.profileId ?? '',
              pageUrl: probe.pageUrl ?? '',
              host: probe.host ?? '',
              ...(probe.resourceId !== undefined ? { resourceId: probe.resourceId } : {}),
              quality: selected.id,
              qualityLabel: selected.label
            }
          }
          const task = await ctx.manager.addDownload(input)
          return addingResult(args.format, task, probe, { id: selected.id, label: selected.label })
        }

        if (classification.kind === 'video' || classification.kind === 'manifest') {
          const probe = projectYoutubeProbe(
            await ctx.manager.probeYoutube(url),
            classification.kind === 'manifest' ? 'manifest' : 'video'
          )
          if (probe.isPlaylist) {
            throw new Error('Playlists are not supported over MCP. Add a single video link instead.')
          }
          const selected = chooseYoutubeFormat(probe, args.formatId)
          const manifest = classification.kind === 'manifest' ? classification.manifest : undefined
          const videoId = classification.kind === 'video' ? videoIdFromUrl(url) : undefined
          const input: AddDownloadInput = {
            url,
            kind: classification.kind === 'manifest' ? 'vod' : 'youtube',
            title: probe.title,
            ...(args.fileName !== undefined ? { fileName: args.fileName } : {}),
            ...(args.queueId !== undefined ? { queueId: args.queueId } : {}),
            start: args.start,
            youtube: youtubeFields(probe, selected, manifest, videoId)
          }
          const task = await ctx.manager.addDownload(input)
          return addingResult(args.format, task, probe, { id: selected.id, label: selected.label })
        }

        const probe = projectHttpProbe(await ctx.manager.probe(url))
        const input: AddDownloadInput = {
          url,
          kind: 'http',
          fileName: args.fileName ?? probe.fileName,
          ...(args.queueId !== undefined ? { queueId: args.queueId } : {}),
          start: args.start
        }
        const task = await ctx.manager.addDownload(input)
        return addingResult(args.format, task, probe, null)
      }
    },
    {
      name: 'pulse_pause_download',
      title: 'Pause download',
      description: describe('Pause a queued or active download.'),
      schema: taskActionSchema,
      handler: (args: { id: string; format: Format }) => {
        const task = requireTask(ctx, args.id)
        if (task.status === 'paused') {
          const result = taskChangeResult(false, task)
          return output(args.format, result, () =>
            renderTaskChange('Download pause', result, 'The download is already paused.')
          )
        }
        if (task.status !== 'queued' && !ACTIVE_STATUSES.has(task.status)) {
          throw new Error(
            `Cannot pause download while it is ${task.status}. Pausable states are queued, connecting, downloading and verifying.`
          )
        }
        ctx.manager.pause(task.id)
        const updated = ctx.manager.get(task.id) ?? task
        const result = taskChangeResult(true, updated)
        return output(args.format, result, () => renderTaskChange('Download paused', result))
      }
    },
    {
      name: 'pulse_resume_download',
      title: 'Resume download',
      description: describe('Resume a paused, failed, canceled or scheduled download.'),
      schema: taskActionSchema,
      handler: async (args: { id: string; format: Format }) => {
        const task = requireTask(ctx, args.id)
        if (task.syncNeedsFreshLink) {
          throw new Error('This Pulse Sync download needs a fresh link before it can resume.')
        }
        if (task.status === 'queued' || ACTIVE_STATUSES.has(task.status)) {
          throw new Error(`Download is already ${task.status}; changed: false.`)
        }
        if (
          task.status !== 'paused' &&
          task.status !== 'error' &&
          task.status !== 'canceled' &&
          task.status !== 'scheduled'
        ) {
          throw new Error(`Cannot resume download while it is ${task.status}.`)
        }
        await ctx.manager.resume(task.id)
        const updated = ctx.manager.get(task.id) ?? task
        const result = taskChangeResult(true, updated)
        return output(args.format, result, () => renderTaskChange('Download resumed', result))
      }
    },
    {
      name: 'pulse_cancel_download',
      title: 'Cancel download',
      description: describe('Cancel a queued, scheduled or active download and park it as paused.'),
      schema: taskActionSchema,
      handler: async (args: { id: string; format: Format }) => {
        const task = requireTask(ctx, args.id)
        if (
          task.status !== 'queued' &&
          task.status !== 'scheduled' &&
          !ACTIVE_STATUSES.has(task.status)
        ) {
          throw new Error(`Cannot cancel download while it is ${task.status}.`)
        }
        await ctx.manager.cancel(task.id)
        const updated = ctx.manager.get(task.id) ?? task
        const result = taskChangeResult(true, updated)
        return output(args.format, result, () => renderTaskChange('Download canceled', result))
      }
    },
    {
      name: 'pulse_retry_download',
      title: 'Retry download',
      description: describe('Retry a failed or canceled download.'),
      schema: taskActionSchema,
      handler: async (args: { id: string; format: Format }) => {
        const task = requireTask(ctx, args.id)
        if (task.syncNeedsFreshLink) {
          throw new Error('This Pulse Sync download needs a fresh link before it can be retried.')
        }
        if (task.status !== 'error' && task.status !== 'canceled') {
          throw new Error(
            `Retry is only allowed for error or canceled downloads. Current status: ${task.status}.`
          )
        }
        await ctx.manager.retry(task.id)
        const updated = ctx.manager.get(task.id) ?? task
        const result = taskChangeResult(true, updated)
        return output(args.format, result, () => renderTaskChange('Download queued for retry', result))
      }
    },
    {
      name: 'pulse_remove_download',
      title: 'Remove download',
      description: describe('Remove a download record, optionally deleting its downloaded files when enabled.'),
      schema: removeDownloadSchema,
      handler: async (args: { id: string; deleteFiles: boolean; format: Format }) => {
        const task = requireTask(ctx, args.id)
        const deleteFiles = args.deleteFiles === true
        if (deleteFiles && ctx.manager.settings().mcpAllowDeleteFiles !== true) {
          throw new Error(
            'Deleting files over MCP is disabled. Enable file deletion in Settings > MCP, then try again.'
          )
        }
        await ctx.manager.remove(task.id, deleteFiles)
        const result = { id: task.id, removed: true, deleteFiles }
        return output(args.format, result, () =>
          [
            '# Download removed',
            '',
            `- ID: ${singleLine(task.id)}`,
            `- Deleted files: ${deleteFiles ? 'yes' : 'no'}`
          ].join('\n')
        )
      }
    },
    {
      name: 'pulse_set_download_queue',
      title: 'Set download queue',
      description: describe('Move a download to another queue.'),
      schema: setQueueSchema,
      handler: (args: { id: string; queueId: string; format: Format }) => {
        const task = requireTask(ctx, args.id)
        requireQueue(ctx, args.queueId)
        const changed = ctx.manager.setTasksQueue([task.id], args.queueId) > 0
        const updated = ctx.manager.get(task.id) ?? task
        const result = taskChangeResult(changed, updated)
        return output(args.format, result, () =>
          renderTaskChange('Download queue updated', result)
        )
      }
    },
    {
      name: 'pulse_set_download_priority',
      title: 'Set download priority',
      description: describe('Set a download priority from -2 to 2.'),
      schema: setPrioritySchema,
      handler: (args: { id: string; priority: number; format: Format }) => {
        const task = requireTask(ctx, args.id)
        const previous = task.priority ?? 0
        ctx.manager.setTaskPriority(task.id, args.priority)
        const updated = ctx.manager.get(task.id) ?? task
        const changed = (updated.priority ?? 0) !== previous
        const result = taskChangeResult(changed, updated)
        return output(args.format, result, () =>
          renderTaskChange('Download priority updated', result)
        )
      }
    }
  ]
}

function createService(ctx: McpToolContext): {
  service: McpToolService
  definitions: ToolDefinition[]
} {
  const definitions = buildDefinitions(ctx)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const service: McpToolService = {
    names: definitions.map((definition) => definition.name),
    async call(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
      try {
        const definition = byName.get(name)
        if (!definition) throw new Error(`Unknown tool: ${name}`)
        const parsed = definition.schema.parse(args)
        const text = await definition.handler(parsed)
        return { text, isError: false }
      } catch (error) {
        return { text: redactError(error), isError: true }
      }
    }
  }
  return { service, definitions }
}

export function createPulseToolService(ctx: McpToolContext): McpToolService {
  return createService(ctx).service
}

export function createPulseMcpServer(ctx: McpToolContext): McpServer {
  const { service, definitions } = createService(ctx)
  const server = new McpServer({
    name: ctx.appInfo.name,
    version: ctx.appInfo.version
  })
  for (const definition of definitions) {
    server.registerTool(
      definition.name,
      {
        title: definition.title,
        description: definition.description,
        inputSchema: definition.schema
      },
      async (args: unknown) => {
        const result = await service.call(
          definition.name,
          (args || {}) as Record<string, unknown>
        )
        return {
          content: [{ type: 'text' as const, text: result.text }],
          isError: result.isError
        }
      }
    )
  }
  return server
}
