// Local discovery only. No compiler host, project plugins, provider or write grant.
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import ts from 'typescript'
import {git} from '../dist/swarm-checkout.js'
import {sourcePath,sourceView} from '../dist/swarm-work.js'

const budget = 8192
const usage = 'node scripts/swarm-locate.mjs <Git 根目录> <导出名...> [--excerpt]'

// Use the index for inexpensive discovery. Read and filter the working file
// again before reporting a definition. Never run code from the target repo.
export function locate(directory, symbols, excerpt = false) {
  const names = [...new Set(symbols)]
  if (!directory || !names.length || names.length > 12 ||
      names.some(n => !/^[$_\p{ID_Start}][$_\p{ID_Continue}]{0,127}$/u.test(n))) throw Error(usage)
  const root = fs.realpathSync.native(directory)
  if (git(root,'rev-parse','--show-prefix').trimEnd()) throw Error('需要 Git 工作区根目录')
  const index = git(root,'ls-files','-v','--stage','-z').split('\0').filter(Boolean)
  if (index.length > 50000) throw Error('请缩小检索仓库，最多 50000 项')
  const files = new Set()
  for (const row of index) {
    const name = row.match(/^H 100(?:644|755) [a-f0-9]+ 0\t(.+\.[cm]?[jt]sx?)$/i)?.[1]
    if (row.startsWith('H ') && name && sourcePath(name) &&
        !/(?:^|\/)(?:node_modules|vendor|dist|target)\//i.test(name)) files.add(name)
  }
  let hits = ''
  try {
    hits = git(root,'grep','--cached','--no-textconv','-I','-l','-z','-F',...names.flatMap(n=>['-e',n]),'--',
      ...['js','jsx','ts','tsx','mjs','mts','cjs','cts'].map(ext=>':(icase)*.'+ext))
  } catch (error) {
    if (error.status !== 1 || error.stderr?.length || error.stdout?.length) throw error
  }
  const candidates = hits.split('\0').filter(n => files.has(n))
  if (candidates.length > 512) throw Error('匹配文件过多，请使用更具体的导出名')
  const results = new Map(names.map(n => [n,[]]))
  let remaining = budget, skipped = 0
  for (const name of candidates) {
    // The ordinary 96 KiB file limit and whole-file secret checks apply
    // even when the output contains only a small declaration.
    const safe = sourceView(root,[name],196608)
    if (!safe) { skipped++; continue }
    const [[,body]] = JSON.parse(safe)
    const unit = ts.createSourceFile(name,body,ts.ScriptTarget.Latest,false)
    if (unit.parseDiagnostics.length) { skipped++; continue }
    const imports = unit.statements.filter(ts.isImportDeclaration)
    const matches = new Map()
    for (const s of unit.statements) {
      if (!s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)) continue
      const declarations = ts.isVariableStatement(s) ? s.declarationList.declarations : [s]
      for (const d of declarations) {
        if (!d.name || !ts.isIdentifier(d.name) || !results.has(d.name.text)) continue
        const key = d.name.text
        if (!matches.has(key)) matches.set(key,new Set())
        matches.get(key).add(s)
      }
    }
    for (const [key,statements] of matches) {
      const lines = [...statements].map(s => unit.getLineAndCharacterOfPosition(s.getStart(unit)).line+1)
      const item = {file:name,lines}
      if (excerpt) {
        const rows = [...imports,...statements].sort((a,b)=>a.pos-b.pos)
        const text = rows.map(s=>s.getFullText(unit)).join('\n')
        const view = sourceView('',[name],remaining,new Map([[name,text]]))
        if (view) {
          item.excerpt = text
          remaining -= Buffer.byteLength(view)
        }
      }
      results.get(key).push(item)
    }
  }
  return {candidates:candidates.length,skipped,results:Object.fromEntries(results)}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root,...args] = process.argv.slice(2)
  const excerpt = args.at(-1) === '--excerpt'
  if (excerpt) args.pop()
  try {
    console.log(JSON.stringify(locate(root,args,excerpt),null,2))
  } catch (error) {
    console.error(error.status !== undefined || error.code ? '无法读取 Git 工作区' : error.message)
    process.exitCode = 1
  }
}
