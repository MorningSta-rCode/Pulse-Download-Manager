import type { UsageAmount, UsageSnapshot } from '../../shared/types.js'
import { paginate, type Paginated } from './format.js'
import { redactText } from './redact.js'

export interface AggregateUsageOptions {
  from: number
  to: number
  limit?: number
  offset?: number
  includeTasks?: boolean
}

export interface UsageTaskSummary {
  id: string
  name: string
  kind: string
  host: string
  category: string
  down: number
  up: number
  firstAt: number
  lastAt: number
}

export interface AggregatedUsage {
  from: number
  to: number
  totals: UsageAmount
  kinds: Record<string, UsageAmount>
  categories: Record<string, UsageAmount>
  hosts: Record<string, UsageAmount>
  hostsTruncated: boolean
  tasks: Paginated<UsageTaskSummary> | null
}

const MAX_HOSTS = 20

class AmountMap {
  private readonly values = new Map<string, UsageAmount>()

  add(key: string, amount: UsageAmount | undefined): void {
    if (!amount) return
    const current = this.values.get(key) || { down: 0, up: 0 }
    current.down += amount.down
    current.up += amount.up
    this.values.set(key, current)
  }

  sortedEntries(): Array<[string, UsageAmount]> {
    return [...this.values.entries()].sort(([keyA, a], [keyB, b]) => {
      const totalDiff = b.down + b.up - (a.down + a.up)
      if (totalDiff !== 0) return totalDiff
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0
    })
  }

  sortedObject(): Record<string, UsageAmount> {
    return Object.fromEntries(this.sortedEntries())
  }
}

export function aggregateUsage(
  snapshot: UsageSnapshot,
  options: AggregateUsageOptions
): AggregatedUsage {
  if (options.from > options.to) {
    throw new Error('The start time must not be after the end time.')
  }

  const totals: UsageAmount = { down: 0, up: 0 }
  const kinds = new AmountMap()
  const categories = new AmountMap()
  const hosts = new AmountMap()
  const taskAmounts = new Map<string, UsageAmount>()

  for (const hour of snapshot.hours) {
    if (hour.t < options.from || hour.t > options.to) continue
    totals.down += hour.down
    totals.up += hour.up
    for (const [key, amount] of Object.entries(hour.kinds)) kinds.add(key, amount)
    for (const [key, amount] of Object.entries(hour.categories)) categories.add(key, amount)
    for (const [key, amount] of Object.entries(hour.hosts)) hosts.add(key, amount)
    for (const [key, amount] of Object.entries(hour.tasks)) {
      if (!amount) continue
      const current = taskAmounts.get(key) || { down: 0, up: 0 }
      current.down += amount.down
      current.up += amount.up
      taskAmounts.set(key, current)
    }
  }

  const hostEntries = hosts.sortedEntries()
  const hostsTruncated = hostEntries.length > MAX_HOSTS
  const limitedHosts = Object.fromEntries(hostEntries.slice(0, MAX_HOSTS))

  let tasks: Paginated<UsageTaskSummary> | null = null
  if (options.includeTasks !== false) {
    const metadata = new Map(snapshot.tasks.map((task) => [task.id, task]))
    const taskItems: UsageTaskSummary[] = []
    for (const [id, amount] of taskAmounts) {
      const meta = metadata.get(id)
      if (!meta) continue
      taskItems.push({
        id: meta.id,
        name: redactText(meta.name),
        kind: meta.kind,
        host: redactText(meta.host),
        category: redactText(meta.category),
        down: amount.down,
        up: amount.up,
        firstAt: meta.firstAt,
        lastAt: meta.lastAt
      })
    }
    taskItems.sort((a, b) => {
      const totalDiff = b.down + b.up - (a.down + a.up)
      if (totalDiff !== 0) return totalDiff
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    tasks = paginate(taskItems, options.limit, options.offset)
  }

  return {
    from: options.from,
    to: options.to,
    totals,
    kinds: kinds.sortedObject(),
    categories: categories.sortedObject(),
    hosts: limitedHosts,
    hostsTruncated,
    tasks
  }
}
