#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'

// Set these before the CLI resolves its state directory, including for child commands.
process.env.SWARM_STUDIO_HOME ||= join(homedir(), '.swarm-studio-standalone')
process.env.SWARM_STUDIO_PORT ||= '0'
await import('../dist/cli.js')
