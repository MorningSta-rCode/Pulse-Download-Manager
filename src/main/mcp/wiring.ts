import type { DownloadManager } from '../manager.js'
import type { McpManager } from './manager.js'

export function createMcpManager(manager: DownloadManager): McpManager {
  return {
    settings: () => manager.settings(),
    stats: () => manager.stats(),
    list: () => manager.list(),
    get: (id) => manager.get(id),
    queues: () => manager.queues(),
    usageSnapshot: () => manager.usageSnapshot(),
    probe: (url) => manager.probe(url),
    probeYoutube: (url) => manager.youtube.probe(url),
    probeLms: (url) => manager.probeLms(url),
    addDownload: (input) => manager.addDownload(input),
    pause: (id) => manager.pause(id),
    resume: (id) => manager.resume(id),
    cancel: (id) => manager.cancel(id),
    retry: (id) => manager.retry(id),
    remove: (id, deleteFile) => manager.remove(id, deleteFile),
    setTasksQueue: (ids, queueId) => manager.setTasksQueue(ids, queueId),
    setTaskPriority: (id, priority) => manager.setTaskPriority(id, priority)
  }
}
