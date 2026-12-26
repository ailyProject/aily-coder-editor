import type * as vscode from 'vscode'
import { ExtensionHostKind, registerExtension } from '@codingame/monaco-vscode-api/extensions'
import { coderUseEmbedHostNativeFsBridge } from '../coderEmbedEnv.js'
import {
  getHostEmbedContext,
  mergeBoardProfileIntoSnapshot,
  onHostEmbedContextChanged,
  requestHostClipboardWriteText,
  requestHostOpenLibraryManager,
  type HostBoardProfileV1,
  type HostEmbedContextV1,
  type HostPlatformPackageV1
} from '../hostEmbedContext.js'
import {
  buildBoardListSpecFromHost,
  openAilyBoardListEditor
} from './ailyBoardListEditor.workbench.js'
import {
  AILY_COMPONENT_LIBRARY_CONTAINER_ID,
  AILY_COMPONENT_LIBRARY_VIEW_ID,
  openAilyComponentLibraryPanel,
  registerAilyComponentLibraryView,
  toggleAilyComponentLibraryPanel
} from './ailyComponentLibraryView.js'
import { libraryStrings } from './ailyComponentLibraryI18n.js'
import { libraryEntryIssue } from './cppBlockly/libraryCatalog.js'
import { initialHostLanguage, workbenchUiStrings } from './ailyWorkbenchI18n.js'
import { ailyViewCommandStrings } from './ailyViewCommandI18n.js'
import { isWorkspaceHistoryTemporaryFile } from '../nativeFsWatchEvent.js'
import { AilyViewFileNotes } from './ailyViewFileNotes.js'
import { onDidImportDroppedFiles } from './fileDrop.workbench.js'
import {
  startVirtualTreeInlineRename,
  validateRenameEntryName
} from './ailyViewInlineRename.js'
import {
  shouldRefreshBuildOutputsNativeWatch,
  shouldRefreshStartHereNativeWatch,
  startWorkspaceNativeWatch,
  statAbsolutePathViaHost,
  writeNativeCompileEntryManifest
} from '../parentBackedNativeFs.js'
import {
  AILY_LIBRARY_RECEIPT_FILE,
  ARDUINO_LIBRARY_RECEIPT_FILE,
  CODER_LOCAL_LIBRARY_RECEIPT_FILE,
  classifyWorkspaceLibrarySource,
  iconForLibraryTreeSource,
  LOCAL_LIBRARY_PACKAGE_FILE,
  type LibraryTreeSource,
  type LibraryRemovalTarget,
  packageLibraryRemovalTarget,
  workspaceLibraryRemovalTarget
} from './ailyLibrarySource.js'
import {
  listAilyLibraryProjections,
  type ProjectDirectoryEntry
} from './ailyLibraryProjection.js'

// Aily View 节点模型
// 字段语义与 docs/aily-code工程视图与信息架构设计.md §4 完全一致
// 该文件仅负责按"蓝图"渲染逻辑工程树，不直接消费真实文件系统
// 当后端 getAilyViewTree(projectId) 就绪后，应替换 ailyViewBlueprint 为远端返回的节点模型

type TreeNodeType =
  | 'group'
  | 'file'
  | 'directory'
  | 'property'
  | 'status'
  | 'artifact-group'
  | 'virtual-file'

type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

interface TreeBadge {
  readonly id: string
  readonly text: string
  readonly tone: BadgeTone
  readonly priority: number
}

/** 单条编译产物（虚拟树节点） */
type BuildArtifactEntry = {
  readonly label: string
  readonly abs?: string
  readonly rel?: string
}

/** Angular 写入的 hints 与宿主 postMessage 共用形状 */
type BuildOutputsHint = {
  buildPath?: string
  artifacts: BuildArtifactEntry[]
}

interface ProjectTreeNode {
  readonly id: string
  readonly type: TreeNodeType
  readonly label: string
  // 节点辅助说明；用于 tooltip 与未来右侧详情面板
  readonly description?: string
  // codicon token，例如 `home`、`folder-library`
  readonly icon: string
  // 相对工程根的路径（仅 file / directory / virtual-file 有意义）
  readonly path?: string
  /** 磁盘绝对路径（固件等工作区外文件；打开/访达/复制时优先使用） */
  readonly absolutePath?: string
  readonly expandable: boolean
  readonly expandedByDefault: boolean
  // 顶层节点是否默认渲染；Generated 在 MVP 高级模式开启前不展示
  readonly visible: boolean
  readonly badges?: readonly TreeBadge[]
  readonly children?: readonly ProjectTreeNode[]
}

const AILY_VIEW_ID = 'ailyView'

/** 合并宿主 postMessage 与 hints 中的产物列表（按绝对路径去重，保持写入顺序） */
function mergeBuildArtifactsFromHostAndHint(
  hostCtx: HostEmbedContextV1 | null,
  hint: BuildOutputsHint
): BuildArtifactEntry[] {
  const out: BuildArtifactEntry[] = []
  const seen = new Set<string>()

  const push = (label: string, abs?: string, rel?: string): void => {
    const absTrim = abs?.trim()
    const relTrim = rel?.trim()
    const key = absTrim ?? relTrim
    if (!key || !label.trim() || seen.has(key)) {
      return
    }
    seen.add(key)
    out.push({
      label: label.trim(),
      ...(absTrim ? { abs: absTrim } : {}),
      ...(relTrim ? { rel: relTrim.replace(/\\/g, '/') } : {})
    })
  }

  const fromHost = hostCtx?.buildArtifacts
  if (fromHost != null) {
    for (const artifact of fromHost) {
      push(artifact.label, artifact.absPath, artifact.relPath)
    }
  }
  if (hostCtx?.mainHexAbsPath?.trim()) {
    push('main.hex', hostCtx.mainHexAbsPath, hostCtx.mainHexRelPath)
  }

  for (const artifact of hint.artifacts) {
    push(artifact.label, artifact.abs, artifact.rel)
  }

  return out
}

/** 与 Angular code-editor-pro 中 AILY_EMBED_OS_REVEAL_CHANNEL 须一致（Worker 兜底用 BroadcastChannel） */
const AILY_EMBED_OS_REVEAL_CHANNEL = 'aily-embed-os-reveal'

/**
 * 与 setup.common 中转用的 postMessage 通道一致；
 * LocalProcess 扩展共享主线程 window，可直接 postMessage 给 Angular 父窗口，避免 BroadcastChannel 异步派发与 close 之间的竞b态。
 */
const AILY_CODER_EDITOR_REVEAL_IN_OS_PM = 'aily-coder-editor-reveal-in-os'

// 命令清单：与 docs/aily-code工程视图与信息架构设计.md §7 严格对齐
// 命令 id 用前缀 `ailyView.`，未来切换到 performTreeAction(nodeId, actionId) 时按 actionId 平滑替换
const COMMANDS = {
  // §7.1 通用菜单
  open: 'ailyView.open',
  openFolder: 'ailyView.openFolder',
  revealInFilesView: 'ailyView.revealInFilesView',
  copyRelativePath: 'ailyView.copyRelativePath',
  editFileNote: 'ailyView.editFileNote',
  // §7.2 工程源码操作
  setAsMainEntry: 'ailyView.setAsMainEntry',
  rename: 'ailyView.rename',
  // §7.2 真实目录额外
  newFile: 'ailyView.newFile',
  newFolder: 'ailyView.newFolder',
  // §7.2 package.json project configuration
  openVisualConfig: 'ailyView.openVisualConfig',
  openAsJson: 'ailyView.openAsJson',
  validateConfig: 'ailyView.validateConfig',
  regenerateLockFile: 'ailyView.regenerateLockFile',
  // §7.2 Board property
  openSettings: 'ailyView.openSettings',
  changeValue: 'ailyView.changeValue',
  revealBackingConfig: 'ailyView.revealBackingConfig',
  // §7.2 Installed Libraries / Platform Packages
  addDependency: 'ailyView.addDependency',
  refreshPackages: 'ailyView.refreshPackages',
  openDependencyPanel: 'ailyView.openDependencyPanel',
  toggleLibraryPanel: 'ailyView.toggleLibraryPanel',
  uninstallLibrary: 'ailyView.uninstallLibrary',
  // §7.2 Package Status
  retryResolve: 'ailyView.retryResolve',
  showResolutionLog: 'ailyView.showResolutionLog',
  openLockFile: 'ailyView.openLockFile',
  // §7.2 Build Outputs
  buildDebug: 'ailyView.buildDebug',
  buildRelease: 'ailyView.buildRelease',
  buildSimulator: 'ailyView.buildSimulator',
  clean: 'ailyView.clean',
  // §7.2 Generated
  revealGeneratedSources: 'ailyView.revealGeneratedSources',
  revealBridgeFiles: 'ailyView.revealBridgeFiles',
  openCompileCommands: 'ailyView.openCompileCommands',
  /** 虚拟 Board：在内嵌编辑区打开「列表」型自定义面板 */
  openBoardProperty: 'ailyView.openBoardProperty',
  // 内部占位：其余 property / status 节点的默认单击行为
  showNodeInfo: 'ailyView.showNodeInfo'
} as const

/** 虚拟 Board：单击打开列表型自定义编辑器（非切换弹窗） */
function isBoardListNode(node: ProjectTreeNode | undefined): boolean {
  return node?.type === 'property' && node.id === 'board'
}

/** 将宿主 boardProfile 合并进树节点 description（仅 Board） */
function withHostBoardDescription(node: ProjectTreeNode): ProjectTreeNode {
  if (!isBoardListNode(node)) {
    return node
  }
  const bp = getHostEmbedContext()?.boardProfile
  const desc = bp?.boardNickname?.trim() || bp?.boardName?.trim()
  if (desc == null || desc.length === 0) {
    return node
  }
  return { ...node, description: desc }
}

// 工程视图节点蓝图：只保留用户源码、工程配置与项目库三个入口。
// Aily View 的直属节点默认展开；更深层的真实目录仍由用户按需展开。
// User View 直接映射磁盘目录；Library 合并本地库与已安装 Aily 库的虚拟映射；Config 收纳根 package.json 工程配置。
const initialAilyViewLanguage = getHostEmbedContext()?.meta?.lang || initialHostLanguage()
const initialAilyViewCopy = workbenchUiStrings(initialAilyViewLanguage).ailyView
const initialAilyViewCommands = ailyViewCommandStrings(initialAilyViewLanguage)

const ailyViewBlueprint: readonly ProjectTreeNode[] = [
  {
    id: 'user-view',
    type: 'directory',
    label: initialAilyViewCopy.userView,
    icon: 'files',
    path: 'sketch/src',
    expandable: true,
    expandedByDefault: true,
    visible: true
  },
  {
    id: 'config',
    type: 'group',
    label: initialAilyViewCopy.config,
    icon: 'settings-gear',
    expandable: true,
    expandedByDefault: true,
    visible: true,
    children: [
      {
        id: 'package-json',
        type: 'file',
        label: 'package.json',
        icon: 'json',
        path: 'package.json',
        expandable: false,
        expandedByDefault: false,
        visible: true
      }
    ]
  },
  {
    id: 'library',
    type: 'directory',
    label: initialAilyViewCopy.library,
    icon: 'folder-library',
    path: 'sketch/libraries',
    expandable: true,
    expandedByDefault: true,
    visible: true
  }
]

/** 工程根下 node_modules 相对路径 */
const NODE_MODULES_REL = 'node_modules'

/** Coder 本地库源码根；每个直接子目录是一份库。 */
const COMPONENTS_REL = 'sketch/libraries'

/** User View 直接镜像的源码目录。 */
const SRC_REL = 'sketch/src'

/** Start Here 动态 .cpp 节点 id 前缀：`entry-src-<path-with-slashes-as-dashes>` */
const ENTRY_SRC_NODE_PREFIX = 'entry-src-'

/** Installed Libraries 无依赖时的占位节点 id（§9.4） */
const INSTALLED_LIBRARIES_EMPTY_ID = 'installed-libraries-empty'

/** Library 无本地库或可映射 Aily 库时的占位节点 id */
const COMPONENT_LIBRARIES_EMPTY_ID = 'component-libraries-empty'

/** Platform Packages 未解析到主板平台依赖时的占位节点 id（§9.4） */
const PLATFORM_PACKAGES_EMPTY_ID = 'platform-packages-empty'

/** Platform Packages 动态子节点 id 前缀 */
const PLATFORM_PKG_NODE_PREFIX = 'platform-pkg-'

/** node_modules 顶层扫描时跳过的目录 */
const NODE_MODULES_SKIP = new Set(['.bin', '.cache'])

/** §9.4 Installed Libraries 空状态文案 */
const INSTALLED_LIBRARIES_EMPTY: ProjectTreeNode = {
  id: INSTALLED_LIBRARIES_EMPTY_ID,
  type: 'status',
  label: initialAilyViewCopy.noExternalLibraries,
  icon: 'info',
  description: NODE_MODULES_REL,
  expandable: false,
  expandedByDefault: false,
  visible: true
}

/** Library 空状态文案 */
const COMPONENT_LIBRARIES_EMPTY: ProjectTreeNode = {
  id: COMPONENT_LIBRARIES_EMPTY_ID,
  type: 'status',
  label: initialAilyViewCopy.noProjectLibraries,
  icon: 'info',
  description: COMPONENTS_REL,
  expandable: false,
  expandedByDefault: false,
  visible: true
}

/** §9.4 Platform Packages 空状态文案 */
const PLATFORM_PACKAGES_EMPTY: ProjectTreeNode = {
  id: PLATFORM_PACKAGES_EMPTY_ID,
  type: 'status',
  label: initialAilyViewCopy.noPlatformPackages,
  icon: 'info',
  description: 'sdk / compiler / tools',
  expandable: false,
  expandedByDefault: false,
  visible: true
}

/** 平台包节点 codicon：与一级 Board 节点语义区分 */
function iconForPlatformPackageKind(kind: HostPlatformPackageV1['kind']): string {
  if (kind === 'sdk') {
    return 'server-process'
  }
  if (kind === 'compiler') {
    return 'tools'
  }
  return 'wrench'
}

/** 树标题：tool-ctags@5.8.0（与 Angular platform-packages.utils 一致） */
function formatPlatformPackageTreeLabel(entry: HostPlatformPackageV1): string {
  const shortName = entry.packageName.replace(/^@aily-project\//, '')
  const ver = entry.version?.trim()
  if (ver) {
    return `${shortName}@${ver}`
  }
  return entry.label?.trim() || shortName
}

function isPlatformPackageProjectNode(node: ProjectTreeNode | undefined): boolean {
  return node?.id.startsWith(PLATFORM_PKG_NODE_PREFIX) === true
}

function isRenameTargetDirectory(element: ExplorerTreeElement | undefined): boolean {
  if (element?.kind === 'fs') {
    return element.isDirectory
  }
  if (element?.kind === 'project') {
    return element.node.type === 'directory'
  }
  return false
}

/** 平台包条目：左键仅选中，右键 Open Folder 才在系统中打开真实目录 */
function platformPackageToTreeNode(entry: HostPlatformPackageV1): ProjectTreeNode {
  const displayLabel = formatPlatformPackageTreeLabel(entry)
  const diskHint = entry.diskDirName?.trim()
  return {
    id: `${PLATFORM_PKG_NODE_PREFIX}${entry.id}`,
    type: 'directory',
    label: displayLabel,
    icon: iconForPlatformPackageKind(entry.kind),
    description: diskHint && diskHint.length > 0 ? diskHint : undefined,
    absolutePath: entry.absolutePath,
    expandable: false,
    expandedByDefault: false,
    visible: true
  }
}

/** 来自磁盘 node_modules 的动态子节点（挂在 Installed Libraries 或包目录下） */
type FsTreeElement = {
  readonly kind: 'fs'
  /** 相对工程根的路径。 */
  readonly relPath: string
  readonly label: string
  readonly isDirectory: boolean
  readonly inUserView?: boolean
  /** 是否为 Installed Libraries 下的顶层包（用于 package 图标） */
  readonly isTopLevelPackage: boolean
  /** Library 下一级库的来源；用于库图标与根节点菜单。 */
  readonly librarySource?: LibraryTreeSource
  readonly libraryWarning?: string
  readonly libraryRemovalTarget?: LibraryRemovalTarget
  readonly description?: string
}

// 提供给 TreeDataProvider：蓝图静态节点 + node_modules 动态节点
type ExplorerTreeElement =
  | { readonly kind: 'project'; readonly node: ProjectTreeNode }
  | FsTreeElement

function fileNotePath(element?: ExplorerTreeElement): string | undefined {
  if (element?.kind === 'fs' && !element.isDirectory) return element.relPath
  if (element?.kind === 'project' && element.node.type === 'file' && !element.node.absolutePath) {
    return element.node.path
  }
  return undefined
}

/** 蓝图静态文件节点重命名后的运行时覆盖（label + path） */
const blueprintPathOverrides = new Map<string, { label: string; path: string }>()

/** Start Here 下由 src/ 扫描得到的 .cpp 节点（id → 节点） */
const dynamicSrcCppEntryNodes = new Map<string, ProjectTreeNode>()

function entryNodeIdForRelPath(relPath: string): string {
  return `${ENTRY_SRC_NODE_PREFIX}${fsContextSuffix(relPath)}`
}

function isSrcCppEntryNodeId(id: string): boolean {
  return id.startsWith(ENTRY_SRC_NODE_PREFIX)
}

function compileEntryPath(element?: ExplorerTreeElement): string | undefined {
  const path = element?.kind === 'fs' && !element.isDirectory && element.inUserView
    ? element.relPath
    : element?.kind === 'project' && isSrcCppEntryNodeId(element.node.id)
      ? element.node.path
      : undefined
  return path != null && /\.(cpp|ino)$/i.test(path) ? path : undefined
}

interface ProjectEntryManifest {
  type?: string
  entry?: string
  arduinoSketch?: boolean
}

function projectEntryInWorkspace(manifest: ProjectEntryManifest): string | undefined {
  const entry = (typeof manifest.entry === 'string' && manifest.entry.trim()) ||
    (manifest.type === 'coder' ? 'src/main.cpp' : undefined)
  return entry ? `${manifest.arduinoSketch === true ? '' : 'sketch/'}${entry.replace(/\\/g, '/').replace(/^\/+/, '')}` : undefined
}

/** 读取 package.json 中的默认编译入口，并转换为相对工程根的 sketch 路径。 */
async function readProjectPackageEntry(vscodeApi: typeof vscode): Promise<string | undefined> {
  const root = vscodeApi.workspace.workspaceFolders?.[0]?.uri
  if (root == null) {
    return undefined
  }
  try {
    const uri = vscodeApi.Uri.joinPath(root, 'package.json')
    const raw = await vscodeApi.workspace.fs.readFile(uri)
    return projectEntryInWorkspace(JSON.parse(new TextDecoder('utf-8').decode(raw)) as ProjectEntryManifest)
  } catch {
    return undefined
  }
}

/** 递归列出 sketch/src/ 下全部 .cpp（相对工程根）。 */
async function listSrcCppRelPaths(vscodeApi: typeof vscode): Promise<string[]> {
  const root = vscodeApi.workspace.workspaceFolders?.[0]?.uri
  if (root == null) {
    return []
  }

  const out: string[] = []

  const walk = async (relDir: string): Promise<void> => {
    const segments = relDir.split('/').filter((s) => s.length > 0)
    const dirUri = vscodeApi.Uri.joinPath(root, ...segments)
    let entries: [string, vscode.FileType][]
    try {
      entries = await vscodeApi.workspace.fs.readDirectory(dirUri)
    } catch {
      return
    }
    for (const [name, fileType] of entries) {
      if (name.startsWith('.')) {
        continue
      }
      const childRel = relDir.length > 0 ? `${relDir}/${name}` : name
      if (isFsDirectory(vscodeApi, fileType)) {
        await walk(childRel)
      } else if (name.toLowerCase().endsWith('.cpp')) {
        out.push(childRel.replace(/\\/g, '/'))
      }
    }
  }

  await walk(SRC_REL)
  return out
}

function sortCppEntryRelPaths(paths: readonly string[], mainEntry?: string): string[] {
  const main = mainEntry?.replace(/\\/g, '/')
  return [...paths].sort((a, b) => {
    if (main != null && main.length > 0) {
      if (a === main) {
        return -1
      }
      if (b === main) {
        return 1
      }
    }
    return a.localeCompare(b)
  })
}

function buildSrcCppEntryNode(relPath: string, mainEntry?: string): ProjectTreeNode {
  const norm = relPath.replace(/\\/g, '/')
  const label = norm.split('/').pop() ?? norm
  const isMain = mainEntry != null && norm === mainEntry.replace(/\\/g, '/')
  return {
    id: entryNodeIdForRelPath(norm),
    type: 'file',
    label,
    icon: 'file-code',
    path: norm,
    expandable: false,
    expandedByDefault: false,
    visible: true,
    ...(isMain
      ? {
          badges: [
            {
              id: 'main-entry',
              text: 'Entry',
              tone: 'info' as BadgeTone,
              priority: 10
            }
          ]
        }
      : {})
  }
}

async function buildStartHereCppEntryNodes(vscodeApi: typeof vscode): Promise<ProjectTreeNode[]> {
  const mainEntry = await readProjectPackageEntry(vscodeApi)
  const rawPaths = await listSrcCppRelPaths(vscodeApi)
  const paths = sortCppEntryRelPaths(rawPaths, mainEntry)
  dynamicSrcCppEntryNodes.clear()
  const nodes: ProjectTreeNode[] = []
  for (const rel of paths) {
    const node = buildSrcCppEntryNode(rel, mainEntry)
    dynamicSrcCppEntryNodes.set(node.id, node)
    nodes.push(node)
  }
  return nodes
}

function resolveBlueprintNode(node: ProjectTreeNode): ProjectTreeNode {
  const o = blueprintPathOverrides.get(node.id)
  if (o == null) {
    return node
  }
  return { ...node, label: o.label, path: o.path }
}

function wrap(node: ProjectTreeNode): ExplorerTreeElement {
  return { kind: 'project', node: resolveBlueprintNode(node) }
}

/**
 * 与 getChildren 根层返回同一 ExplorerTreeElement 引用；
 * TreeDataProvider.refresh(element) 依赖引用相等，否则子树不会重新拉取。
 */
const stableBlueprintElements = new Map<string, ExplorerTreeElement>()

function getStableBlueprintElement(nodeId: string): ExplorerTreeElement | undefined {
  let el = stableBlueprintElements.get(nodeId)
  if (el != null) {
    return el
  }
  const node = findBlueprintNode(nodeId)
  if (node == null) {
    return undefined
  }
  el = wrap(node)
  stableBlueprintElements.set(nodeId, el)
  return el
}

/** Aily View 的 Library 顶层节点。 */
function isLibraryGroup(
  element: ExplorerTreeElement | undefined
): boolean {
  return element?.kind === 'project' && element.node.id === 'library'
}

/** 在蓝图树中按 id 查找节点（用于定向 refresh，避免全树 refresh 与自定义编辑器打开竞态） */
function findBlueprintNode(id: string): ProjectTreeNode | undefined {
  const dynamic = dynamicSrcCppEntryNodes.get(id)
  if (dynamic != null) {
    return resolveBlueprintNode(dynamic)
  }
  const walk = (nodes: readonly ProjectTreeNode[]): ProjectTreeNode | undefined => {
    for (const n of nodes) {
      if (n.id === id) {
        return n
      }
      if (n.children != null) {
        const hit = walk(n.children)
        if (hit != null) {
          return hit
        }
      }
    }
    return undefined
  }
  return walk(ailyViewBlueprint)
}

/** 按相对工程根路径查找蓝图节点 id（含运行时 override） */
function findBlueprintNodeIdByRelPath(relPath: string): string | undefined {
  const norm = relPath.replace(/\\/g, '/')
  for (const [id, o] of blueprintPathOverrides) {
    if (o.path.replace(/\\/g, '/') === norm) {
      return id
    }
  }
  const walk = (nodes: readonly ProjectTreeNode[]): string | undefined => {
    for (const n of nodes) {
      if (n.path?.replace(/\\/g, '/') === norm) {
        return n.id
      }
      if (n.children != null) {
        const hit = walk(n.children)
        if (hit != null) {
          return hit
        }
      }
    }
    return undefined
  }
  const hit = walk(ailyViewBlueprint)
  if (hit != null) {
    return hit
  }
  for (const [, node] of dynamicSrcCppEntryNodes) {
    const resolved = resolveBlueprintNode(node)
    if (resolved.path?.replace(/\\/g, '/') === norm) {
      return resolved.id
    }
  }
  return undefined
}

/** 宿主上下文 / 动态子树变更时刷新的蓝图节点（勿 refresh(undefined)） */
const DYNAMIC_REFRESH_BLUEPRINT_IDS = [
  'user-view',
  'library'
] as const

function refreshDynamicBlueprintSections(provider: AilyExplorerProvider): void {
  for (const id of DYNAMIC_REFRESH_BLUEPRINT_IDS) {
    const el = getStableBlueprintElement(id)
    if (el != null) {
      provider.refresh(el)
    }
  }
}

/** 蓝图静态节点：与 getChildren 返回同一 ExplorerTreeElement 引用，refresh 才能命中子树 */
function wrapBlueprintChild(node: ProjectTreeNode): ExplorerTreeElement {
  return getStableBlueprintElement(node.id) ?? wrap(node)
}

/** 将相对路径转为可用于 contextValue 的安全片段 */
function fsContextSuffix(relPath: string): string {
  return relPath.replace(/\//g, '-')
}

/** 按扩展名选择文件 codicon */
function iconForFsEntry(
  name: string,
  isDirectory: boolean,
  isTopLevelPackage: boolean,
  librarySource?: FsTreeElement['librarySource']
): string {
  if (librarySource != null) {
    return iconForLibraryTreeSource(librarySource)
  }
  if (isDirectory) {
    return isTopLevelPackage ? 'package' : 'folder'
  }
  const lower = name.toLowerCase()
  if (lower.endsWith('.json')) {
    return 'json'
  }
  if (lower.endsWith('.md')) {
    return 'markdown'
  }
  if (lower.endsWith('.h') || lower.endsWith('.hpp')) {
    return 'file-code'
  }
  if (lower.endsWith('.cpp') || lower.endsWith('.c') || lower.endsWith('.ino')) {
    return 'file-code'
  }
  return 'file'
}

/** 兼容 monaco-vscode-api：readDirectory 返回的 FileType 可能与 vscode.FileType 非同一引用 */
function isFsDirectory(
  vscodeApi: typeof vscode,
  fileType: vscode.FileType
): boolean {
  const dir = vscodeApi.FileType.Directory
  return fileType === dir || Number(fileType) === Number(dir)
}

async function readProjectDirectoryEntries(
  vscodeApi: typeof vscode,
  relPath: string
): Promise<ProjectDirectoryEntry[]> {
  const root = vscodeApi.workspace.workspaceFolders?.[0]?.uri
  if (root == null) return []
  try {
    const entries = await vscodeApi.workspace.fs.readDirectory(
      vscodeApi.Uri.joinPath(root, ...relPath.split('/').filter(Boolean))
    )
    return entries.map(([name, fileType]) => ({
      name,
      isDirectory: isFsDirectory(vscodeApi, fileType)
    }))
  } catch {
    return []
  }
}

async function readOptionalProjectTextFile(
  vscodeApi: typeof vscode,
  relPath: string
): Promise<string | undefined> {
  const root = vscodeApi.workspace.workspaceFolders?.[0]?.uri
  if (root == null) {
    return undefined
  }
  const segments = relPath.split('/').filter((segment) => segment.length > 0)
  try {
    const content = await vscodeApi.workspace.fs.readFile(
      vscodeApi.Uri.joinPath(root, ...segments)
    )
    return new TextDecoder().decode(content)
  } catch {
    return undefined
  }
}

async function readUserSourceRoot(vscodeApi: typeof vscode): Promise<string> {
  try {
    const manifest = JSON.parse(await readOptionalProjectTextFile(vscodeApi, 'package.json') || '{}')
    return manifest.arduinoSketch === true ? '.' : SRC_REL
  } catch { return SRC_REL }
}

async function readProjectLibraryMetadata(
  vscodeApi: typeof vscode,
  libraryRelPath: string
): Promise<Pick<FsTreeElement, 'librarySource' | 'libraryRemovalTarget' | 'libraryWarning'>> {
  const [ailyReceipt, arduinoReceipt, packageJson, localReceipt, properties] = await Promise.all([
    readOptionalProjectTextFile(vscodeApi, `${libraryRelPath}/${AILY_LIBRARY_RECEIPT_FILE}`),
    readOptionalProjectTextFile(vscodeApi, `${libraryRelPath}/${ARDUINO_LIBRARY_RECEIPT_FILE}`),
    readOptionalProjectTextFile(vscodeApi, `${libraryRelPath}/${LOCAL_LIBRARY_PACKAGE_FILE}`),
    readOptionalProjectTextFile(vscodeApi, `${libraryRelPath}/${CODER_LOCAL_LIBRARY_RECEIPT_FILE}`),
    readOptionalProjectTextFile(vscodeApi, `${libraryRelPath}/library.properties`)
  ])
  const issue = await libraryEntryIssue({
    readDirectory: path => readProjectDirectoryEntries(vscodeApi, path)
  }, libraryRelPath, properties)
  return {
    libraryWarning: issue?.kind === 'missing' ? initialLibraryCopy.missingHeaders(issue.headers.join(', '))
      : issue?.kind === 'empty' ? initialLibraryCopy.noHeaders : undefined,
    librarySource: classifyWorkspaceLibrarySource({ ailyReceipt, arduinoReceipt, packageJson, localReceipt }),
    libraryRemovalTarget: workspaceLibraryRemovalTarget({ ailyReceipt, arduinoReceipt, folderName: libraryRelPath.split('/').at(-1) })
  }
}

/** 列出目录真实子项；node_modules 与 Library 的直接子目录用库图标。 */
async function listFsDirectoryChildren(
  vscodeApi: typeof vscode,
  relPath: string,
  inUserView = false
): Promise<FsTreeElement[]> {
  const root = vscodeApi.workspace.workspaceFolders?.[0]?.uri
  if (root == null) {
    return []
  }
  const segments = relPath.split('/').filter((s) => s.length > 0)
  const dirUri = vscodeApi.Uri.joinPath(root, ...segments)
  const underNodeModules =
    relPath === NODE_MODULES_REL || relPath.startsWith(`${NODE_MODULES_REL}/`)
  let entries: [string, vscode.FileType][]
  try {
    entries = await vscodeApi.workspace.fs.readDirectory(dirUri)
  } catch {
    entries = []
  }

  const out: FsTreeElement[] = []
  for (const [name, fileType] of entries) {
    if (isWorkspaceHistoryTemporaryFile(name)) continue
    if (!underNodeModules && name.startsWith('.')) {
      continue
    }
    if (underNodeModules && relPath === NODE_MODULES_REL && NODE_MODULES_SKIP.has(name)) {
      continue
    }
    if (relPath === '.' && ['node_modules', 'sketch', 'package.json', 'package-lock.json', 'project.aci'].includes(name)) continue
    const childRel = relPath === '.' ? name : `${relPath}/${name}`
    const isDirectory = isFsDirectory(vscodeApi, fileType)
    out.push({
      kind: 'fs',
      relPath: childRel,
      label: name,
      isDirectory,
      inUserView,
      isTopLevelPackage:
        (relPath === NODE_MODULES_REL || relPath === COMPONENTS_REL) && isDirectory
    })
  }

  const classified = relPath === COMPONENTS_REL
    ? await Promise.all(out.map(async (item) => (
        item.isDirectory
          ? { ...item, ...await readProjectLibraryMetadata(vscodeApi, item.relPath) }
          : item
      )))
    : out

  classified.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1
    }
    return a.label.localeCompare(b.label)
  })

  return classified
}

function sortFsTreeElements(items: FsTreeElement[]): FsTreeElement[] {
  items.sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) {
      return left.isDirectory ? -1 : 1
    }
    const labelOrder = left.label.localeCompare(right.label)
    return labelOrder === 0 ? left.relPath.localeCompare(right.relPath) : labelOrder
  })
  return items
}

async function listInstalledLibraryChildren(
  vscodeApi: typeof vscode
): Promise<FsTreeElement[]> {
  const projections = await listAilyLibraryProjections(
    relPath => readProjectDirectoryEntries(vscodeApi, relPath),
    relPath => readOptionalProjectTextFile(vscodeApi, relPath)
  )
  return projections.map(projection => ({
    kind: 'fs',
    relPath: projection.relPath,
    label: projection.label,
    isDirectory: true,
    isTopLevelPackage: true,
    librarySource: projection.source,
    description: projection.description,
    libraryRemovalTarget: packageLibraryRemovalTarget(projection.packageName)
  }))
}

class AilyExplorerProvider implements vscode.TreeDataProvider<ExplorerTreeElement> {
  readonly #vscode: typeof vscode
  /** 读 `.aily/coder-embed-hints.json` 与宿主 postMessage（仅真实产物，不回退工程配置） */
  readonly #loadBuildOutputs: () => Promise<BuildOutputsHint>
  /** 主板 boardDependencies → appdata 下 sdk/tools 等平台包目录 */
  readonly #loadPlatformPackages: () => Promise<readonly HostPlatformPackageV1[]>
  readonly #onDidChangeTreeData: vscode.EventEmitter<ExplorerTreeElement | undefined | void>
  readonly onDidChangeTreeData: vscode.Event<ExplorerTreeElement | undefined | void>
  readonly #parents = new WeakMap<ExplorerTreeElement, ExplorerTreeElement>()
  #fileNotes?: AilyViewFileNotes

  constructor(
    vscodeApi: typeof vscode,
    loadBuildOutputs: () => Promise<BuildOutputsHint>,
    loadPlatformPackages: () => Promise<readonly HostPlatformPackageV1[]>
  ) {
    this.#vscode = vscodeApi
    this.#loadBuildOutputs = loadBuildOutputs
    this.#loadPlatformPackages = loadPlatformPackages
    this.#onDidChangeTreeData = new vscodeApi.EventEmitter()
    this.onDidChangeTreeData = this.#onDidChangeTreeData.event
  }

  refresh(element?: ExplorerTreeElement): void {
    this.#onDidChangeTreeData.fire(element)
  }

  get fileNotes(): AilyViewFileNotes | undefined {
    const root = this.#vscode.workspace.workspaceFolders?.[0]?.uri
    if (root == null) return undefined
    if (this.#fileNotes?.root.toString() !== root.toString()) {
      this.#fileNotes = new AilyViewFileNotes(this.#vscode, root)
    }
    return this.#fileNotes
  }

  #fileNoteDescription(element: ExplorerTreeElement): string | undefined {
    const path = fileNotePath(element)
    const note = path == null ? undefined : this.fileNotes?.get(path)
    return note == null ? undefined : `(${note})`
  }

  /** 为 Build Outputs / release 注入真实编译产物虚拟文件。 */
  async #injectReleaseBuildArtifactChildren(): Promise<ExplorerTreeElement[]> {
    const hostCtx = getHostEmbedContext()
    const hint = await this.#loadBuildOutputs()
    const buildDesc = hostCtx?.buildPath ?? hint.buildPath
    const artifactNodes: ExplorerTreeElement[] = []
    const merged = mergeBuildArtifactsFromHostAndHint(hostCtx, hint)

    for (const artifact of merged) {
      let abs = artifact.abs?.trim() || undefined
      const rel = artifact.rel?.trim() || undefined

      if (!abs && rel) {
        const root = this.#vscode.workspace.workspaceFolders?.[0]?.uri
        if (root != null) {
          const segments = rel.split('/').filter((segment) => segment.length > 0)
          abs = this.#vscode.Uri.joinPath(root, ...segments).fsPath
        }
      }

      if (!(await this.#artifactExistsOnDisk(abs, rel))) {
        continue
      }

      const safeId = artifact.label.replace(/[^a-zA-Z0-9._-]+/g, '-')
      const artifactNode: ProjectTreeNode = {
        id: `build-release-artifact-${safeId}`,
        type: 'virtual-file',
        label: artifact.label,
        icon: 'file-binary',
        path: rel,
        absolutePath: abs,
        expandable: false,
        expandedByDefault: false,
        visible: true,
        description: buildDesc ? `构建目录: ${buildDesc}` : undefined
      }
      artifactNodes.push(wrap(artifactNode))
    }

    return artifactNodes
  }

  /** 绝对路径是否落在当前 VS Code 工作区根下 */
  #isAbsPathUnderWorkspace(absPath: string): boolean {
    const root = this.#vscode.workspace.workspaceFolders?.[0]?.uri
    if (root == null) {
      return false
    }
    const rootPath = root.fsPath.replace(/\\/g, '/').toLowerCase()
    const candidatePath = absPath.replace(/\\/g, '/').toLowerCase()
    return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}/`)
  }

  /** 仅展示磁盘上真实存在的产物，避免删除后仍显示 stale 节点。 */
  async #artifactExistsOnDisk(abs?: string, rel?: string): Promise<boolean> {
    const vs = this.#vscode
    const absTrim = abs?.trim()
    if (absTrim) {
      if (!this.#isAbsPathUnderWorkspace(absTrim)) {
        const hostStat = await statAbsolutePathViaHost(absTrim)
        return hostStat.exists && hostStat.isFile
      }
      try {
        const stat = await vs.workspace.fs.stat(vs.Uri.file(absTrim))
        return stat.type === vs.FileType.File
      } catch {
        return false
      }
    }

    const relTrim = rel?.trim()
    const root = vs.workspace.workspaceFolders?.[0]?.uri
    if (!relTrim || root == null) {
      return false
    }
    const segments = relTrim.split('/').filter((segment) => segment.length > 0)
    try {
      const stat = await vs.workspace.fs.stat(vs.Uri.joinPath(root, ...segments))
      return stat.type === vs.FileType.File
    } catch {
      return false
    }
  }

  /** node_modules / components 动态节点：映射真实磁盘路径。 */
  #getFsTreeItem(element: FsTreeElement): vscode.TreeItem {
    const vs = this.#vscode
    const collapsibleState = element.isDirectory
      ? vs.TreeItemCollapsibleState.Collapsed
      : vs.TreeItemCollapsibleState.None

    const item = new vs.TreeItem(element.label, collapsibleState)
    item.id = `ailyView:fs:${element.relPath}`
    item.iconPath = element.libraryWarning
      ? new vs.ThemeIcon('warning', new vs.ThemeColor('problemsWarningIcon.foreground'))
      : new vs.ThemeIcon(iconForFsEntry(
        element.label,
        element.isDirectory,
        element.isTopLevelPackage,
        element.librarySource
      ))
    const nodeType = element.isDirectory ? 'directory' : 'file'
    const entryPath = compileEntryPath(element)
    const contextId = entryPath != null
      ? entryNodeIdForRelPath(entryPath)
      : `${element.librarySource != null ? 'library-root' : 'fs'}-${fsContextSuffix(element.relPath)}`
        + (element.libraryRemovalTarget != null ? ':uninstallable' : '')
    item.contextValue = `aily.${nodeType}:${contextId}`
    const note = this.#fileNoteDescription(element)
    item.description = element.libraryWarning ?? note ?? element.description
    item.tooltip = [element.label, element.libraryWarning, note, element.relPath].filter(Boolean).join('\n')

    const root = vs.workspace.workspaceFolders?.[0]?.uri
    if (root != null) {
      const segments = element.relPath.split('/').filter((s) => s.length > 0)
      item.resourceUri = vs.Uri.joinPath(root, ...segments)
    }

    if (!element.isDirectory) {
      item.command = {
        command: COMMANDS.open,
        title: initialAilyViewCommands.open,
        arguments: [element]
      }
    }
    return item
  }

  getTreeItem(element: ExplorerTreeElement): vscode.TreeItem {
    if (element.kind === 'fs') {
      return this.#getFsTreeItem(element)
    }

    const vs = this.#vscode
    const node = withHostBoardDescription(element.node)

    // §4.3 expandable + expandedByDefault → VS Code 三态
    const collapsibleState = !node.expandable
      ? vs.TreeItemCollapsibleState.None
      : node.expandedByDefault
        ? vs.TreeItemCollapsibleState.Expanded
        : vs.TreeItemCollapsibleState.Collapsed

    const item = new vs.TreeItem(node.label, collapsibleState)
    item.id = `ailyView:${node.id}`
    item.iconPath = new vs.ThemeIcon(node.icon)
    // contextValue = `aily.<type>:<id>`，便于菜单 when 子句通过 viewItem 精确或前缀匹配（§7）
    item.contextValue = `aily.${node.type}:${node.id}`
    const note = this.#fileNoteDescription(element)
    item.description = note

    // §9.3 tooltip：平台包为「标题 + 磁盘目录名 + 绝对路径」各一行，不重复绝对路径
    const absFs = node.absolutePath?.trim()
    if (isPlatformPackageProjectNode(node)) {
      const tooltipParts: string[] = [node.label]
      if (node.description != null && node.description.trim()) {
        tooltipParts.push(node.description.trim())
      }
      if (absFs) {
        tooltipParts.push(absFs)
      }
      item.tooltip = tooltipParts.join('\n')
    } else {
      const tooltipParts: string[] = [node.label]
      if (note != null) tooltipParts.push(note)
      if (node.description != null) {
        tooltipParts.push(node.description)
      }
      if (absFs) {
        tooltipParts.push(absFs)
      } else if (node.path != null) {
        tooltipParts.push(node.path)
      }
      item.tooltip = tooltipParts.join('\n')
    }

    if (absFs) {
      item.resourceUri = vs.Uri.file(absFs)
    } else if (node.path != null) {
      // 工作区内真实路径用 file URI，避免内置「复制路径」得到 aily-virtual: 协议
      const root = vs.workspace.workspaceFolders?.[0]?.uri
      const useWorkspaceFileUri =
        root != null &&
        (node.type === 'file' || node.type === 'virtual-file' || node.type === 'directory')
      if (useWorkspaceFileUri) {
        const segments = node.path.split('/').filter((s) => s.length > 0)
        item.resourceUri = vs.Uri.joinPath(root, ...segments)
      } else {
        item.resourceUri = vs.Uri.parse(`aily-virtual:/${node.path}`)
      }
    }

    // 单击行为：§9.1
    // file / virtual-file → 打开真实文件（Platform Packages 除外，仅右键打开目录）
    // Board → 打开列表型自定义编辑器
    // group / directory / Platform Packages → 不挂 command，左键仅选中
    if (
      (node.type === 'file' || node.type === 'virtual-file') &&
      !isPlatformPackageProjectNode(node)
    ) {
      item.command = {
        command: COMMANDS.open,
        title: initialAilyViewCommands.open,
        arguments: [element]
      }
    } else if (isBoardListNode(node)) {
      item.command = {
        command: COMMANDS.openBoardProperty,
        title: initialAilyViewCommands.openBoardProperty,
        arguments: [element]
      }
    } else if (
      (node.type === 'property' || node.type === 'status') &&
      node.id !== INSTALLED_LIBRARIES_EMPTY_ID &&
      node.id !== PLATFORM_PACKAGES_EMPTY_ID
    ) {
      item.command = {
        command: COMMANDS.showNodeInfo,
        title: initialAilyViewCommands.showNodeInfo,
        arguments: [element]
      }
    }

    return item
  }

  getParent(element: ExplorerTreeElement): ExplorerTreeElement | undefined {
    return this.#parents.get(element)
  }

  /** Resolve through the displayed tree so npm projections and local overrides
   * retain their actual Library parents instead of mirroring node_modules. */
  async findFile(uri: vscode.Uri): Promise<ExplorerTreeElement | undefined> {
    const vs = this.#vscode
    const root = vs.workspace.workspaceFolders?.[0]?.uri
    if (root == null || uri.scheme !== root.scheme ||
      vs.workspace.getWorkspaceFolder(uri)?.uri.toString() !== root.toString()) return undefined
    const ignoreCase = /^[a-z]:[\\/]/i.test(root.fsPath)
    const normalize = (value: string): string => {
      const relative = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '')
      return ignoreCase ? relative.toLowerCase() : relative
    }
    const target = normalize(vs.workspace.asRelativePath(uri, false))
    const visit = async (parent?: ExplorerTreeElement): Promise<ExplorerTreeElement | undefined> => {
      for (const element of await this.getChildren(parent)) {
        const resource = this.getTreeItem(element).resourceUri
        const relative = resource == null ? undefined : normalize(vs.workspace.asRelativePath(resource, false))
        const directory = element.kind === 'fs' ? element.isDirectory : element.node.expandable
        const libraryGroup = element.kind === 'project' && element.node.id === 'library'
        if (!directory && relative === target) return element
        if (directory && (libraryGroup || relative == null || relative === '.' || relative === '' || target.startsWith(`${relative}/`))) {
          const found = await visit(element)
          if (found != null) return found
        }
      }
      return undefined
    }
    return visit()
  }

  async getChildren(element?: ExplorerTreeElement): Promise<ExplorerTreeElement[]> {
    const children = await this.#readChildren(element)
    for (const child of children) {
      if (element == null) this.#parents.delete(child)
      else this.#parents.set(child, element)
    }
    return children
  }

  async #readChildren(element?: ExplorerTreeElement): Promise<ExplorerTreeElement[]> {
    if (element == null) {
      const [sourceRoot] = await Promise.all([
        readUserSourceRoot(this.#vscode),
        this.fileNotes?.load().catch(() => {})
      ])
      blueprintPathOverrides.set('user-view', { label: initialAilyViewCopy.userView, path: sourceRoot })
      return ailyViewBlueprint.filter((nd) => nd.visible).map((nd) => wrapBlueprintChild(nd))
    }

    // node_modules 内目录：递归列出真实子文件/子目录
    if (element.kind === 'fs') {
      if (!element.isDirectory) {
        return []
      }
      return listFsDirectoryChildren(this.#vscode, element.relPath, element.inUserView)
    }

    const node = element.node

    // User View：递归镜像 sketch/src。
    if (node.id === 'user-view') {
      return listFsDirectoryChildren(this.#vscode, await readUserSourceRoot(this.#vscode), true)
    }

    // Library：本地源码优先；其余节点映射 npm 包最终 src 下的库根。
    if (node.id === 'library') {
      const [localItems, installedItems] = await Promise.all([
        listFsDirectoryChildren(this.#vscode, COMPONENTS_REL),
        listInstalledLibraryChildren(this.#vscode)
      ])
      const localNames = new Set(localItems.map(item => item.label))
      const items = sortFsTreeElements([
        ...localItems,
        ...installedItems.filter(item => !localNames.has(item.label))
      ])
      if (items.length === 0) {
        return [wrap(COMPONENT_LIBRARIES_EMPTY)]
      }
      return items
    }

    // Installed Libraries：直接镜像工程根 node_modules 目录（不做包名过滤）
    if (node.id === 'installed-libraries') {
      const items = await listFsDirectoryChildren(this.#vscode, NODE_MODULES_REL)
      if (items.length === 0) {
        return [wrap(INSTALLED_LIBRARIES_EMPTY)]
      }
      return items
    }

    // Component Libraries：每个 components/ 直接子目录是一份本地库源码根
    if (node.id === 'component-libraries') {
      const items = await listFsDirectoryChildren(this.#vscode, COMPONENTS_REL)
      if (items.length === 0) {
        return [wrap(COMPONENT_LIBRARIES_EMPTY)]
      }
      return items
    }

    // Platform Packages：主板 boardDependencies 中的 sdk / compiler / tool（appdata/aily-project 下真实目录）
    if (node.id === 'platform-packages') {
      const packages = await this.#loadPlatformPackages()
      if (packages.length === 0) {
        return [wrap(PLATFORM_PACKAGES_EMPTY)]
      }
      return packages.map((entry) => wrap(platformPackageToTreeNode(entry)))
    }

    if (node.id === 'build-release') {
      return this.#injectReleaseBuildArtifactChildren()
    }

    const children = node.children ?? []
    return children.filter((nd) => nd.visible).map((nd) => wrapBlueprintChild(nd))
  }
}

// 菜单 when 子句的可复用片段
// 注意：在 manifest 字符串内 `\.` 需要写为 `\\.`
const WHEN_VIEW = 'view == ailyView'
const WHEN_FILE = `${WHEN_VIEW} && viewItem =~ /^aily\\.file:/`
const WHEN_FILE_LIKE = `${WHEN_VIEW} && viewItem =~ /^aily\\.(file|virtual-file):/`
const WHEN_DIRECTORY = `${WHEN_VIEW} && viewItem =~ /^aily\\.directory:/`
const WHEN_REVEALABLE = `${WHEN_VIEW} && viewItem =~ /^aily\\.(file|directory|virtual-file):/`
/** 可重命名：工程入口文件、工作区目录（不含 Platform Packages）、动态文件 */
const WHEN_RENAMEABLE = `${WHEN_VIEW} && (viewItem =~ /^aily\\.file:entry-src-/ || (viewItem =~ /^aily\\.directory:/ && viewItem !~ /platform-pkg-/) || viewItem =~ /^aily\\.file:fs-/)`
const WHEN_PLATFORM_PKG = `${WHEN_VIEW} && viewItem =~ /^aily\\.directory:platform-pkg-/`
/** User View 中可作为编译入口的源码文件 */
const WHEN_COMPILE_ENTRY = `${WHEN_VIEW} && viewItem =~ /^aily\\.file:entry-src-/`
const WHEN_PROJECT_CONFIG = `${WHEN_VIEW} && viewItem == aily.file:package-json`
const WHEN_PROPERTY = `${WHEN_VIEW} && viewItem =~ /^aily\\.property:/`
const WHEN_LIBRARY = `${WHEN_VIEW} && viewItem == aily.directory:library`
const WHEN_LIBRARY_ROOT = `${WHEN_VIEW} && viewItem =~ /^aily\\.directory:library-root-/`
const WHEN_UNINSTALLABLE_LIBRARY = `${WHEN_LIBRARY_ROOT} && viewItem =~ /:uninstallable$/`
const WHEN_DEPS_GROUP =
  `${WHEN_VIEW} && (viewItem == aily.directory:library || viewItem == aily.group:installed-libraries || viewItem == aily.group:component-libraries || viewItem == aily.group:platform-packages)`
const WHEN_PACKAGE_STATUS = `${WHEN_VIEW} && viewItem == aily.status:package-status`
// §7.2 Build Outputs 的四个动作仅挂在 Build Outputs 顶层；子节点 debug/release/simulator 不再重复
const WHEN_BUILD = `${WHEN_VIEW} && viewItem == aily.group:build-outputs`
// §7.2 Generated 三个动作仅挂在 Generated 顶层；compile-commands 节点自身依靠通用 Open 即可
const WHEN_GENERATED_GROUP = `${WHEN_VIEW} && viewItem == aily.group:generated`

function initialLibraryLanguage(): string {
  const hostLanguage = getHostEmbedContext()?.meta?.lang
  if (typeof hostLanguage === 'string' && hostLanguage.trim()) return hostLanguage
  if (typeof window !== 'undefined') {
    return new URLSearchParams(window.location.search).get('lang') || navigator.language || 'en'
  }
  return 'en'
}

const initialLibraryCopy = libraryStrings(initialLibraryLanguage())

const { getApi } = registerExtension(
  {
    name: 'aily-project-view',
    publisher: 'aily',
    version: '1.0.0',
    engines: {
      vscode: '*'
    },
    contributes: {
      viewsContainers: {
        secondarySidebar: [
          {
            id: AILY_COMPONENT_LIBRARY_CONTAINER_ID,
            title: initialLibraryCopy.panelTitle,
            icon: '$(library)'
          }
        ]
      },
      views: {
        explorer: [
          {
            id: AILY_VIEW_ID,
            name: 'Aily View',
            icon: '$(project)',
            visibility: 'visible'
          }
        ],
        [AILY_COMPONENT_LIBRARY_CONTAINER_ID]: [
          {
            id: AILY_COMPONENT_LIBRARY_VIEW_ID,
            name: initialLibraryCopy.panelTitle,
            icon: '$(library)',
            type: 'webview',
            visibility: 'visible'
          }
        ]
      },
      commands: [
        { command: COMMANDS.open, title: initialAilyViewCommands.open },
        { command: COMMANDS.openFolder, title: initialAilyViewCommands.openFolder },
        { command: COMMANDS.revealInFilesView, title: initialAilyViewCommands.revealInFilesView },
        { command: COMMANDS.copyRelativePath, title: initialAilyViewCommands.copyRelativePath },
        { command: COMMANDS.editFileNote, title: initialAilyViewCommands.editFileNote },
        { command: COMMANDS.setAsMainEntry, title: initialAilyViewCommands.setAsMainEntry },
        { command: COMMANDS.rename, title: initialAilyViewCommands.rename },
        { command: COMMANDS.newFile, title: initialAilyViewCommands.newFile },
        { command: COMMANDS.newFolder, title: initialAilyViewCommands.newFolder },
        { command: COMMANDS.openVisualConfig, title: initialAilyViewCommands.openVisualConfig },
        { command: COMMANDS.openAsJson, title: initialAilyViewCommands.openAsJson },
        { command: COMMANDS.validateConfig, title: initialAilyViewCommands.validateConfig },
        { command: COMMANDS.regenerateLockFile, title: initialAilyViewCommands.regenerateLockFile },
        { command: COMMANDS.openSettings, title: initialAilyViewCommands.openSettings },
        { command: COMMANDS.changeValue, title: initialAilyViewCommands.changeValue },
        { command: COMMANDS.revealBackingConfig, title: initialAilyViewCommands.revealBackingConfig },
        { command: COMMANDS.addDependency, title: initialAilyViewCommands.addDependency },
        { command: COMMANDS.refreshPackages, title: initialAilyViewCommands.refreshPackages },
        { command: COMMANDS.openDependencyPanel, title: initialAilyViewCommands.openDependencyPanel },
        {
          command: COMMANDS.toggleLibraryPanel,
          title: initialLibraryCopy.toggle,
          icon: '$(layout-sidebar-right)'
        },
        { command: COMMANDS.uninstallLibrary, title: initialAilyViewCommands.uninstallLibrary, enablement: WHEN_UNINSTALLABLE_LIBRARY },
        { command: COMMANDS.retryResolve, title: initialAilyViewCommands.retryResolve },
        { command: COMMANDS.showResolutionLog, title: initialAilyViewCommands.showResolutionLog },
        { command: COMMANDS.openLockFile, title: initialAilyViewCommands.openLockFile },
        { command: COMMANDS.buildDebug, title: initialAilyViewCommands.buildDebug },
        { command: COMMANDS.buildRelease, title: initialAilyViewCommands.buildRelease },
        { command: COMMANDS.buildSimulator, title: initialAilyViewCommands.buildSimulator },
        { command: COMMANDS.clean, title: initialAilyViewCommands.clean },
        { command: COMMANDS.revealGeneratedSources, title: initialAilyViewCommands.revealGeneratedSources },
        { command: COMMANDS.revealBridgeFiles, title: initialAilyViewCommands.revealBridgeFiles },
        { command: COMMANDS.openCompileCommands, title: initialAilyViewCommands.openCompileCommands },
        { command: COMMANDS.openBoardProperty, title: initialAilyViewCommands.openBoardProperty },
        { command: COMMANDS.showNodeInfo, title: initialAilyViewCommands.showNodeInfo }
      ],
      menus: {
        'view/item/context': [
          // Library 行右侧单一入口：展开/收起右侧库列表。
          { command: COMMANDS.toggleLibraryPanel, when: WHEN_LIBRARY, group: 'inline@10' },
          { command: COMMANDS.uninstallLibrary, when: WHEN_LIBRARY_ROOT, group: '7_modification@30' },
          // 通用 - file / virtual-file → Open
          { command: COMMANDS.open, when: WHEN_FILE_LIKE, group: 'navigation@10' },
          // Platform Packages：仅右键 Open Folder，走 Electron 打开 appdata 真实目录
          { command: COMMANDS.openFolder, when: WHEN_PLATFORM_PKG, group: 'navigation@11' },
          // 通用 - directory → Open Folder
          { command: COMMANDS.openFolder, when: WHEN_DIRECTORY, group: 'navigation@10' },
          // 通用 - Reveal / Copy
          { command: COMMANDS.revealInFilesView, when: WHEN_REVEALABLE, group: 'navigation@20' },
          { command: COMMANDS.copyRelativePath, when: WHEN_REVEALABLE, group: 'navigation@30' },

          // src/*.cpp 入口
          { command: COMMANDS.setAsMainEntry, when: WHEN_COMPILE_ENTRY, group: '1_main@10' },

          // 真实目录额外
          { command: COMMANDS.newFile, when: WHEN_DIRECTORY, group: '1_directory@10' },
          { command: COMMANDS.newFolder, when: WHEN_DIRECTORY, group: '1_directory@20' },
          // 单条 Rename：避免同一 command 在多个 group 重复出现
          { command: COMMANDS.rename, when: WHEN_RENAMEABLE, group: '7_modification@20' },
          { command: COMMANDS.editFileNote, when: WHEN_FILE, group: '7_modification@25' },

          // package.json（Config > package-json）
          { command: COMMANDS.openVisualConfig, when: WHEN_PROJECT_CONFIG, group: '1_config@10' },
          { command: COMMANDS.openAsJson, when: WHEN_PROJECT_CONFIG, group: '1_config@20' },
          { command: COMMANDS.validateConfig, when: WHEN_PROJECT_CONFIG, group: '1_config@30' },
          { command: COMMANDS.regenerateLockFile, when: WHEN_PROJECT_CONFIG, group: '1_config@40' },

          // Board
          { command: COMMANDS.openSettings, when: WHEN_PROPERTY, group: '1_property@10' },
          { command: COMMANDS.changeValue, when: WHEN_PROPERTY, group: '1_property@20' },
          { command: COMMANDS.revealBackingConfig, when: WHEN_PROPERTY, group: '1_property@30' },

          // Installed Libraries / Platform Packages
          { command: COMMANDS.addDependency, when: WHEN_DEPS_GROUP, group: '1_deps@10' },
          { command: COMMANDS.refreshPackages, when: WHEN_DEPS_GROUP, group: '1_deps@20' },
          { command: COMMANDS.openDependencyPanel, when: WHEN_DEPS_GROUP, group: '1_deps@30' },

          // Package Status
          { command: COMMANDS.retryResolve, when: WHEN_PACKAGE_STATUS, group: '1_status@10' },
          { command: COMMANDS.showResolutionLog, when: WHEN_PACKAGE_STATUS, group: '1_status@20' },
          { command: COMMANDS.openLockFile, when: WHEN_PACKAGE_STATUS, group: '1_status@30' },

          // Build Outputs（顶层 + 子节点都生效）
          { command: COMMANDS.buildDebug, when: WHEN_BUILD, group: '1_build@10' },
          { command: COMMANDS.buildRelease, when: WHEN_BUILD, group: '1_build@20' },
          { command: COMMANDS.buildSimulator, when: WHEN_BUILD, group: '1_build@30' },
          { command: COMMANDS.clean, when: WHEN_BUILD, group: '1_build@40' },

          // Generated
          {
            command: COMMANDS.revealGeneratedSources,
            when: WHEN_GENERATED_GROUP,
            group: '1_generated@10'
          },
          {
            command: COMMANDS.revealBridgeFiles,
            when: WHEN_GENERATED_GROUP,
            group: '1_generated@20'
          },
          {
            command: COMMANDS.openCompileCommands,
            when: WHEN_GENERATED_GROUP,
            group: '1_generated@30'
          }
        ]
      }
    }
  },
  ExtensionHostKind.LocalProcess
)

void getApi().then((vscode) => {
  const libraryView = registerAilyComponentLibraryView(vscode)
  let buildOutputsCache: BuildOutputsHint | null | undefined
  let buildOutputsInflight: Promise<BuildOutputsHint> | null = null

  /** 仅读宿主写入的 hints；无产物时不推导虚拟路径 */
  const loadBuildOutputsFromWorkspace = async (): Promise<BuildOutputsHint> => {
    if (buildOutputsCache != null) {
      return buildOutputsCache
    }
    if (buildOutputsInflight != null) {
      return buildOutputsInflight
    }
    buildOutputsInflight = (async (): Promise<BuildOutputsHint> => {
      try {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri
        const empty: BuildOutputsHint = { artifacts: [] }
        if (root == null) {
          buildOutputsCache = empty
          return empty
        }
        try {
          const hintsUri = vscode.Uri.joinPath(root, '.aily', 'coder-embed-hints.json')
          const hbuf = await vscode.workspace.fs.readFile(hintsUri)
          const h = JSON.parse(new TextDecoder('utf-8').decode(hbuf)) as {
            buildPath?: string
            buildArtifacts?: Array<{ label?: string; abs?: string; rel?: string }>
            mainHexAbs?: string
            mainHexRelPath?: string
          }
          const out: BuildOutputsHint = { artifacts: [] }
          if (typeof h.buildPath === 'string' && h.buildPath.trim()) {
            out.buildPath = h.buildPath.trim()
          }
          if (Array.isArray(h.buildArtifacts)) {
            for (const row of h.buildArtifacts) {
              const label = typeof row.label === 'string' ? row.label.trim() : ''
              const abs = typeof row.abs === 'string' ? row.abs.trim() : ''
              if (!label || !abs) {
                continue
              }
              const rel =
                typeof row.rel === 'string' && row.rel.trim()
                  ? row.rel.trim().replace(/\\/g, '/')
                  : undefined
              out.artifacts.push({ label, abs, ...(rel ? { rel } : {}) })
            }
          }
          if (typeof h.mainHexAbs === 'string' && h.mainHexAbs.trim()) {
            const hexAbs = h.mainHexAbs.trim()
            if (!out.artifacts.some((a) => a.abs === hexAbs)) {
              const rel =
                typeof h.mainHexRelPath === 'string' && h.mainHexRelPath.trim()
                  ? h.mainHexRelPath.trim().replace(/\\/g, '/')
                  : undefined
              out.artifacts.unshift({
                label: 'main.hex',
                abs: hexAbs,
                ...(rel ? { rel } : {})
              })
            }
          }
          if (out.artifacts.length > 0) {
            buildOutputsCache = out
            return out
          }
        } catch {
          /* 无 hints */
        }
        buildOutputsCache = empty
        return empty
      } catch {
        buildOutputsCache = { artifacts: [] }
        return { artifacts: [] }
      } finally {
        buildOutputsInflight = null
      }
    })()
    return buildOutputsInflight
  }

  // 把 ProjectTreeNode.path 解析为当前工程根下的真实 URI
  // workspaceFolders[0] 视为工程根；MVP 单工作区
  const resolveProjectUri = (relPath: string | undefined): vscode.Uri | undefined => {
    if (relPath == null || relPath === '') {
      return undefined
    }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri
    if (root == null) {
      return undefined
    }
    const segments = relPath.split('/').filter((s) => s.length > 0)
    return vscode.Uri.joinPath(root, ...segments)
  }

  const resolveUriForTreeNode = (node: ProjectTreeNode | undefined): vscode.Uri | undefined => {
    const abs = node?.absolutePath?.trim()
    if (abs) {
      return vscode.Uri.file(abs)
    }
    return resolveProjectUri(node?.path)
  }

  /** 蓝图节点与 node_modules 动态节点统一解析为可打开的 URI */
  const resolveUriForElement = (element?: ExplorerTreeElement): vscode.Uri | undefined => {
    if (element == null) {
      return undefined
    }
    if (element.kind === 'fs') {
      return resolveProjectUri(element.relPath)
    }
    return resolveUriForTreeNode(element.node)
  }

  /** 目标 URI 是否落在当前工作区根下（用于决定能否用 Explorer 定位） */
  const isUriUnderWorkspace = (fileUri: vscode.Uri): boolean => {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri
    if (root == null) {
      return false
    }
    const r = root.fsPath.replace(/\\/g, '/').toLowerCase()
    const u = fileUri.fsPath.replace(/\\/g, '/').toLowerCase()
    return u === r || u.startsWith(r + '/')
  }

  /**
   * 委托 Electron 宿主 shell.showItemInFolder 在 Finder / Explorer 中高亮路径。
   * - LocalProcess 扩展共享主线程 window：直接 `window.parent.postMessage` 给 Angular，最稳；
   * - 兜底用 BroadcastChannel（Worker 场景或 parent 不可用），且延迟 close 避免 postMessage 异步派发被截断。
   */
  /** Platform Packages / main.hex 等工作区外路径：仅通过 postMessage → Electron 打开 */
  const revealPlatformPathInHostOs = (element: ExplorerTreeElement | undefined): boolean => {
    const uri = resolveUriForElement(element)
    if (uri == null) {
      return false
    }
    return revealInHostOsIfEmbedded(uri.fsPath)
  }

  const revealInHostOsIfEmbedded = (absPath: string): boolean => {
    const trimmed = absPath?.trim()
    if (!trimmed) {
      return false
    }

    // 优先：主线程扩展直接告诉 Angular 父窗口，零中转、零竞b态
    if (
      typeof window !== 'undefined' &&
      window.parent != null &&
      window.parent !== window
    ) {
      try {
        window.parent.postMessage(
          { channel: AILY_CODER_EDITOR_REVEAL_IN_OS_PM, absPath: trimmed },
          '*'
        )
        return true
      } catch {
        /* 落到 BroadcastChannel 兜底 */
      }
    }

    if (!coderUseEmbedHostNativeFsBridge) {
      return false
    }
    if (typeof BroadcastChannel === 'undefined') {
      return false
    }
    try {
      const ch = new BroadcastChannel(AILY_EMBED_OS_REVEAL_CHANNEL)
      ch.postMessage({ absPath: trimmed })
      // 延迟关闭：BroadcastChannel.postMessage 是异步派发，立即 close 在某些时序下会截断消息
      setTimeout(() => {
        try {
          ch.close()
        } catch {
          /* ignore */
        }
      }, 1000)
      return true
    } catch {
      return false
    }
  }

  // 统一的"打开真实文件"实现，供 file / virtual-file / 各专属菜单复用
  const openByPath = async (relPath: string | undefined, fallbackLabel: string): Promise<void> => {
    const uri = resolveProjectUri(relPath)
    if (uri == null) {
      await vscode.window.showWarningMessage(
        `无法打开 ${fallbackLabel}：当前没有工作区或未配置真实路径。`
      )
      return
    }
    try {
      await vscode.commands.executeCommand('vscode.open', uri)
    } catch (err) {
      await vscode.window.showErrorMessage(`打开 ${fallbackLabel} 失败：${String(err)}`)
    }
  }

  // 在 Files View（原生 Explorer）中定位指定路径
  const revealByPath = async (
    relPath: string | undefined,
    fallbackLabel: string
  ): Promise<void> => {
    const uri = resolveProjectUri(relPath)
    if (uri == null) {
      await vscode.window.showWarningMessage(
        `无法定位 ${fallbackLabel}：当前没有工作区或未配置真实路径。`
      )
      return
    }
    try {
      await vscode.commands.executeCommand('revealInExplorer', uri)
    } catch (err) {
      await vscode.window.showErrorMessage(`在 Files View 中定位 ${fallbackLabel} 失败：${String(err)}`)
    }
  }

  // 占位命令工厂：MVP 阶段没法真实落地的动作统一用 information message 反馈
  // 后续接入 performTreeAction(nodeId, actionId) 时按 actionId 替换即可
  const elementLabel = (element?: ExplorerTreeElement): string => {
    if (element == null) {
      return '(未指定节点)'
    }
    return element.kind === 'fs' ? element.label : element.node.label
  }

  const placeholder =
    (actionLabel: string) =>
    async (element?: ExplorerTreeElement): Promise<void> => {
      await vscode.window.showInformationMessage(
        `[Aily View] ${actionLabel}（占位）：${elementLabel(element)}`
      )
    }

  /**
   * 复制文本到剪贴板。
   * 内嵌 Electron 优先 postMessage → 宿主 electron.clipboard，避免 iframe Permissions-Policy 报错。
   */
  const copyTextToClipboard = async (text: string): Promise<void> => {
    if (requestHostClipboardWriteText(text)) {
      return
    }
    if (typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.left = '-9999px'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        if (ok) {
          return
        }
      } catch {
        /* 继续尝试 vscode.env.clipboard */
      }
    }
    await vscode.env.clipboard.writeText(text)
  }

  // 通用菜单（§7.1）
  vscode.commands.registerCommand(COMMANDS.open, async (element?: ExplorerTreeElement) => {
    const label =
      element?.kind === 'fs' ? element.label : (element?.node.label ?? 'Unknown')
    if (element?.kind === 'project' && isPlatformPackageProjectNode(element.node)) {
      if (revealPlatformPathInHostOs(element)) {
        return
      }
      await vscode.window.showWarningMessage(`无法在系统中打开 ${label}：未连接到 Electron 宿主。`)
      return
    }
    const uri = resolveUriForElement(element)
    if (uri == null) {
      await vscode.window.showWarningMessage(
        `无法打开 ${label}：当前没有工作区或未配置真实路径。`
      )
      return
    }
    const abs = uri.fsPath
    if (!isUriUnderWorkspace(uri) && revealInHostOsIfEmbedded(abs)) {
      return
    }
    try {
      await vscode.commands.executeCommand('vscode.open', uri)
    } catch (err) {
      if (revealInHostOsIfEmbedded(abs)) {
        return
      }
      await vscode.window.showErrorMessage(`打开 ${label} 失败：${String(err)}`)
    }
  })
  vscode.commands.registerCommand(COMMANDS.openFolder, async (element?: ExplorerTreeElement) => {
    const label =
      element?.kind === 'fs' ? element.label : (element?.node.label ?? 'Unknown')
    if (element?.kind === 'project' && isPlatformPackageProjectNode(element.node)) {
      if (revealPlatformPathInHostOs(element)) {
        return
      }
      await vscode.window.showWarningMessage(`无法在系统中打开 ${label}：未连接到 Electron 宿主。`)
      return
    }
    const uri = resolveUriForElement(element)
    if (uri == null) {
      await vscode.window.showWarningMessage(`无法打开文件夹 ${label}：当前没有工作区或未配置路径。`)
      return
    }
    if (!isUriUnderWorkspace(uri) && revealInHostOsIfEmbedded(uri.fsPath)) {
      return
    }
    try {
      await vscode.commands.executeCommand('revealInExplorer', uri)
    } catch (err) {
      if (revealInHostOsIfEmbedded(uri.fsPath)) {
        return
      }
      await vscode.window.showErrorMessage(`在 Files View 中打开 ${label} 失败：${String(err)}`)
    }
  })
  vscode.commands.registerCommand(
    COMMANDS.revealInFilesView,
    async (element?: ExplorerTreeElement) => {
      const label =
        element?.kind === 'fs' ? element.label : (element?.node.label ?? 'Unknown')
      if (element?.kind === 'project' && isPlatformPackageProjectNode(element.node)) {
        if (revealPlatformPathInHostOs(element)) {
          return
        }
        await vscode.window.showWarningMessage(`无法在系统中定位 ${label}：未连接到 Electron 宿主。`)
        return
      }
      const uri = resolveUriForElement(element)
      if (uri == null) {
        await vscode.window.showWarningMessage(`无法定位 ${label}：当前没有工作区或未配置路径。`)
        return
      }
      if (!isUriUnderWorkspace(uri) && revealInHostOsIfEmbedded(uri.fsPath)) {
        return
      }
      try {
        await vscode.commands.executeCommand('revealInExplorer', uri)
      } catch (err) {
        if (revealInHostOsIfEmbedded(uri.fsPath)) {
          return
        }
        await vscode.window.showErrorMessage(`在 Files View 中定位 ${label} 失败：${String(err)}`)
      }
    }
  )
  vscode.commands.registerCommand(
    COMMANDS.copyRelativePath,
    async (element?: ExplorerTreeElement) => {
      const uri = resolveUriForElement(element)
      const label =
        element?.kind === 'fs' ? element.label : (element?.node.label ?? '该节点')
      if (uri == null) {
        await vscode.window.showWarningMessage(`${label} 没有可复制的相对路径。`)
        return
      }
      const text = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/')
      try {
        await copyTextToClipboard(text)
        await vscode.window.showInformationMessage(`已复制相对路径：${text}`)
      } catch (err) {
        await vscode.window.showErrorMessage(`复制相对路径失败：${String(err)}`)
      }
    }
  )

  // 真实目录（§7.2）
  vscode.commands.registerCommand(COMMANDS.newFile, placeholder('New File'))
  vscode.commands.registerCommand(COMMANDS.newFolder, placeholder('New Folder'))

  // package.json project configuration（§7.2）
  // Open as JSON 可立即落地，复用 path；其余先占位
  vscode.commands.registerCommand(COMMANDS.openVisualConfig, placeholder('Open Visual Config'))
  vscode.commands.registerCommand(COMMANDS.openAsJson, async (element?: ExplorerTreeElement) => {
    if (element?.kind !== 'project') {
      return
    }
    await openByPath(element.node.path, element.node.label ?? 'package.json')
  })
  vscode.commands.registerCommand(COMMANDS.validateConfig, placeholder('Validate Config'))
  vscode.commands.registerCommand(COMMANDS.regenerateLockFile, placeholder('Regenerate Lock File'))

  // property 节点（§7.2）
  vscode.commands.registerCommand(COMMANDS.openSettings, placeholder('Open Settings'))
  const loadBoardProfileFromWorkspace = async (): Promise<HostBoardProfileV1 | undefined> => {
    const fromHost = getHostEmbedContext()?.boardProfile
    if (fromHost?.frameworkModes != null && fromHost.frameworkModes.length > 0) {
      return fromHost
    }
    try {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri
      if (root == null) {
        return undefined
      }
      const hintsUri = vscode.Uri.joinPath(root, '.aily', 'coder-embed-hints.json')
      const hbuf = await vscode.workspace.fs.readFile(hintsUri)
      const h = JSON.parse(new TextDecoder('utf-8').decode(hbuf)) as {
        boardProfile?: HostBoardProfileV1
      }
      const bp = h.boardProfile
      if (bp?.frameworkModes != null && bp.frameworkModes.length > 0) {
        mergeBoardProfileIntoSnapshot(bp)
      }
      return bp
    } catch {
      return undefined
    }
  }

  vscode.commands.registerCommand(COMMANDS.openBoardProperty, async () => {
    let spec = buildBoardListSpecFromHost()
    if (spec == null) {
      const bp = await loadBoardProfileFromWorkspace()
      const items = bp?.frameworkModes
      if (bp != null && items != null && items.length > 0) {
        spec = {
          title: 'Board',
          subtitle: bp.boardNickname?.trim() || bp.boardName?.trim() || undefined,
          items
        }
      }
    }
    await openAilyBoardListEditor(spec, 'board')
  })
  vscode.commands.registerCommand(COMMANDS.changeValue, placeholder('Change Value'))
  vscode.commands.registerCommand(
    COMMANDS.revealBackingConfig,
    placeholder('Reveal Backing Config')
  )

  // Dependencies 分组（§7.2）
  const openDependencyManager = (element?: ExplorerTreeElement): void => {
    if (isLibraryGroup(element)) {
      void openAilyComponentLibraryPanel()
      return
    }
    requestHostOpenLibraryManager()
  }
  vscode.commands.registerCommand(COMMANDS.addDependency, (element?: ExplorerTreeElement) => {
    openDependencyManager(element)
  })
  vscode.commands.registerCommand(COMMANDS.openDependencyPanel, (element?: ExplorerTreeElement) => {
    openDependencyManager(element)
  })
  vscode.commands.registerCommand(COMMANDS.toggleLibraryPanel, () => {
    void toggleAilyComponentLibraryPanel()
  })

  vscode.commands.registerCommand(COMMANDS.uninstallLibrary, async (element?: ExplorerTreeElement) => {
    if (element?.kind !== 'fs' || !element.libraryRemovalTarget) return
    if (await libraryView.removeLibrary(element.libraryRemovalTarget)) {
      provider.refresh(getStableBlueprintElement('library'))
    }
  })

  // Package Status（§7.2）
  // Open Lock File 直接打开根目录下的 aily.lock.json
  vscode.commands.registerCommand(COMMANDS.retryResolve, placeholder('Retry Resolve'))
  vscode.commands.registerCommand(COMMANDS.showResolutionLog, placeholder('Show Resolution Log'))
  vscode.commands.registerCommand(COMMANDS.openLockFile, async () => {
    await openByPath('aily.lock.json', 'aily.lock.json')
  })

  // Build Outputs（§7.2）
  vscode.commands.registerCommand(COMMANDS.buildDebug, placeholder('Build Debug'))
  vscode.commands.registerCommand(COMMANDS.buildRelease, placeholder('Build Release'))
  vscode.commands.registerCommand(COMMANDS.buildSimulator, placeholder('Build Simulator'))
  vscode.commands.registerCommand(COMMANDS.clean, placeholder('Clean'))

  // Generated（§7.2）
  vscode.commands.registerCommand(COMMANDS.revealGeneratedSources, async () => {
    await revealByPath('.aily/generated', '.aily/generated')
  })
  vscode.commands.registerCommand(COMMANDS.revealBridgeFiles, async () => {
    await revealByPath('.aily/bridge', '.aily/bridge')
  })
  vscode.commands.registerCommand(COMMANDS.openCompileCommands, async () => {
    await openByPath('.aily/bridge/compile_commands.json', 'compile_commands.json')
  })

  // 内部占位：property / status 节点单击时的提示
  vscode.commands.registerCommand(
    COMMANDS.showNodeInfo,
    async (element?: ExplorerTreeElement) => {
      if (element?.kind !== 'project') {
        await vscode.window.showInformationMessage('Aily 节点：未选中')
        return
      }
      const n = element.node
      await vscode.window.showInformationMessage(`Aily 节点：${n.label} (${n.type}/${n.id})`)
    }
  )

  /** 优先宿主 postMessage 的 platformPackages，其次读 `.aily/coder-embed-hints.json` */
  const loadPlatformPackagesFromWorkspace = async (): Promise<readonly HostPlatformPackageV1[]> => {
    const fromHost = getHostEmbedContext()?.platformPackages
    if (fromHost != null && fromHost.length > 0) {
      return fromHost
    }
    try {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri
      if (root == null) {
        return []
      }
      const hintsUri = vscode.Uri.joinPath(root, '.aily', 'coder-embed-hints.json')
      const hbuf = await vscode.workspace.fs.readFile(hintsUri)
      const h = JSON.parse(new TextDecoder('utf-8').decode(hbuf)) as {
        platformPackages?: HostPlatformPackageV1[]
      }
      const list = Array.isArray(h.platformPackages) ? h.platformPackages : []
      return list
    } catch {
      return []
    }
  }

  const provider = new AilyExplorerProvider(
    vscode,
    loadBuildOutputsFromWorkspace,
    loadPlatformPackagesFromWorkspace
  )

  const basenameOfUri = (uri: vscode.Uri): string => {
    const normalized = uri.fsPath.replace(/\\/g, '/')
    const idx = normalized.lastIndexOf('/')
    return idx >= 0 ? normalized.slice(idx + 1) : normalized
  }

  let entrySync = Promise.resolve()
  const queueEntryOperation = (operation: () => Promise<void>): Promise<void> => {
    const update = entrySync.then(operation)
    entrySync = update.catch(() => {})
    return update
  }

  const syncProjectPackageEntry = async (entryRel: string, renamedFrom?: string): Promise<void> => {
    const packageUri = resolveProjectUri('package.json')
    if (packageUri == null) return
    let raw: Uint8Array
    try {
      raw = await vscode.workspace.fs.readFile(packageUri)
    } catch (error) {
      if (renamedFrom != null && (error as vscode.FileSystemError)?.code === 'FileNotFound') return
      throw error
    }
    const doc = JSON.parse(new TextDecoder().decode(raw)) as ProjectEntryManifest
    let next = entryRel
    if (renamedFrom != null) {
      const current = projectEntryInWorkspace(doc)
      if (current == null || (current !== renamedFrom && !current.startsWith(`${renamedFrom}/`))) return
      next += current.slice(renamedFrom.length)
    }
    if (doc.arduinoSketch !== true && !next.startsWith('sketch/')) {
      throw new Error('编译入口必须位于 sketch 目录内。')
    }
    const entry = doc.arduinoSketch === true ? next : next.slice('sketch/'.length)
    if (doc.entry === entry) return
    if (vscode.workspace.textDocuments.some(document => document.uri.toString() === packageUri.toString() && document.isDirty)) {
      throw new Error('请先保存 package.json 中未保存的更改。')
    }
    doc.entry = entry
    const output = new TextEncoder().encode(`${JSON.stringify(doc, null, 2)}\n`)
    if (coderUseEmbedHostNativeFsBridge && packageUri.scheme === 'file') {
      await writeNativeCompileEntryManifest(packageUri.fsPath, raw, output)
    } else {
      await vscode.workspace.fs.writeFile(packageUri, output)
    }
  }

  // User View 中的编译入口文件：写入 package.json entry。
  vscode.commands.registerCommand(COMMANDS.setAsMainEntry, async (element?: ExplorerTreeElement) => {
    const rel = compileEntryPath(element)
    if (rel == null) {
      return
    }
    try {
      await queueEntryOperation(() => syncProjectPackageEntry(rel))
    } catch (error) {
      await vscode.window.showErrorMessage(`更新编译入口失败：${String(error)}`)
      return
    }
    refreshUserViewGroup()
    await vscode.window.showInformationMessage(`已将编译入口设为：${rel.replace(/\\/g, '/')}`)
  })

  const relativePath = (uri: vscode.Uri): string => vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/')
  const showFileNoteError = (error: unknown): void => {
    void vscode.window.showErrorMessage(initialAilyViewCommands.saveFileNoteFailed, {
      modal: true,
      detail: String(error)
    })
  }

  vscode.commands.registerCommand(COMMANDS.editFileNote, async (element?: ExplorerTreeElement) => {
    const path = fileNotePath(element)
    const notes = provider.fileNotes
    if (element == null || path == null || notes == null) return
    try {
      await notes.load()
      const value = await vscode.window.showInputBox({
        title: `${initialAilyViewCommands.editFileNote} — ${elementLabel(element)}`,
        prompt: initialAilyViewCommands.fileNotePrompt,
        ignoreFocusOut: true,
        value: notes.get(path)
      })
      if (value == null) return
      await queueEntryOperation(async () => {
        if (provider.fileNotes !== notes) return
        const uri = vscode.Uri.joinPath(notes.root, path)
        await vscode.workspace.fs.stat(uri)
        await notes.set(path, value)
        if (provider.fileNotes === notes) provider.refresh(element)
      })
    } catch (error) {
      showFileNoteError(error)
    }
  })

  const refreshRenamedNode = (oldRel: string, newRel: string, newUri: vscode.Uri): void => {
    const nodeId = findBlueprintNodeIdByRelPath(oldRel)
    if ((nodeId != null && isSrcCppEntryNodeId(nodeId)) ||
      shouldRefreshStartHereNativeWatch(oldRel) || shouldRefreshStartHereNativeWatch(newRel)) {
      refreshUserViewGroup()
      return
    }
    if (nodeId != null) blueprintPathOverrides.set(nodeId, { label: basenameOfUri(newUri), path: newRel })
    provider.refresh()
  }

  /** 原生 Explorer 重命名完成后，同步 Aily View 蓝图节点与 package.json */
  vscode.workspace.onDidRenameFiles((event) => {
    for (const { oldUri, newUri } of event.files) {
      if (!isUriUnderWorkspace(oldUri) || !isUriUnderWorkspace(newUri)) continue
      const oldRel = relativePath(oldUri)
      const newRel = relativePath(newUri)
      const notes = provider.fileNotes
      void queueEntryOperation(async () => {
        if (provider.fileNotes !== notes) return
        try {
          await syncProjectPackageEntry(newRel, oldRel)
        } catch (error) {
          void vscode.window.showErrorMessage(`更新编译入口失败：${String(error)}`)
        }
        await notes?.updatePath(oldRel, newRel).catch(showFileNoteError)
        if (provider.fileNotes === notes) refreshRenamedNode(oldRel, newRel, newUri)
      })
    }
  })

  vscode.commands.registerCommand(COMMANDS.refreshPackages, async () => {
    provider.refresh()
  })

  const treeView = vscode.window.createTreeView(AILY_VIEW_ID, {
    treeDataProvider: provider,
    showCollapseAll: true
  })

  let activeFileGeneration = 0
  let activeFileReveal = Promise.resolve()
  const revealActiveFile = (): void => {
    const generation = ++activeFileGeneration
    const uri = vscode.window.activeTextEditor?.document.uri
    if (uri == null || !treeView.visible) return
    // Serialize reveals and discard stale lookups when tabs change quickly.
    activeFileReveal = activeFileReveal.then(async () => {
      if (generation !== activeFileGeneration) return
      const element = await provider.findFile(uri)
      if (element != null && generation === activeFileGeneration && treeView.visible) {
        await treeView.reveal(element, { select: true, focus: false })
      }
    }).catch(() => { /* Deleted or unmapped files leave the current selection intact. */ })
  }
  vscode.window.onDidChangeActiveTextEditor(revealActiveFile)
  treeView.onDidChangeVisibility(event => { if (event.visible) revealActiveFile() })
  provider.onDidChangeTreeData(revealActiveFile)
  revealActiveFile()

  onDidImportDroppedFiles(() => refreshDynamicBlueprintSections(provider))

  vscode.commands.registerCommand(COMMANDS.rename, async (element?: ExplorerTreeElement) => {
    const label = elementLabel(element)

    if (element?.kind === 'project' && isPlatformPackageProjectNode(element.node)) {
      await vscode.window.showWarningMessage(`无法重命名 ${label}：平台包目录为只读。`)
      return
    }

    const uri = resolveUriForElement(element)

    if (uri == null) {
      await vscode.window.showWarningMessage(`无法重命名 ${label}：未找到磁盘路径。`)
      return
    }
    if (!isUriUnderWorkspace(uri)) {
      await vscode.window.showWarningMessage(`无法重命名 ${label}：仅支持工作区内路径。`)
      return
    }

    const currentName =
      element?.kind === 'fs' ? element.label : basenameOfUri(uri)
    const notes = provider.fileNotes

    const result = await startVirtualTreeInlineRename({
      treeView,
      element,
      currentName,
      isDirectory: isRenameTargetDirectory(element),
      validateName: validateRenameEntryName,
      onCommit: newName => queueEntryOperation(async () => {
        const targetUri = vscode.Uri.joinPath(vscode.Uri.joinPath(uri, '..'), newName)
        try {
          await vscode.workspace.fs.stat(targetUri)
          throw new Error(`「${newName}」已存在`)
        } catch (err) {
          if (err instanceof Error && err.message.includes('已存在')) {
            throw err
          }
          /* 目标不存在，可继续 */
        }
        const oldRel = relativePath(uri)
        const newRel = relativePath(targetUri)
        await vscode.workspace.fs.rename(uri, targetUri, { overwrite: false })
        // workspace.fs.rename does not emit onDidRenameFiles for this tree.
        try {
          await syncProjectPackageEntry(newRel, oldRel)
        } catch (error) {
          try {
            await vscode.workspace.fs.rename(targetUri, uri, { overwrite: false })
          } catch (rollbackError) {
            throw new Error(`更新编译入口失败：${String(error)}；无法撤回重命名：${String(rollbackError)}`)
          }
          throw error
        }
        await notes?.updatePath(oldRel, newRel).catch(showFileNoteError)
        refreshRenamedNode(oldRel, newRel, targetUri)
      })
    }).catch(async (err: unknown) => {
      if (err instanceof Error && err.message.length > 0) {
        await vscode.window.showErrorMessage(`重命名 ${label} 失败：${err.message}`)
      }
      return 'cancelled' as const
    })

    if (result === 'unavailable') {
      await vscode.window.showWarningMessage(
        `无法在 Aily View 中开启内联重命名：${label}。请确认节点已选中后重试。`
      )
    }
  })

  /** node_modules 变更时刷新已安装包与 Library 中的 Aily/Arduino 库映射。 */
  let nodeModulesWatcher: vscode.FileSystemWatcher | undefined
  const setupNodeModulesWatcher = (): void => {
    nodeModulesWatcher?.dispose()
    nodeModulesWatcher = undefined
    const root = vscode.workspace.workspaceFolders?.[0]
    if (root == null) {
      return
    }
    nodeModulesWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, `${NODE_MODULES_REL}/**`)
    )
    const bump = (): void => {
      provider.refresh()
    }
    nodeModulesWatcher.onDidCreate(bump)
    nodeModulesWatcher.onDidDelete(bump)
    nodeModulesWatcher.onDidChange(bump)
  }
  setupNodeModulesWatcher()

  /** sketch/libraries/ 变更时刷新 Library 子树 */
  let componentsWatcher: vscode.FileSystemWatcher | undefined
  const setupComponentsWatcher = (): void => {
    componentsWatcher?.dispose()
    componentsWatcher = undefined
    const root = vscode.workspace.workspaceFolders?.[0]
    if (root == null) {
      return
    }
    componentsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, `${COMPONENTS_REL}/**`)
    )
    const bump = (): void => {
      const libraryEl = getStableBlueprintElement('library')
      provider.refresh(libraryEl)
    }
    componentsWatcher.onDidCreate(bump)
    componentsWatcher.onDidDelete(bump)
    componentsWatcher.onDidChange(bump)
  }
  setupComponentsWatcher()

  const refreshUserViewGroup = (): void => {
    const userViewEl = getStableBlueprintElement('user-view')
    if (userViewEl != null) {
      provider.refresh(userViewEl)
    } else {
      provider.refresh()
    }
  }

  /** Build Outputs / release 编译产物：失效 hints 缓存并定向刷新 release 子树。 */
  const refreshReleaseBuildOutputs = (): void => {
    buildOutputsCache = undefined
    const releaseEl = getStableBlueprintElement('build-release')
    if (releaseEl != null) {
      provider.refresh(releaseEl)
    } else {
      refreshDynamicBlueprintSections(provider)
    }
  }

  const bumpReleaseBuildOutputsFromUri = (uri?: vscode.Uri): void => {
    const fsPath = uri?.fsPath?.replace(/\\/g, '/') ?? ''
    if (fsPath.length > 0 && !shouldRefreshBuildOutputsNativeWatch(fsPath)) {
      return
    }
    refreshReleaseBuildOutputs()
  }

  const bumpStartHereFromUri = (uri?: vscode.Uri): void => {
    const fsPath = uri?.fsPath?.replace(/\\/g, '/') ?? ''
    if (fsPath.length > 0 && !shouldRefreshStartHereNativeWatch(fsPath)) {
      return
    }
    refreshUserViewGroup()
  }

  /** sketch/src/ 变更时刷新 User View（非嵌入模式兜底） */
  let srcWatcher: vscode.FileSystemWatcher | undefined
  const setupSrcWatcher = (): void => {
    srcWatcher?.dispose()
    srcWatcher = undefined
    const root = vscode.workspace.workspaceFolders?.[0]
    if (root == null) {
      return
    }
    srcWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, '**/*.{ino,pde,c,cc,cpp,cxx,h,hpp,hh,S,s}')
    )
    srcWatcher.onDidCreate((uri) => bumpStartHereFromUri(uri))
    srcWatcher.onDidDelete((uri) => bumpStartHereFromUri(uri))
    srcWatcher.onDidChange((uri) => bumpStartHereFromUri(uri))
  }
  setupSrcWatcher()

  /** .aily/build 与 coder-embed-hints 变更时刷新 release 产物虚拟节点（非嵌入模式兜底） */
  let buildOutputsWatcher: vscode.FileSystemWatcher | undefined
  const setupBuildOutputsWatcher = (): void => {
    buildOutputsWatcher?.dispose()
    buildOutputsWatcher = undefined
    const root = vscode.workspace.workspaceFolders?.[0]
    if (root == null) {
      return
    }
    buildOutputsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, '.aily/{build/**,coder-embed-hints.json}')
    )
    buildOutputsWatcher.onDidCreate((uri) => bumpReleaseBuildOutputsFromUri(uri))
    buildOutputsWatcher.onDidDelete((uri) => bumpReleaseBuildOutputsFromUri(uri))
    buildOutputsWatcher.onDidChange((uri) => bumpReleaseBuildOutputsFromUri(uri))
  }
  setupBuildOutputsWatcher()

  /** 嵌入 Electron：系统级复制/删除/移动走宿主 fs.watch */
  let disposeEmbedSrcWatch: (() => void) | undefined
  let embedSrcWatchGeneration = 0
  const setupEmbedSrcNativeWatcher = (): void => {
    const generation = ++embedSrcWatchGeneration
    disposeEmbedSrcWatch?.()
    disposeEmbedSrcWatch = undefined
    if (!coderUseEmbedHostNativeFsBridge) {
      return
    }
    const root = vscode.workspace.workspaceFolders?.[0]
    if (root == null) {
      return
    }
    void startWorkspaceNativeWatch(root.uri.fsPath, (ev) => {
      if (ev.filename && isWorkspaceHistoryTemporaryFile(ev.filename)) return
      if (shouldRefreshStartHereNativeWatch(ev.filename)) {
        refreshUserViewGroup()
      }
      if (shouldRefreshBuildOutputsNativeWatch(ev.filename)) {
        refreshReleaseBuildOutputs()
      }
    })
      .then((dispose) => {
        if (generation !== embedSrcWatchGeneration) {
          dispose()
          return
        }
        disposeEmbedSrcWatch = dispose
      })
      .catch(() => {})
  }
  setupEmbedSrcNativeWatcher()

  let projectPackageWatcher: vscode.FileSystemWatcher | undefined
  const setupProjectPackageWatcher = (): void => {
    projectPackageWatcher?.dispose()
    projectPackageWatcher = undefined
    const root = vscode.workspace.workspaceFolders?.[0]
    if (root == null) {
      return
    }
    projectPackageWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(root, 'package.json')
    )
    const refreshProjectLibraries = (): void => {
      refreshUserViewGroup()
      provider.refresh(getStableBlueprintElement('library'))
    }
    projectPackageWatcher.onDidChange(refreshProjectLibraries)
    projectPackageWatcher.onDidCreate(refreshProjectLibraries)
    projectPackageWatcher.onDidDelete(refreshProjectLibraries)
  }
  setupProjectPackageWatcher()

  /** VS Code 工作区内删除文件（嵌入模式补充） */
  if (typeof vscode.workspace.onDidDeleteFiles === 'function') {
    vscode.workspace.onDidDeleteFiles((event) => {
      for (const uri of event.files) {
        bumpStartHereFromUri(uri)
        if (!isUriUnderWorkspace(uri)) continue
        const path = relativePath(uri)
        const notes = provider.fileNotes
        void queueEntryOperation(async () => {
          await notes?.updatePath(path).catch(showFileNoteError)
        })
      }
    })
  }

  vscode.workspace.onDidChangeWorkspaceFolders(() => {
    buildOutputsCache = undefined
    setupNodeModulesWatcher()
    setupComponentsWatcher()
    setupSrcWatcher()
    setupBuildOutputsWatcher()
    setupEmbedSrcNativeWatcher()
    setupProjectPackageWatcher()
    provider.refresh()
  })

  onHostEmbedContextChanged(() => {
    // 宿主推送新上下文时，让 hint 兜底也走一次盘上读取，避免编译完成后仍用旧路径
    buildOutputsCache = undefined
    // 定向刷新动态分组，避免 refresh(undefined) 与 Board 自定义编辑器打开竞态导致同级节点 UI 消失
    refreshDynamicBlueprintSections(provider)
    if ((getHostEmbedContext()?.boardProfile?.frameworkModes?.length ?? 0) === 0) {
      void loadBoardProfileFromWorkspace()
    }
  })
})
