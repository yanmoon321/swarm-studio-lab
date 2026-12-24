import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const binary = 'agent-workflow-swarm' + (process.platform === 'win32' ? '.exe' : '')
const target = process.env.CARGO_TARGET_DIR || path.resolve('swarm/target')
execFileSync(
  'cargo',
  ['build', '--release', '--locked', '--manifest-path', 'swarm/Cargo.toml', '--target-dir', target],
  { stdio: 'inherit' },
)
mkdirSync('dist', { recursive: true })
writeFileSync('web/protocol.d.ts', execFileSync(path.resolve(target, 'release', binary), ['types']))
copyFileSync(path.join(target, 'release', binary), path.join('dist', binary))
