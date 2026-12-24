import { migrateIndex } from './catalog-migration.js'
import { workerId } from './actor.js'
import {
  upgradePlatformKeys,
  hasYaml,
  saveProject,
  readProject,
  localYaml,
  readLocal,
  saveLocal,
} from './yaml-config.js'
import { hostArg, hosts, files, type Host } from './host-context.js'
import { hostStatus, syncHost, manifest, prepareCodex, type Plan } from './hosts.js'
import { documentTemplates, retiredTemplates } from './docs.js'
import { skillsInstalled, syncProjectSkills, syncSkills } from './skills.js'
import { migrateState, withInstallationLock } from './state-upgrade.js'
import { outstanding } from './jobs.js'
import { prepareInstructions } from './managed-instructions.js'
import { explainLegacyApproval, introduce } from './config-view.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { gitHooks } from './git-workflow.js'
import { config } from './config.js'
import { roleDefaults } from './roles.js'
import {
  type Repo,
  hasConfig,
  file,
  git,
  text,
  parse,
  hash,
  save,
  json,
  meta,
  locked,
  skill,
  records,
} from './workspace.js'
import { type Config, jsonSchema } from './schema.js'

const assets: Record<string, string> = {
  [meta + '/config.schema.json']: 'config.schema.json',
  ...Object.fromEntries(
    ['build', 'research', 'review', 'final', 'architect', 'spec-review'].map((k) => [
      meta + '/roles/' + k + '.md',
      'roles/' + k + '.md',
    ]),
  ),
  ...Object.fromEntries(
    documentTemplates.map((x) => [meta + '/templates/' + x + '.md', 'templates/' + x + '.md']),
  ),
}
function upgradeConfig(r: Repo, initial?: Config) {
  const project = hasYaml(r) ? undefined : (initial ?? readProject(r))
  if (project) {
    if (!initial) {
      // 2.4.1 generated a project-wide 60 minute limit. Local overrides stay separate.
      if (project.defaults.timeoutMinutes === 60) project.defaults.timeoutMinutes = null
      for (const role of Object.values(project.roles)) {
        Object.assign(role, { ...roleDefaults, ...role })
      }
      if (
        project.documents.handoff === 'docs/HANDOFF.md' &&
        !fs.existsSync(file(r.root, project.documents.handoff))
      )
        project.documents.handoff = 'auto'
    }
  }
  if (!fs.existsSync(localYaml(r)) && fs.existsSync(path.join(r.state, 'local.json')))
    saveLocal(r, readLocal(r))
  if (project) saveProject(r.root, project)
  upgradePlatformKeys(r)
}

function syncAssets(r: Repo, plan: Plan, remove: boolean, cfg?: Config) {
  const retired = [meta + '/WORKFLOW.md', ...retiredTemplates.map((n) => meta + '/templates/' + n + '.md')]
  for (const legacy of retired) {
    if (!plan.assets[legacy]) continue
    const f = file(r.root, legacy)
    if (fs.existsSync(f)) {
      if (hash(text(f).replace(/\r\n/g, '\n')) === plan.assets[legacy]) fs.unlinkSync(f)
      else console.warn('保留已修改的旧文件 ' + legacy)
    }
    delete plan.assets[legacy]
  }
  for (const name of Object.keys(assets)) file(r.root, name)
  for (const [name, src] of Object.entries(assets)) {
    if (!remove && !plan.full && src !== 'config.schema.json') continue
    if (cfg && src.startsWith('roles/') && !Object.hasOwn(cfg.roles, path.basename(src, '.md'))) continue
    const dst = file(r.root, name)
    if (fs.existsSync(dst)) {
      const normalized = text(dst).replace(/\r\n/g, '\n')
      if (hash(normalized) !== plan.assets[name]) {
        console.warn('保留现有文件 ' + name)
        continue
      }
      if (remove) {
        fs.unlinkSync(dst)
        continue
      }
    } else if (remove) continue
    const content =
      src === 'config.schema.json' ? jsonSchema() : text(file(skill, 'assets/' + src)).replace(/\r\n/g, '\n')
    if (!fs.existsSync(dst) || hash(content) !== plan.assets[name]) save(dst, content)
    plan.assets[name] = hash(content)
  }
}

export function install(r: Repo, action: string, args: string[], initial?: Config, claudeSkill = false) {
  const host = hostArg(args, action === 'init')
  if (workerId()) throw Error('执行者不管理项目接入')
  if (args.some((x) => !['--git-hooks', '--full', '--codex-hooks'].includes(x))) throw Error('未知安装选项')
  if (action !== 'init' && !fs.existsSync(file(r.root, manifest)))
    throw Error('未初始化，请先运行 agent-workflow init')
  return withInstallationLock(r, action, (current) =>
    applyInstall({ ...current, host }, action, args, initial, claudeSkill),
  )
}

function applyInstall(
  r: Repo,
  action: string,
  args: string[],
  initial: Config | undefined,
  claudeSkill: boolean,
) {
  const host = r.host
  const m = file(r.root, manifest),
    agents = file(r.root, 'AGENTS.md'),
    hooks = file(r.root, files.codex)
  const exists = fs.existsSync(m),
    remove = action === 'uninstall'
  const plan: Plan = exists
    ? parse(m)
    : {
        version: 1,
        assets: {},
        hooks: [],
        git: false,
        agents: false,
        createdAgents: !fs.existsSync(agents),
        createdHooks: !fs.existsSync(hooks),
      }
  if (!remove && !initial && !hasConfig(r.root)) throw Error('缺少配置，请先使用 init 选择策略')
  if (!remove) migrateState(r)
  const busy = exists && outstanding(r)
  if (busy) {
    console.warn(
      '已保留当前项目文件。请先处理派发 ' + busy.id + '，再运行 agent-workflow ' + action + ' 更新项目接入。',
    )
    return 'deferred'
  }
  const cfg = remove ? undefined : (initial ?? config(r))
  if (remove) {
    for (const h of hosts) {
      if (!plan.hosts?.[h]) continue
      const status = hostStatus(r, h)
      if (status.message) throw Error('请先修复 ' + h + ' 配置。' + status.message)
    }
  }
  const applyInstructions = prepareInstructions(agents, plan, remove)
  const applyCodex = prepareCodex(
    r,
    plan,
    remove,
    args.includes('--codex-hooks'),
    cfg?.preferences.confirmTools,
  )
  plan.full ||= args.includes('--full') || Object.keys(plan.assets).some((n) => n.includes('/templates/'))
  if (!remove) {
    plan.git ||= args.includes('--git-hooks')
  }
  if (!remove && exists) {
    migrateIndex(r)
    delete plan.assets[records.legacyIndex]
    delete plan.assets['docs/BACKLOG.md']
  }
  if (!remove) upgradeConfig(r, initial)
  syncAssets(r, plan, remove, cfg)
  applyInstructions()
  applyCodex()
  syncProjectSkills(r, plan, remove, claudeSkill)
  if (plan.git) {
    if (
      remove &&
      git(r.root, 'worktree', 'list', '--porcelain', '-z')
        .split('\0')
        .some((entry) => {
          if (!entry.startsWith('worktree ')) return false
          const dir = entry.slice(9)
          return path.relative(r.root, dir) !== '' && hasConfig(dir)
        })
    )
      console.warn('其他 worktree 仍配置了工作流，保留共享 Git 钩子')
    else gitHooks(r, remove)
  }
  for (const h of hosts) {
    if (!remove && host !== h && !plan.hosts?.[h]) continue
    if (!remove && h === 'codex' && plan.codex) continue
    try {
      syncHost(r, h, plan, remove)
    } catch (e) {
      if (remove) throw Error('卸载未完成，已保留清单。请核对 ' + h + '。' + (e as Error).message)
      console.warn('已保留 ' + h + ' 现有配置。' + (e as Error).message)
    }
  }
  if (remove) {
    fs.unlinkSync(m)
    console.log('已卸载。自定义文件、任务报告和实际文档保留。')
  } else {
    save(m, json(plan))
    if (action === 'update') explainLegacyApproval(r)
    if (!exists && action === 'init') introduce(r, config(r))
    if (host) console.log('主会话接入', host, hostStatus(r, host).state, '。宿主可能要求信任或重开会话。')
    console.log(
      '项目接入已完成。',
      plan.codex ? '可在 /hooks 中查看 Codex 钩子。' : '可通过 AGENTS.md 与命令行使用。',
    )
  }
  return undefined
}
export function ensureHost(r: Repo, host: Host) {
  if (workerId()) throw Error('执行者不管理项目接入')
  return locked(r.state, () => {
    const m = file(r.root, manifest)
    if (!fs.existsSync(m)) throw Error('请先运行 agent-workflow init')
    const status = hostStatus(r, host)
    if (
      status.state !== 'missing' &&
      (status.state !== 'installed' || skillsInstalled(r, host))
    )
      return status
    const busy = outstanding(r)
    if (busy)
      return {
        ...hostStatus(r, host),
        state: 'deferred',
        job: busy.id,
        message: '先接手并核验现有任务，保持工作树快照。可直接遵循本次返回的指引，收尾后再执行接入。',
      }
    const plan: Plan = parse(m)
    const before = json(plan)
    if (status.state === 'missing') syncHost(r, host, plan)
    syncSkills(r, plan, host)
    if (before !== json(plan)) save(m, json(plan))
    return hostStatus(r, host)
  })
}
