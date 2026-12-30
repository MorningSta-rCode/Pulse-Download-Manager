import type {
  AddDownloadInput,
  DownloadQueue,
  DownloadTask,
  GlobalStats,
  LmsProbeResult,
  ProbeResult,
  Settings,
  UsageSnapshot,
  YoutubeProbe
} from '../../shared/types.js'

export interface McpManager {
  settings(): Settings
  stats(): GlobalStats
  list(): DownloadTask[]
  get(id: string): DownloadTask | undefined
  queues(): DownloadQueue[]
  usageSnapshot(): UsageSnapshot
  probe(url: string): Promise<ProbeResult>
  probeYoutube(url: string): Promise<YoutubeProbe>
  probeLms(url: string): Promise<LmsProbeResult>
  addDownload(input: AddDownloadInput): Promise<DownloadTask>
  pause(id: string): void
  resume(id: string): Promise<void>
  cancel(id: string): Promise<void>
  retry(id: string): Promise<void>
  remove(id: string, deleteFile: boolean): Promise<void>
  setTasksQueue(ids: string[], queueId: string): number
  setTaskPriority(id: string, priority: number): void
}
