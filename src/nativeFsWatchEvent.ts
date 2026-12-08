export type NativeFsWatchPathEvent = {
  eventType?: string
  filename?: string
}

function normalizePath(value: string): string {
  let normalized = value.replace(/\\/g, '/')
  if (normalized.startsWith('/') && /^\/[a-zA-Z]:\//.test(normalized)) {
    normalized = normalized.slice(1)
  }
  return normalized
}

/** History atomically replaces files from the same directory. Its staging files are private. */
export function isWorkspaceHistoryTemporaryFile(value: string): boolean {
  const name = normalizePath(value).split('/').at(-1) ?? ''
  return /^\.aily-vfs-\d+-[a-f0-9]{8}\.tmp$/.test(name) || /^.+\.aily-vfs-\d+-[a-z0-9]{8}$/.test(name)
}

/** 抑制宿主 watcher 对当前文件提供器写盘操作的短期回声。 */
export class NativeFsWatchEchoSuppressor {
  private readonly recentUntilByPath = new Map<string, number>()

  constructor(
    private readonly windowMs = 500,
    private readonly now: () => number = Date.now
  ) {}

  mark(path: string): void {
    const now = this.now()
    this.prune(now)
    this.recentUntilByPath.set(normalizePath(path), now + this.windowMs)
  }

  forget(path: string): void {
    this.recentUntilByPath.delete(normalizePath(path))
  }

  shouldSuppress(path: string): boolean {
    const key = normalizePath(path)
    const now = this.now()
    const until = this.recentUntilByPath.get(key) ?? 0
    if (until <= now) {
      this.recentUntilByPath.delete(key)
      return false
    }
    return true
  }

  private prune(now: number): void {
    for (const [path, until] of this.recentUntilByPath) {
      if (until <= now) this.recentUntilByPath.delete(path)
    }
  }
}

/**
 * 将宿主 `fs.watch` 事件还原为工作区绝对路径。
 *
 * macOS 的递归 watcher 在子目录变化时会额外上报一次工作区目录名；该事件表示
 * watch 根本身，并不是同名子文件。错误事件也不能伪装成根目录文件变化。
 */
export function resolveNativeFsWatchTargetPath(
  watchRoot: string,
  event: NativeFsWatchPathEvent,
): string | undefined {
  const root = normalizePath(watchRoot).replace(/\/$/, '')
  if (!root || event.eventType?.toLowerCase() === 'error') {
    return undefined
  }

  const filename = normalizePath(event.filename ?? '').replace(/^\.\//, '').replace(/\/$/, '')
  if (!filename) {
    return root
  }
  if (filename.startsWith('/') || /^[a-zA-Z]:\//.test(filename)) {
    return filename
  }

  const rootName = root.slice(root.lastIndexOf('/') + 1)
  if (event.eventType?.toLowerCase() === 'change' && filename === rootName) {
    return root
  }
  return `${root}/${filename}`
}

/**
 * VS Code needs the file event to reload an open model and the parent event to
 * refresh Explorer. Atomic replacement is reported as rename on Windows.
 */
export function resolveNativeFsWatchRefreshPaths(
  watchRoot: string,
  event: NativeFsWatchPathEvent,
): string[] {
  const target = resolveNativeFsWatchTargetPath(watchRoot, event)
  if (!target || isWorkspaceHistoryTemporaryFile(target)) return []
  if (event.eventType?.toLowerCase() !== 'rename') return [target]

  const root = normalizePath(watchRoot).replace(/\/$/, '')
  if (target === root) return [target]
  const parent = target.slice(0, target.lastIndexOf('/')) || root
  return parent === target ? [target] : [target, parent]
}

/**
 * Explorer only re-lists folders for ADDED/DELETED events, and one event for a
 * folder covers everything beneath it, so a burst like an npm extraction needs
 * just its shallowest paths classified.
 */
export function collapseNativeFsWatchPaths(paths: Iterable<string>, limit = 64): string[] {
  const unique = [...new Set([...paths].map(path => normalizePath(path).replace(/\/$/, '')))]
    .filter(Boolean)
    .sort((left, right) => left.split('/').length - right.split('/').length || left.localeCompare(right))
  const kept = new Set<string>()
  for (const path of unique) {
    if (kept.size >= limit) break
    let ancestor = path
    let covered = false
    while (!covered && ancestor.lastIndexOf('/') > 0) {
      ancestor = ancestor.slice(0, ancestor.lastIndexOf('/'))
      covered = kept.has(ancestor)
    }
    if (!covered) kept.add(path)
  }
  return [...kept]
}

/** Windows drive roots are case-insensitive and must not advertise otherwise. */
export function isCaseSensitiveNativeFsRoot(root: string): boolean {
  return !/^[a-zA-Z]:\//.test(normalizePath(root))
}
