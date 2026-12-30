import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import type { DownloadTask } from '../../shared/types.js'

export const LMS_PART_SUFFIX = '.pulse-part'
export const LMS_META_SUFFIX = '.pulse-meta'
export const LMS_HLS_SUFFIX = '.pulse-hls'
export const LMS_TS_TMP_SUFFIX = '.ts.tmp'

export const HLS_STATE_FILE = 'state.json'
export const HLS_MAP_FILE = 'init.mp4'

const MEDIA_EXTENSION = /\.(mp4|m4v|ts|mkv|webm|mov|m3u8)$/i

export function hlsSegmentFileName(index: number): string {
  return `segment-${String(index).padStart(5, '0')}.ts`
}

export function stripMediaExtension(fileName: string): string {
  const clean = (fileName || '').trim()
  if (!clean) return 'video'
  return clean.replace(MEDIA_EXTENSION, '') || 'video'
}

export interface LmsOutputPaths {
  basePath: string
  mp4Path: string
  tsPath: string
  tsTmpPath: string
  partPath: string
  metaPath: string
  hlsDir: string
  hlsStatePath: string
}

function pathsFromBase(basePath: string): LmsOutputPaths {
  const hlsDir = `${basePath}${LMS_HLS_SUFFIX}`
  return {
    basePath,
    mp4Path: `${basePath}.mp4`,
    tsPath: `${basePath}.ts`,
    tsTmpPath: `${basePath}${LMS_TS_TMP_SUFFIX}`,
    partPath: `${basePath}.mp4${LMS_PART_SUFFIX}`,
    metaPath: `${basePath}.mp4${LMS_META_SUFFIX}`,
    hlsDir,
    hlsStatePath: join(hlsDir, HLS_STATE_FILE)
  }
}

export function outputPathsFor(
  dir: string,
  fileName: string,
  existingFilePath?: string
): LmsOutputPaths {
  if (existingFilePath) {
    return pathsFromBase(existingFilePath.replace(MEDIA_EXTENSION, ''))
  }
  return pathsFromBase(join(dir, stripMediaExtension(basename(fileName || 'video'))))
}

function normalizePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

const reservedBases = new Set<string>()

function footprintExists(basePath: string): boolean {
  const paths = pathsFromBase(basePath)
  return [
    paths.mp4Path,
    paths.tsPath,
    paths.tsTmpPath,
    paths.partPath,
    paths.metaPath,
    paths.hlsDir
  ].some((candidate) => existsSync(candidate))
}

/** Reserve a collision-free output base name for a new LMS download. */
export async function reserveLmsOutput(
  dir: string,
  fileName: string,
  existingFilePath?: string
): Promise<LmsOutputPaths> {
  if (existingFilePath) {
    const paths = outputPathsFor(dir, fileName, existingFilePath)
    reservedBases.add(normalizePath(paths.basePath))
    return paths
  }
  await fs.mkdir(dir, { recursive: true })
  const safeName = stripMediaExtension(basename(fileName || 'video'))
  let candidate = join(dir, safeName)
  let index = 1
  while (
    footprintExists(candidate) ||
    reservedBases.has(normalizePath(candidate))
  ) {
    candidate = join(dir, `${safeName} (${index})`)
    index++
  }
  reservedBases.add(normalizePath(candidate))
  return pathsFromBase(candidate)
}

export function releaseLmsOutput(basePath: string | undefined): void {
  if (!basePath) return
  reservedBases.delete(normalizePath(basePath))
}

export function moveFileSafe(src: string, dest: string): Promise<void> {
  return (async () => {
    try {
      await fs.rename(src, dest)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error
      await fs.copyFile(src, dest)
      await fs.unlink(src)
    }
  })()
}

/** Find a non-colliding .ts fallback path for HLS downloads when ffmpeg is unavailable. */
export function uniqueTsPath(paths: LmsOutputPaths): string {
  if (!existsSync(paths.tsPath)) return paths.tsPath
  let index = 1
  while (true) {
    const candidate = `${paths.basePath} (${index}).ts`
    if (!existsSync(candidate)) return candidate
    index++
  }
}

export function estimateHlsTotal(
  completedCount: number,
  totalSegments: number,
  completedBytes: number,
  currentBytes: number
): number {
  if (totalSegments <= 0) return completedBytes + currentBytes
  if (completedCount >= totalSegments) return Math.max(0, completedBytes)
  const current = currentBytes > 0 ? 1 : 0
  const average =
    completedCount > 0 ? completedBytes / completedCount : current > 0 ? currentBytes : 0
  if (average <= 0) return completedBytes + currentBytes
  const remaining = Math.max(0, totalSegments - completedCount - current)
  const estimate = completedBytes + currentBytes + average * remaining
  return Math.max(completedBytes + currentBytes, Math.round(estimate))
}

/** Every file and directory a task can own, for remove/delete cleanup. */
export function lmsDeleteTargets(task: DownloadTask): string[] {
  const targets = new Set<string>()
  if (task.filePath) targets.add(task.filePath)
  const fileName = task.fileName || 'video.mp4'
  const paths = outputPathsFor(task.dir, fileName, task.filePath)
  for (const candidate of [
    paths.mp4Path,
    paths.tsPath,
    paths.tsTmpPath,
    paths.partPath,
    paths.metaPath,
    paths.hlsDir
  ]) {
    targets.add(candidate)
  }
  if (task.fileName) targets.add(join(task.dir, task.fileName))
  return [...targets]
}
