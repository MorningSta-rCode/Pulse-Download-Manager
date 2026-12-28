import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { DownloadTask, SegmentState } from '@shared/types'
import {
  PULSE_SYNC_MAX_MANIFEST_BYTES,
  decodePulseSyncHeader,
  encodePulseSyncHeader,
  normalizeDownloadedRanges,
  pulseSyncBundleFileName,
  validatePulseSyncFileName,
  validatePulseSyncManifest,
  validatePulseSyncUrl,
  type ByteRange,
  type PulseSyncManifest,
  type PulseSyncRange
} from '@shared/pulseSync'
import { ensureDir, safeJsonParse, sanitizeFileName } from './util'
import { markSparse } from './sparseFile'

const META_SUFFIX = '.pulse-meta'
const PART_SUFFIX = '.pulse-part'
const CHUNK_BYTES = 1024 * 1024

interface DesktopHttpMeta {
  version: 1
  finalUrl: string
  size: number
  etag?: string
  lastModified?: string
  resumable: boolean
  segments: SegmentState[]
  downloaded: number
  savedAt: number
}

export interface PulseSyncBundleInfo {
  path: string
  fileName: string
  manifest: PulseSyncManifest
}

async function hashFileRange(path: string, start: number, end: number): Promise<string> {
  const hash = createHash('sha256')
  if (end <= start) return hash.digest('hex')
  await pipeline(
    createReadStream(path, { start, end: end - 1, highWaterMark: CHUNK_BYTES }),
    async (source) => {
      for await (const chunk of source) hash.update(chunk as Buffer)
    }
  )
  return hash.digest('hex')
}

async function copyFileRange(
  sourcePath: string,
  start: number,
  end: number,
  destination: ReturnType<typeof createWriteStream>
): Promise<void> {
  if (end <= start) return
  await pipeline(
    createReadStream(sourcePath, { start, end: end - 1, highWaterMark: CHUNK_BYTES }),
    destination,
    { end: false }
  )
}

async function readDesktopMeta(task: DownloadTask): Promise<DesktopHttpMeta | null> {
  if (!task.filePath) return null
  const metaPath = `${task.filePath}${META_SUFFIX}`
  if (!existsSync(metaPath)) return null
  const raw = await fs.readFile(metaPath, 'utf8').catch(() => '')
  const meta = safeJsonParse<DesktopHttpMeta | null>(raw, null)
  if (!meta || meta.version !== 1 || !(meta.size > 0) || !Array.isArray(meta.segments)) {
    return null
  }
  return meta
}

/**
 * Snapshot a paused desktop HTTP download into a Pulse Sync bundle. The caller
 * pauses active tasks first so the sidecar and partial file cannot change
 * while ranges are hashed and copied. Headers/cookies are never included.
 */
export async function createDesktopPulseSyncBundle(
  task: DownloadTask,
  stagingDir: string
): Promise<PulseSyncBundleInfo> {
  if (task.kind !== 'http') {
    throw new Error('Only direct HTTP downloads can continue on another device.')
  }
  if (task.status === 'completed') throw new Error('This download is already complete.')
  const url = validatePulseSyncUrl(task.url)
  const fileName = validatePulseSyncFileName(sanitizeFileName(task.fileName || task.name))
  const meta = await readDesktopMeta(task)
  const totalSize = meta?.size || task.size
  if (!(totalSize > 0)) {
    throw new Error('Pulse does not know this file size yet. Start it once, then try again.')
  }

  let downloaded: ByteRange[] = []
  let partPath: string | null = null
  if (meta && task.filePath) {
    partPath = `${task.filePath}${PART_SUFFIX}`
    downloaded = normalizeDownloadedRanges(
      meta.segments.map((segment) => ({ start: segment.start, end: segment.position })),
      totalSize
    )
    if (downloaded.length > 0) {
      if (!meta.resumable) {
        throw new Error('This server does not support resume, so its partial data cannot move.')
      }
      const stat = await fs.stat(partPath).catch(() => null)
      if (!stat?.isFile()) throw new Error('The partial download file is missing.')
      const highest = downloaded[downloaded.length - 1].end
      if (stat.size < highest) {
        throw new Error('The partial download file is shorter than its saved progress.')
      }
    }
  } else if (task.downloaded > 0) {
    throw new Error('Pulse could not find the saved partial-download state for this task.')
  }

  const ranges: PulseSyncRange[] = []
  for (const range of downloaded) {
    ranges.push({
      ...range,
      sha256: await hashFileRange(partPath as string, range.start, range.end)
    })
  }
  const manifest = validatePulseSyncManifest({
    format: 'pulse-sync',
    version: 1,
    createdAt: Date.now(),
    sourcePlatform: 'desktop',
    url,
    fileName,
    totalSize,
    etag: meta?.etag,
    lastModified: meta?.lastModified,
    ranges,
    downloadedBytes: ranges.reduce((sum, range) => sum + range.end - range.start, 0)
  })

  await ensureDir(stagingDir)
  const bundleName = pulseSyncBundleFileName(fileName)
  const bundlePath = join(stagingDir, `${randomUUID()}-${bundleName}`)
  const output = createWriteStream(bundlePath, { flags: 'wx' })
  try {
    await new Promise<void>((resolve, reject) => {
      output.once('error', reject)
      output.write(Buffer.from(encodePulseSyncHeader(manifest)), (err) =>
        err ? reject(err) : resolve()
      )
    })
    for (const range of ranges) {
      await copyFileRange(partPath as string, range.start, range.end, output)
    }
    await new Promise<void>((resolve, reject) => {
      output.once('error', reject)
      output.end(() => resolve())
    })
  } catch (err) {
    output.destroy()
    await fs.unlink(bundlePath).catch(() => undefined)
    throw err
  }
  // sendFiles() uses the basename as the wire name; keep the staging name
  // unique on disk but present the clean bundle name to the receiver by
  // renaming into a fresh per-bundle directory.
  const namedDir = join(stagingDir, randomUUID())
  await ensureDir(namedDir)
  const namedPath = join(namedDir, bundleName)
  await fs.rename(bundlePath, namedPath)
  return { path: namedPath, fileName: bundleName, manifest }
}

export interface ReadPulseSyncBundle {
  manifest: PulseSyncManifest
  payloadOffset: number
  bundleSize: number
}

/** Read and structurally validate a bundle without loading its payload. */
export async function readPulseSyncBundle(path: string): Promise<ReadPulseSyncBundle> {
  const stat = await fs.stat(path)
  if (!stat.isFile() || stat.size < 12) throw new Error('Invalid Pulse Sync bundle: file is truncated')
  const handle = await fs.open(path, 'r')
  try {
    const prefixLength = Math.min(stat.size, 12 + PULSE_SYNC_MAX_MANIFEST_BYTES)
    const prefix = Buffer.alloc(prefixLength)
    const { bytesRead } = await handle.read(prefix, 0, prefixLength, 0)
    const { manifest, headerLength } = decodePulseSyncHeader(prefix.subarray(0, bytesRead))
    const expectedSize = headerLength + manifest.downloadedBytes
    if (stat.size !== expectedSize) {
      throw new Error(
        `Invalid Pulse Sync bundle: expected ${expectedSize} bytes, received ${stat.size}`
      )
    }
    return { manifest, payloadOffset: headerLength, bundleSize: stat.size }
  } finally {
    await handle.close()
  }
}

async function assertDiskSpace(dir: string, bytesNeeded: number): Promise<void> {
  if (bytesNeeded <= 0) return
  try {
    const stats = await fs.statfs(dir)
    const available = Number(stats.bavail) * Number(stats.bsize)
    if (Number.isFinite(available) && available < bytesNeeded) {
      throw new Error('Not enough free disk space to continue this download here.')
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Not enough free disk space')) throw err
    // statfs is best-effort on some filesystems; the write itself will fail
    // clearly if the disk really is full.
  }
}

/**
 * Verify every range hash while writing the payload into a sparse
 * `.pulse-part` file at its final offsets. On any mismatch the partial file
 * is removed so a corrupt bundle can never become a resumable task.
 */
export async function reconstructPulseSyncPart(
  bundlePath: string,
  partPath: string
): Promise<PulseSyncManifest> {
  const { manifest, payloadOffset } = await readPulseSyncBundle(bundlePath)
  await ensureDir(dirname(partPath))
  await assertDiskSpace(dirname(partPath), manifest.totalSize - manifest.downloadedBytes)

  const bundle = await fs.open(bundlePath, 'r')
  let part: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    part = await fs.open(partPath, 'wx+')
    await markSparse(partPath).catch(() => undefined)
    await part.truncate(manifest.totalSize)
    let payloadCursor = payloadOffset
    const buffer = Buffer.alloc(CHUNK_BYTES)
    for (const range of manifest.ranges) {
      const hash = createHash('sha256')
      let remaining = range.end - range.start
      let writeAt = range.start
      while (remaining > 0) {
        const wanted = Math.min(buffer.length, remaining)
        const { bytesRead } = await bundle.read(buffer, 0, wanted, payloadCursor)
        if (bytesRead <= 0) throw new Error('Invalid Pulse Sync bundle: payload is truncated')
        hash.update(buffer.subarray(0, bytesRead))
        await part.write(buffer, 0, bytesRead, writeAt)
        payloadCursor += bytesRead
        writeAt += bytesRead
        remaining -= bytesRead
      }
      if (hash.digest('hex') !== range.sha256) {
        throw new Error('Pulse Sync bundle is corrupt: a downloaded range failed its checksum.')
      }
    }
    await part.sync()
    return manifest
  } catch (err) {
    await part?.close().catch(() => undefined)
    part = null
    await fs.unlink(partPath).catch(() => undefined)
    throw err
  } finally {
    await bundle.close().catch(() => undefined)
    await part?.close().catch(() => undefined)
  }
}
