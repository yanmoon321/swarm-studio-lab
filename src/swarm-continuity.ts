import fs from 'node:fs'
import path from 'node:path'
import { jobs, type Job } from './jobs.js'
import { taskBaselines } from './policy.js'
import { captureDeliveries, unstagedSnapshot } from './runtime.js'
import { git, type VerifiedBase } from './swarm-checkout.js'
import { restoreProfile, restoreSandbox } from './swarm-sandbox.js'
import { sourcePath } from './swarm-work.js'
import { file, hash, text, type Repo } from './workspace.js'
import type { history } from './studio.js'

const clean = hash('\0')
const digest = /^[a-f0-9]{64}$/

// A previous publication can explain bytes, never grant access. Keep the
// private records and old conversations out of all new role contexts.
function ordinary(root: string, status: string[]) {
  const names = new Set<string>()
  for (const line of status) {
    const name = line.slice(3)
    if (!/^(?: M|\?\?) /.test(line) || !sourcePath(name) || names.has(name.toLowerCase()) ||
        /(?:^|\/)(?:node_modules|vendor|dist|target|__pycache__)\//i.test(name)) return false
    const st = fs.lstatSync(file(root, name))
    if (!st.isFile() || st.nlink !== 1) return false
    names.add(name.toLowerCase())
  }
  return names.size > 0
}

async function sealed(r: Repo, batch: string, group: Job[], head: string, read: typeof history) {
  const workspace = path.basename(r.state)
  const rows = await read(batch, workspace)
  const start = rows[0], intent = rows.at(-2), end = rows.at(-1)
  if (start?.type !== 'start' || start.workspace !== workspace || start.id !== batch ||
      rows.some((e,i) => e.run !== batch || e.seq !== i+1) ||
      intent?.type !== 'work' || intent.kind !== 'review' || intent.name !== 'verifier' ||
      !/^发布意图 · [a-f0-9]{64}$/.test(intent.detail) || end?.type !== 'done' || end.status !== 'done') return false
  const receipts = rows.filter(e => e.type === 'receipt')
  if (receipts.length !== group.length || new Set(receipts.map(e => e.id)).size !== receipts.length ||
      !group.every(j => receipts.some(e => e.id === j.id && e.provider === j.provider &&
        j.task === 'swarm:'+batch+'/'+e.name+'.md' && JSON.stringify(e.files) === JSON.stringify(j.owns)))) return false
  const dir = file(r.state, 'swarm/'+batch)
  const policy = rows.flatMap(e => e.type === 'work' && e.name === 'coordinator' && e.kind === 'read' ? [e.detail] : [])
  if (!restoreSandbox(dir,policy) || restoreProfile(dir,policy)?.tools !== 'all') return false
  const manifest = file(dir, 'candidate.json')
  const st = fs.lstatSync(manifest)
  if (!st.isFile() || st.nlink !== 1 || st.size > 4096) return false
  const candidate = JSON.parse(text(manifest))
  const audit = rows.flatMap(e => e.type === 'work' && e.kind === 'review' && e.name === 'verifier' &&
    e.detail.startsWith('全量写回清单已核对 · ') ? [e.detail] : []).at(-1)
  const checked = audit?.match(/^全量写回清单已核对 · ([1-9]\d*) 项 · 第 ([1-9]\d*) 轮 · ([a-f0-9]{24})$/)
  if (!checked || Number(checked[1]) > group.reduce((n,j) => n+j.owns!.length,0) ||
      Number(checked[2]) !== candidate.turn || !intent.detail.startsWith('发布意图 · '+checked[3])) return false
  return candidate.batch === batch && !candidate.assembling && candidate.head === head &&
    Number.isSafeInteger(candidate.turn) && candidate.turn >= 1 && candidate.submitted === group[0].snapshot
}

export async function verifiedBase(r: Repo, read: typeof history): Promise<VerifiedBase | undefined> {
  try {
    if (Object.keys(process.env).some(k => /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(k))) return
    const status = git(r.root,'status','--porcelain=v1','-z','--untracked-files=all').split('\0').filter(Boolean)
    if (!ordinary(r.root,status)) return
    const head = git(r.root,'rev-parse','--verify','HEAD^{commit}').trim()
    const names = new Set(status.map(s => s.slice(3)))
    const current = unstagedSnapshot(r,names)
    if (!current || current === clean) return
    const records = jobs(r).filter(j => j.root === r.root && !j.readOnly && j.allocation?.batch)
      .sort((a,b) => b.start.localeCompare(a.start))
    const pending = new Set(names)
    const used = new Set<Job>()
    const baseline = taskBaselines(r)
    let cursor = current
    // Follow exact before/after pairs back to a clean tree. A single matching
    // worker, an interrupted cohort or an unrelated dirty seed is insufficient.
    while (cursor !== clean) {
      const match = records.find(j => j.snapshot === cursor && !used.has(j))
      const batch = match?.allocation?.batch
      if (!match || !batch || !/^[a-f0-9-]{36}$/.test(batch) ||
          !match.initialSnapshot || !digest.test(match.initialSnapshot)) return
      const group = records.filter(j => j.allocation!.batch === batch)
      for (const j of group) {
        if (j.role !== 'build' || j.status !== 'done' || j.swarmPartition !== true || !j.end || j.confirmedAt !== j.end ||
            !j.evidence?.startsWith('A1:') || !j.owns?.length || j.directories?.length !== 0 ||
            j.allocation!.size !== group.length || !j.delivery || !digest.test(j.delivery) ||
            j.snapshot !== cursor || j.initialSnapshot !== match.initialSnapshot ||
            j.baseline !== j.revision || baseline(j.task) !== j.revision) return
        for (const n of j.owns) pending.delete(n)
      }
      if (!used.size && captureDeliveries(r,group,current).some((d,i) => d !== group[i].delivery)) return
      if (!await sealed(r,batch,group,head,read)) return
      for (const j of group) used.add(j)
      cursor = match.initialSnapshot
    }
    if (pending.size) return
    return {
      current,
      check(root: string, observed: string[]) {
        if (root !== r.root || JSON.stringify(status) !== JSON.stringify(observed) ||
            !ordinary(root,observed) || unstagedSnapshot(r,names) !== current) return false
        const now = taskBaselines(r)
        return [...used].every(j => now(j.task) === j.revision)
      },
    }
  } catch { return }
}
