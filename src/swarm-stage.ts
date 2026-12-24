// This worker never runs a guest. It materializes disposable files without
// blocking the host event loop or inheriting a source file's permissions.
import fs from 'node:fs'
import path from 'node:path'
import { workerData } from 'node:worker_threads'

const refused = () => Error('不能安全投影 Windows 沙箱文件')
function inside(base: string, file: string) {
  const rel = path.relative(base, file)
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

// All files are new objects with inherited permissions. Never copy their
// security descriptors, ADS, hard link identities or absolute link targets.
function projection(deadline: number, cancel: Int32Array) {
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  let files = 0,
    bytes = 0
  function copy(src: string, dst: string) {
    if (Atomics.load(cancel, 0) || Date.now() >= deadline || ++files > 200000) throw refused()
    const st = fs.lstatSync(src, { bigint: true })
    if (
      !st.isFile() ||
      st.size > 512n * 1024n * 1024n ||
      fs.realpathSync.native(src) !== src ||
      (bytes += Number(st.size)) > 2 * 1024 * 1024 * 1024
    )
      throw refused()
    const input = fs.openSync(src, 'r')
    try {
      const opened = fs.fstatSync(input, { bigint: true })
      if (opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size) throw refused()
      const out = fs.openSync(dst, 'wx')
      try {
        let left = Number(st.size)
        while (left > 0) {
          if (Atomics.load(cancel, 0) || Date.now() >= deadline) throw refused()
          const n = fs.readSync(input, buffer, 0, Math.min(buffer.length, left), null)
          if (!n || fs.writeSync(out, buffer, 0, n) !== n) throw refused()
          left -= n
        }
      } finally {
        fs.closeSync(out)
      }
      if (fs.fstatSync(input, { bigint: true }).mtimeNs !== st.mtimeNs) throw refused()
    } finally {
      fs.closeSync(input)
    }
  }
  function tree(source: string, destination: string, type: 'project' | 'packages' | 'python') {
    if (
      !fs.lstatSync(source).isDirectory() ||
      fs.realpathSync.native(source) !== source ||
      inside(source, destination)
    )
      throw refused()
    const links: { target: string; dest: string }[] = []
    function visit(src: string, dst: string, depth: number) {
      if (
        depth > 96 ||
        Atomics.load(cancel, 0) ||
        Date.now() >= deadline ||
        ++files > 200000 ||
        fs.realpathSync.native(src) !== src
      )
        throw refused()
      fs.mkdirSync(dst)
      for (const child of fs.readdirSync(src, { withFileTypes: true })) {
        const name = child.name
        if (/^\.git$/i.test(name)) continue
        if (/[:\\/]|[. ]$/.test(name)) throw refused()
        if (
          type === 'python' &&
          /^(?:__pycache__|site-packages|test|tests|idlelib|tkinter|turtledemo|ensurepip)$/i.test(name)
        )
          continue
        const from = path.join(src, name),
          to = path.join(dst, name)
        if (child.isSymbolicLink()) {
          if (type !== 'packages') throw refused()
          const target = fs.realpathSync.native(from)
          if (!inside(source, target)) throw refused()
          if (fs.lstatSync(target).isFile()) copy(target, to)
          else links.push({ target: path.join(destination, path.relative(source, target)), dest: to })
        } else if (child.isDirectory()) visit(from, to, depth + 1)
        else if (type !== 'python' || /\.(?:py|dll|pyd|pem|txt|dat)$/i.test(name)) copy(from, to)
      }
    }
    visit(source, destination, 0)
    for (const { target, dest } of links) {
      if (
        !inside(destination, target) ||
        fs.realpathSync.native(target) !== target ||
        !fs.lstatSync(target).isDirectory()
      )
        throw refused()
      fs.symlinkSync(target, dest, 'junction')
    }
  }
  return { copy, tree }
}

type Plan = {
  dir: string
  runtime: string
  image?: string
  root?: string
  packages?: string
  node: boolean
  deadline: number
  cancel: Int32Array
}
function stage({ dir, runtime, image, root, packages, node, deadline, cancel }: Plan) {
  const bin = path.join(dir, 'bin'),
    work = path.join(dir, 'work'),
    deps = path.join(dir, 'node_modules')
  const { tree, copy } = projection(deadline, cancel)
  const host = path.dirname(runtime)
  if ((root && inside(root, runtime)) || (packages && inside(packages, runtime))) throw refused()
  if (!image) {
    // No project or mutable state in the shared runtime.
    if (root || packages) throw refused()
    fs.mkdirSync(bin)
    if (node) {
      copy(runtime, path.join(bin, 'node.exe'))
      return
    }
    for (const folder of ['Lib', 'DLLs']) tree(path.join(host, folder), path.join(bin, folder), 'python')
    copy(runtime, path.join(bin, 'python.exe'))
    let library = ''
    for (const name of fs.readdirSync(host)) {
      if (!/^(?:python3(?:\d\d)?|vcruntime140(?:_1)?)\.dll$/i.test(name)) continue
      copy(path.join(host, name), path.join(bin, name))
      if (/^python3\d\d\.dll$/i.test(name)) library = name.slice(0, -4)
    }
    if (!library) throw refused()
    fs.writeFileSync(path.join(bin, library + '._pth'), '.\nLib\nDLLs\n', { flag: 'wx' })
    return
  }
  if (root) tree(root, work, 'project')
  else fs.mkdirSync(work)
  if (packages) tree(packages, deps, 'packages')
}

stage(workerData)
