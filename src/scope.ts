const canonical = (name: string) => (process.platform === 'win32' ? name.toLowerCase() : name)
// Swarm freezes file vs. directory permissions at planning time, before workers
// can replace a file with a directory. A plain array is the legacy path scope.
export type Scope = { owns?: string[]; directories?: string[] }
export function scopeMatcher(scope: Scope | string[]) {
  const paths = Array.isArray(scope) ? scope : scope.owns ?? []
  const owned = new Set(paths.map(canonical))
  const dirs = Array.isArray(scope) ? owned : new Set((scope.directories ?? []).map(canonical))
  return (name: string) => {
    const key = canonical(name)
    if (owned.has(key)) return true
    if (!dirs.size) return false
    for (let i = key.lastIndexOf('/'); i > 0; i = key.lastIndexOf('/', i - 1)) {
      const parent = key.slice(0, i)
      if (owned.has(parent) && dirs.has(parent)) return true
    }
    return false
  }
}
