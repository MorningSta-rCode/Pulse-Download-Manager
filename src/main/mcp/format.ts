export const DEFAULT_PAGE_LIMIT = 20
export const MAX_PAGE_LIMIT = 100

export interface Paginated<T> {
  items: T[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
  nextOffset: number | null
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

export function paginate<T>(
  items: readonly T[],
  limit?: number,
  offset?: number
): Paginated<T> {
  const safeLimit = clampInteger(limit, DEFAULT_PAGE_LIMIT, 1, MAX_PAGE_LIMIT)
  const safeOffset = clampInteger(offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const page = items.slice(safeOffset, safeOffset + safeLimit)
  const nextOffset = safeOffset + page.length
  const hasMore = nextOffset < items.length
  return {
    items: page,
    total: items.length,
    limit: safeLimit,
    offset: safeOffset,
    hasMore,
    nextOffset: hasMore ? nextOffset : null
  }
}

function escapeTableCell(value: unknown): string {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n|\r/g, ' ')
}

export function markdownTable(
  headers: readonly unknown[],
  rows: ReadonlyArray<readonly unknown[]>
): string {
  const headerLine = `| ${headers.map(escapeTableCell).join(' | ')} |`
  const separator = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map((row) => {
    const cells = headers.map((_, index) => escapeTableCell(row[index]))
    return `| ${cells.join(' | ')} |`
  })
  return [headerLine, separator, ...body].join('\n')
}

function pruneUndefined(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return null
    seen.add(value)
    const result: unknown[] = []
    for (const item of value) {
      if (item === undefined) continue
      result.push(pruneUndefined(item, seen))
    }
    seen.delete(value)
    return result
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return null
    seen.add(value)
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      result[key] = pruneUndefined(entry, seen)
    }
    seen.delete(value)
    return result
  }
  return value
}

export function formatJson(value: unknown): string {
  return JSON.stringify(pruneUndefined(value, new WeakSet()) ?? null, null, 2)
}
