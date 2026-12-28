import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, '.test-dist')

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  return result.status ?? 1
}

rmSync(outDir, { recursive: true, force: true })
let exitCode = 1
try {
  exitCode = run([join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.test.json'])
  if (exitCode === 0) {
    exitCode = run([
      '--test',
      join(outDir, 'tests/pulse-sync.test.js'),
      join(outDir, 'tests/net-guard.test.js'),
      join(outDir, 'tests/share-security.test.js')
    ])
  }
} finally {
  rmSync(outDir, { recursive: true, force: true })
}
process.exit(exitCode)
