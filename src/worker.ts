import { execFile } from 'node:child_process'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import type {
  MemberTranscriptResponse,
  SwarmPanelSnapshot
} from './protocol'
import {
  collectSessionCorrelation,
  DEFAULT_ACTIVE_STALE_MS,
  discoverSwarms,
  resolveBrainRoots,
  resolveFocusedWorkspace,
  type BrainRootConfig,
  type DiscoveredSwarmRecord,
  type FocusedWorkspaceInfo,
  type RecentAgentStatusEvent
} from './discovery'
import {
  enforceSnapshotBudget,
  isRecord,
  MAX_SNAPSHOT_BYTES,
  readNonEmptyString,
  safeJsonParse
} from './parser'
import { getMemberTranscript } from './transcript'

export const PLUGIN_ID = 'agy-swarm-panel'
export const FALLBACK_PLUGIN_KEY = 'local.agy-swarm-panel'
export const DEFAULT_ORCA_MAC_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
export const MIN_POLL_INTERVAL_MS = 1000
export const MAX_POLL_INTERVAL_MS = 15000
export const DEFAULT_POLL_INTERVAL_MS = 2000
const WATCH_DEBOUNCE_MS = 150
const RECENT_EVENT_TTL_MS = 10 * 60 * 1000
const MAX_RECENT_EVENTS = 100
export const AUTO_OPENED_SWARM_IDS_STORAGE_KEY = 'autoOpenedSwarmIds'
export const MAX_PERSISTED_AUTO_OPENED_IDS = 50

export interface PluginSettings {
  autoOpenOnSwarmStart: boolean
  hideStatusBarWhenInactive: boolean
  pollIntervalMs: number
  extraBrainPaths: string
}

export interface CliRunResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type CliRunner = (command: string, args: readonly string[]) => Promise<CliRunResult>

export interface WorkerRuntimeOverrides {
  cliRunner?: CliRunner
  brainRoots?: readonly BrainRootConfig[]
  env?: NodeJS.ProcessEnv
  homeDir?: string
  platform?: NodeJS.Platform
  now?: () => number
  activeStaleMs?: number
  modulePath?: string
  disableWatchers?: boolean
  disablePolling?: boolean
}

let runtimeOverrides: WorkerRuntimeOverrides = {}

export function configureWorkerRuntimeForTest(overrides: WorkerRuntimeOverrides): void {
  runtimeOverrides = { ...overrides }
}

export function resetWorkerRuntimeForTest(): void {
  runtimeOverrides = {}
}

export function clampPollIntervalMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_POLL_INTERVAL_MS
  }
  const rounded = Math.round(value)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, rounded))
}

export function parsePluginSettings(raw: Record<string, JsonValue> | undefined): PluginSettings {
  const autoOpenOnSwarmStart =
    typeof raw?.autoOpenOnSwarmStart === 'boolean' ? raw.autoOpenOnSwarmStart : true
  const hideStatusBarWhenInactive =
    typeof raw?.hideStatusBarWhenInactive === 'boolean' ? raw.hideStatusBarWhenInactive : true
  const pollIntervalMs = clampPollIntervalMs(raw?.pollIntervalMs)
  const extraBrainPaths =
    typeof raw?.extraBrainPaths === 'string' ? raw.extraBrainPaths : ''

  return {
    autoOpenOnSwarmStart,
    hideStatusBarWhenInactive,
    pollIntervalMs,
    extraBrainPaths
  }
}

const defaultCliRunner: CliRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, [...args], { timeout: 5000, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const exitCode = isRecord(err) && typeof err.code === 'number' ? err.code : 1
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' && stderr.length > 0 ? stderr : err.message,
          exitCode
        })
        return
      }
      resolve({
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        exitCode: 0
      })
    })
  })

export function resolveOrcaCliCommand(options?: {
  env?: NodeJS.ProcessEnv
  exists?: (p: string) => boolean
}): string {
  const env = options?.env ?? runtimeOverrides.env ?? process.env
  const exists = options?.exists ?? existsSync

  const fromEnv = env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) {
    return fromEnv
  }
  if (exists(DEFAULT_ORCA_MAC_CLI)) {
    return DEFAULT_ORCA_MAC_CLI
  }
  return 'orca'
}

export function extractPluginKeyFromPath(modulePath: string): string | null {
  const normalized = modulePath.replace(/\\/g, '/')
  const match = /\/plugins\/([^/]+)\//.exec(normalized)
  if (match && match[1] && match[1].trim().length > 0) {
    return match[1].trim()
  }
  return null
}

function getCurrentModulePath(): string {
  if (runtimeOverrides.modulePath) {
    return runtimeOverrides.modulePath
  }
  try {
    return fileURLToPath(import.meta.url)
  } catch {
    return ''
  }
}

function extractPluginKeyFromListJson(stdout: string): string | null {
  const parsed = safeJsonParse(stdout)
  let entries: unknown[] = []
  if (Array.isArray(parsed)) {
    entries = parsed
  } else if (isRecord(parsed)) {
    if (Array.isArray(parsed.plugins)) {
      entries = parsed.plugins
    } else if (isRecord(parsed.result) && Array.isArray(parsed.result.plugins)) {
      entries = parsed.result.plugins
    } else if (Array.isArray(parsed.result)) {
      entries = parsed.result
    }
  }

  for (const item of entries) {
    if (!isRecord(item)) continue
    const pluginKey = readNonEmptyString(item, 'pluginKey', 'key')
    const id =
      readNonEmptyString(item, 'id') ??
      (isRecord(item.manifest) ? readNonEmptyString(item.manifest, 'id') : null)
    if (id === PLUGIN_ID && pluginKey) {
      return pluginKey
    }
    if (pluginKey && pluginKey.endsWith(`.${PLUGIN_ID}`)) {
      return pluginKey
    }
  }
  return null
}

export async function resolveOwnPluginKey(options?: {
  modulePath?: string
  orcaCli?: string
  cliRunner?: CliRunner
}): Promise<string> {
  const modulePath = options?.modulePath ?? getCurrentModulePath()
  const fromPath = extractPluginKeyFromPath(modulePath)
  if (fromPath) {
    return fromPath
  }

  const orcaCli = options?.orcaCli ?? resolveOrcaCliCommand()
  const runner = options?.cliRunner ?? runtimeOverrides.cliRunner ?? defaultCliRunner

  try {
    const res = await runner(orcaCli, ['plugin', 'list', '--json'])
    if (res.exitCode === 0 && res.stdout.trim().length > 0) {
      const discovered = extractPluginKeyFromListJson(res.stdout)
      if (discovered) {
        return discovered
      }
    }
  } catch {
    // Fall back to local key below.
  }

  return FALLBACK_PLUGIN_KEY
}

function computeSnapshotFingerprint(snapshot: SwarmPanelSnapshot): string {
  const { generatedAt: _ignored, ...rest } = snapshot
  return JSON.stringify(rest)
}

interface WorkerRuntime {
  orca: OrcaWorkerApi
  disposed: boolean
  disposables: Disposable[]
  watchers: Map<string, FSWatcher>
  pollTimer: ReturnType<typeof setInterval> | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  settings: PluginSettings
  cachedWorkspaceContext:
    | {
        workspaceId?: string
        branch: string
        displayName: string
        terminals: { id: string; title?: string }[]
      }
    | null
    | undefined
  recentAgentEvents: RecentAgentStatusEvent[]
  selectionMode: 'auto' | 'manual'
  selectedSwarmId: string | null
  lastDiscoveredSwarms: DiscoveredSwarmRecord[]
  lastSnapshot: SwarmPanelSnapshot
  lastSnapshotFingerprint: string
  lastStatusBarSignature: string
  autoOpenedSwarmIds: Set<string>
  cachedPluginKey: string | null
  refreshInFlight: Promise<SwarmPanelSnapshot> | null
  refreshPending: boolean
}

let activeRuntime: WorkerRuntime | null = null

function createEmptySnapshot(nowMs: number): SwarmPanelSnapshot {
  return {
    generatedAt: nowMs,
    workspace: { workspaceId: null, displayName: null, branch: null, path: null },
    selectionMode: 'auto',
    selectedSwarmId: null,
    activeSwarmId: null,
    activeSwarm: null,
    recentSwarms: [],
    warnings: []
  }
}

function getNowMs(): number {
  return runtimeOverrides.now ? runtimeOverrides.now() : Date.now()
}

function getBrainRootsForRuntime(rt: WorkerRuntime): readonly BrainRootConfig[] {
  if (runtimeOverrides.brainRoots) {
    return runtimeOverrides.brainRoots
  }
  return resolveBrainRoots({
    extraBrainPaths: rt.settings.extraBrainPaths,
    env: runtimeOverrides.env,
    homeDir: runtimeOverrides.homeDir,
    platform: runtimeOverrides.platform
  })
}

function pruneRecentAgentEvents(rt: WorkerRuntime, nowMs: number): void {
  const cutoff = nowMs - RECENT_EVENT_TTL_MS
  rt.recentAgentEvents = rt.recentAgentEvents.filter((evt) => evt.receivedAt >= cutoff)
  if (rt.recentAgentEvents.length > MAX_RECENT_EVENTS) {
    rt.recentAgentEvents = rt.recentAgentEvents.slice(
      rt.recentAgentEvents.length - MAX_RECENT_EVENTS
    )
  }
}

function pickActiveSwarmForWorkspace(
  swarms: readonly DiscoveredSwarmRecord[],
  workspace: FocusedWorkspaceInfo
): DiscoveredSwarmRecord | null {
  const hasWorkspaceFilter = workspace.workspaceId !== null || workspace.canonicalPath !== null
  if (hasWorkspaceFilter) {
    return swarms.find((item) => item.summary.isActive && item.summary.matchesWorkspace) ?? null
  }
  return swarms.find((item) => item.summary.isActive) ?? null
}

function computeStatusBarPayload(
  activeSwarm: DiscoveredSwarmRecord | null,
  settings: PluginSettings
): {
  id: 'swarm-status'
  visible: boolean
  icon?: 'layers'
  text?: string
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip?: string
} {
  if (!activeSwarm) {
    if (settings.hideStatusBarWhenInactive) {
      return { id: 'swarm-status', visible: false }
    }
    return {
      id: 'swarm-status',
      visible: true,
      icon: 'layers',
      text: 'Swarm',
      tone: 'neutral',
      tooltip: 'Open AgY Swarm Panel (no active swarm)'
    }
  }

  const workers = activeSwarm.detail.members.filter((m) => m.role !== 'coordinator')
  const workingCount = workers.filter((m) => !m.killed && m.phase === 'working').length
  const waitingCount = workers.filter(
    (m) => !m.killed && (m.phase === 'waiting' || m.phase === 'running')
  ).length
  const totalWorkers = workers.length

  const latestMsg =
    activeSwarm.detail.messages.length > 0
      ? activeSwarm.detail.messages[activeSwarm.detail.messages.length - 1]
      : null

  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'success'
  if (latestMsg && (latestMsg.kind === 'stall' || latestMsg.kind === 'escalate')) {
    tone = 'warning'
  } else if (workingCount > 0) {
    tone = 'accent'
  }

  const text =
    totalWorkers > 0 ? `Swarm ${workingCount}/${totalWorkers}` : 'Swarm Active'
  const tooltip = `${activeSwarm.detail.title} — ${workingCount} working, ${waitingCount} waiting (${activeSwarm.detail.totalMessageCount} msgs)`

  return {
    id: 'swarm-status',
    visible: true,
    icon: 'layers',
    text,
    tone,
    tooltip
  }
}

async function updateStatusBar(
  rt: WorkerRuntime,
  activeSwarm: DiscoveredSwarmRecord | null
): Promise<void> {
  if (rt.disposed || !rt.orca.host.has('statusBar.update')) {
    return
  }
  const payload = computeStatusBarPayload(activeSwarm, rt.settings)
  const signature = JSON.stringify(payload)
  if (signature === rt.lastStatusBarSignature) {
    return
  }
  rt.lastStatusBarSignature = signature
  try {
    await rt.orca.host.call('statusBar.update', payload)
  } catch (err: unknown) {
    rt.orca.log(
      `statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

async function openSwarmPanelViaCli(
  rt: WorkerRuntime
): Promise<{ opened: boolean; pluginKey: string; error?: string }> {
  const orcaCli = resolveOrcaCliCommand()
  const runner = runtimeOverrides.cliRunner ?? defaultCliRunner

  if (!rt.cachedPluginKey) {
    rt.cachedPluginKey = await resolveOwnPluginKey({ orcaCli, cliRunner: runner })
  }
  const pluginKey = rt.cachedPluginKey

  try {
    const res = await runner(orcaCli, ['plugin', 'open', pluginKey, '--panel', 'swarm'])
    if (res.exitCode !== 0) {
      const errMsg = res.stderr.trim() || `exit code ${res.exitCode}`
      rt.orca.log(`Auto/command open panel failed (${pluginKey}): ${errMsg}`)
      return { opened: false, pluginKey, error: errMsg }
    }
    return { opened: true, pluginKey }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err)
    rt.orca.log(`Auto/command open panel threw (${pluginKey}): ${errMsg}`)
    return { opened: false, pluginKey, error: errMsg }
  }
}

async function loadAutoOpenedSwarmIds(rt: WorkerRuntime): Promise<void> {
  try {
    const stored = await rt.orca.storage.get(AUTO_OPENED_SWARM_IDS_STORAGE_KEY)
    if (!Array.isArray(stored)) {
      return
    }
    const validIds: string[] = []
    for (const item of stored) {
      if (typeof item === 'string' && item.trim().length > 0) {
        validIds.push(item.trim())
      }
    }
    const bounded =
      validIds.length > MAX_PERSISTED_AUTO_OPENED_IDS
        ? validIds.slice(validIds.length - MAX_PERSISTED_AUTO_OPENED_IDS)
        : validIds
    rt.autoOpenedSwarmIds = new Set(bounded)
  } catch (err: unknown) {
    rt.orca.log(
      `storage.get(${AUTO_OPENED_SWARM_IDS_STORAGE_KEY}) failed: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

async function persistAutoOpenedSwarmIds(rt: WorkerRuntime): Promise<void> {
  const all = Array.from(rt.autoOpenedSwarmIds)
  const bounded =
    all.length > MAX_PERSISTED_AUTO_OPENED_IDS
      ? all.slice(all.length - MAX_PERSISTED_AUTO_OPENED_IDS)
      : all
  if (bounded.length !== all.length) {
    rt.autoOpenedSwarmIds = new Set(bounded)
  }
  try {
    await rt.orca.storage.set(AUTO_OPENED_SWARM_IDS_STORAGE_KEY, bounded)
  } catch (err: unknown) {
    rt.orca.log(
      `storage.set(${AUTO_OPENED_SWARM_IDS_STORAGE_KEY}) failed: ${err instanceof Error ? err.message : String(err)}`
    )
  }
}

async function maybeAutoOpenSwarmPanel(
  rt: WorkerRuntime,
  activeSwarm: DiscoveredSwarmRecord | null
): Promise<void> {
  if (rt.disposed || !rt.settings.autoOpenOnSwarmStart) {
    return
  }
  if (!activeSwarm || !activeSwarm.summary.isActive) {
    return
  }
  const swarmId = activeSwarm.summary.swarmId
  if (rt.autoOpenedSwarmIds.has(swarmId)) {
    return
  }
  // Mark opened synchronously before awaiting storage/CLI so concurrent refreshes cannot double-open.
  rt.autoOpenedSwarmIds.add(swarmId)
  await persistAutoOpenedSwarmIds(rt)
  if (rt.disposed) {
    return
  }
  await openSwarmPanelViaCli(rt)
}

function syncFileWatchers(
  rt: WorkerRuntime,
  roots: readonly BrainRootConfig[],
  selectedRecord: DiscoveredSwarmRecord | null
): void {
  if (rt.disposed || runtimeOverrides.disableWatchers) {
    return
  }

  const desiredDirs = new Set<string>()
  for (const root of roots) {
    if (existsSync(root.path)) {
      desiredDirs.add(root.path)
    }
  }
  if (selectedRecord) {
    if (existsSync(selectedRecord.swarmMetaDir)) {
      desiredDirs.add(selectedRecord.swarmMetaDir)
    }
    if (existsSync(selectedRecord.viewDir)) {
      desiredDirs.add(selectedRecord.viewDir)
    }
  }

  // Close stale watchers.
  for (const [dir, watcher] of rt.watchers.entries()) {
    if (!desiredDirs.has(dir)) {
      try {
        watcher.close()
      } catch {
        // Ignore watcher teardown errors.
      }
      rt.watchers.delete(dir)
    }
  }

  // Open new watchers.
  for (const dir of desiredDirs) {
    if (rt.watchers.has(dir)) {
      continue
    }
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        scheduleDebouncedRefresh(rt)
      })
      watcher.on('error', () => {
        try {
          watcher.close()
        } catch {
          // Ignore.
        }
        rt.watchers.delete(dir)
      })
      rt.watchers.set(dir, watcher)
    } catch {
      // Directory may have disappeared or OS watcher limit reached; polling still covers updates.
    }
  }
}

function scheduleDebouncedRefresh(rt: WorkerRuntime): void {
  if (rt.disposed) {
    return
  }
  if (rt.debounceTimer !== null) {
    clearTimeout(rt.debounceTimer)
  }
  rt.debounceTimer = setTimeout(() => {
    rt.debounceTimer = null
    void refreshState(rt, { postIfChanged: true })
  }, WATCH_DEBOUNCE_MS)
}

function restartPollTimer(rt: WorkerRuntime): void {
  if (rt.pollTimer !== null) {
    clearInterval(rt.pollTimer)
    rt.pollTimer = null
  }
  if (rt.disposed || runtimeOverrides.disablePolling) {
    return
  }
  rt.pollTimer = setInterval(() => {
    if (rt.disposed) return
    void refreshState(rt, { postIfChanged: true })
  }, rt.settings.pollIntervalMs)
  if (typeof rt.pollTimer.unref === 'function') {
    rt.pollTimer.unref()
  }
}

async function performRefresh(
  rt: WorkerRuntime,
  options: { postIfChanged: boolean; forcePost?: boolean }
): Promise<SwarmPanelSnapshot> {
  const nowMs = getNowMs()
  pruneRecentAgentEvents(rt, nowMs)

  const { workspace, warnings: workspaceWarnings } = await resolveFocusedWorkspace(
    rt.orca,
    rt.cachedWorkspaceContext
  )
  if (rt.disposed) {
    return rt.lastSnapshot
  }

  const correlation = await collectSessionCorrelation(
    rt.orca,
    workspace.workspaceId,
    rt.recentAgentEvents
  )
  if (rt.disposed) {
    return rt.lastSnapshot
  }

  const roots = getBrainRootsForRuntime(rt)
  const discovery = await discoverSwarms({
    roots,
    workspace,
    correlation,
    nowMs,
    activeStaleMs: runtimeOverrides.activeStaleMs ?? DEFAULT_ACTIVE_STALE_MS,
    platform: runtimeOverrides.platform
  })
  if (rt.disposed) {
    return rt.lastSnapshot
  }

  rt.lastDiscoveredSwarms = discovery.swarms

  const activeSwarmRecord = pickActiveSwarmForWorkspace(discovery.swarms, workspace)
  const activeSwarmId = activeSwarmRecord ? activeSwarmRecord.summary.swarmId : null

  let selectedRecord: DiscoveredSwarmRecord | null = null
  if (rt.selectionMode === 'manual' && rt.selectedSwarmId) {
    selectedRecord =
      discovery.swarms.find((item) => item.summary.swarmId === rt.selectedSwarmId) ?? null
    if (!selectedRecord) {
      rt.selectionMode = 'auto'
      rt.selectedSwarmId = null
    }
  }
  if (rt.selectionMode === 'auto') {
    selectedRecord = activeSwarmRecord
    rt.selectedSwarmId = activeSwarmId
  }

  const recentSwarms = [...discovery.recentSwarms]
  if (
    selectedRecord &&
    !recentSwarms.some((item) => item.swarmId === selectedRecord.summary.swarmId)
  ) {
    recentSwarms.unshift(selectedRecord.summary)
    if (recentSwarms.length > 20) {
      recentSwarms.length = 20
    }
  }

  const warnings = [...workspaceWarnings, ...discovery.warnings]

  const rawSnapshot: SwarmPanelSnapshot = {
    generatedAt: nowMs,
    workspace: {
      workspaceId: workspace.workspaceId,
      displayName: workspace.displayName,
      branch: workspace.branch,
      path: workspace.path
    },
    selectionMode: rt.selectionMode,
    selectedSwarmId: selectedRecord ? selectedRecord.summary.swarmId : null,
    activeSwarmId,
    activeSwarm: selectedRecord ? selectedRecord.detail : null,
    recentSwarms,
    warnings
  }

  const snapshot = enforceSnapshotBudget(rawSnapshot, MAX_SNAPSHOT_BYTES)
  const fingerprint = computeSnapshotFingerprint(snapshot)
  const changed = fingerprint !== rt.lastSnapshotFingerprint

  rt.lastSnapshot = snapshot
  rt.lastSnapshotFingerprint = fingerprint

  syncFileWatchers(rt, roots, selectedRecord)
  await updateStatusBar(rt, activeSwarmRecord)

  if (!rt.disposed && (options.forcePost || (options.postIfChanged && changed))) {
    try {
      rt.orca.panels.post('swarm.updated', snapshot)
    } catch (err: unknown) {
      rt.orca.log(`panels.post failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Fire auto-open outside the refresh critical section so slow CLI calls never block
  // snapshot posting or panel swarm.getState requests.
  void maybeAutoOpenSwarmPanel(rt, activeSwarmRecord).catch((err: unknown) => {
    if (!rt.disposed) {
      rt.orca.log(
        `maybeAutoOpenSwarmPanel failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  })

  return snapshot
}

async function refreshState(
  rt: WorkerRuntime,
  options: { postIfChanged: boolean; forcePost?: boolean }
): Promise<SwarmPanelSnapshot> {
  if (rt.disposed) {
    return rt.lastSnapshot
  }
  if (rt.refreshInFlight) {
    rt.refreshPending = true
    const current = await rt.refreshInFlight
    if (rt.refreshPending && !rt.disposed) {
      rt.refreshPending = false
      return refreshState(rt, options)
    }
    return current
  }

  const promise = performRefresh(rt, options).finally(() => {
    if (rt.refreshInFlight === promise) {
      rt.refreshInFlight = null
    }
  })
  rt.refreshInFlight = promise
  const result = await promise

  if (rt.refreshPending && !rt.disposed) {
    rt.refreshPending = false
    return refreshState(rt, { postIfChanged: true })
  }
  return result
}

async function reloadSettings(rt: WorkerRuntime): Promise<void> {
  try {
    const rawSettings = await rt.orca.settings.get()
    rt.settings = parsePluginSettings(rawSettings)
  } catch (err: unknown) {
    rt.orca.log(`settings.get failed: ${err instanceof Error ? err.message : String(err)}`)
    rt.settings = parsePluginSettings(undefined)
  }
}

async function handleGetMemberTranscript(
  rt: WorkerRuntime,
  input: { swarmId: string; memberName: string; limit?: number }
): Promise<MemberTranscriptResponse> {
  const swarmId = typeof input?.swarmId === 'string' ? input.swarmId.trim() : ''
  const memberName = typeof input?.memberName === 'string' ? input.memberName.trim() : ''
  if (!swarmId || !memberName) {
    return {
      swarmId,
      memberName,
      conversationId: null,
      transcriptPath: null,
      steps: [],
      truncatedFromTail: false,
      error: 'Missing swarmId or memberName.'
    }
  }

  let swarmRecord = rt.lastDiscoveredSwarms.find((item) => item.summary.swarmId === swarmId)
  if (!swarmRecord) {
    await refreshState(rt, { postIfChanged: false })
    swarmRecord = rt.lastDiscoveredSwarms.find((item) => item.summary.swarmId === swarmId)
  }

  if (!swarmRecord) {
    return {
      swarmId,
      memberName,
      conversationId: null,
      transcriptPath: null,
      steps: [],
      truncatedFromTail: false,
      error: `Swarm not found: ${swarmId}`
    }
  }

  const member = swarmRecord.detail.members.find((m) => m.name === memberName)
  if (!member) {
    return {
      swarmId,
      memberName,
      conversationId: null,
      transcriptPath: null,
      steps: [],
      truncatedFromTail: false,
      error: `Member not found: ${memberName}`
    }
  }

  return getMemberTranscript({
    swarmId,
    memberName,
    brainRoot: swarmRecord.detail.brainRoot,
    conversationId: member.conversationId || null,
    limit: input.limit
  })
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // Ensure clean state if re-activated without prior deactivate.
  if (activeRuntime) {
    deactivate()
  }

  const rt: WorkerRuntime = {
    orca,
    disposed: false,
    disposables: [],
    watchers: new Map(),
    pollTimer: null,
    debounceTimer: null,
    settings: parsePluginSettings(undefined),
    cachedWorkspaceContext: undefined,
    recentAgentEvents: [],
    selectionMode: 'auto',
    selectedSwarmId: null,
    lastDiscoveredSwarms: [],
    lastSnapshot: createEmptySnapshot(getNowMs()),
    lastSnapshotFingerprint: '',
    lastStatusBarSignature: '',
    autoOpenedSwarmIds: new Set(),
    cachedPluginKey: null,
    refreshInFlight: null,
    refreshPending: false
  }
  activeRuntime = rt

  await reloadSettings(rt)
  if (rt.disposed) {
    return
  }
  await loadAutoOpenedSwarmIds(rt)
  if (rt.disposed) {
    return
  }

  // Panel request handlers
  rt.disposables.push(
    orca.panels.handle('swarm.getState', async (input) => {
      if (input && typeof input === 'object' && 'selectedSwarmId' in input) {
        if (typeof input.selectedSwarmId === 'string' && input.selectedSwarmId.trim().length > 0) {
          rt.selectionMode = 'manual'
          rt.selectedSwarmId = input.selectedSwarmId.trim()
        } else if (input.selectedSwarmId === null) {
          rt.selectionMode = 'auto'
          rt.selectedSwarmId = null
        }
      }
      return refreshState(rt, { postIfChanged: false })
    })
  )

  rt.disposables.push(
    orca.panels.handle('swarm.select', async (input) => {
      if (typeof input?.swarmId === 'string' && input.swarmId.trim().length > 0) {
        rt.selectionMode = 'manual'
        rt.selectedSwarmId = input.swarmId.trim()
      } else {
        rt.selectionMode = 'auto'
        rt.selectedSwarmId = null
      }
      return refreshState(rt, { postIfChanged: true, forcePost: true })
    })
  )

  rt.disposables.push(
    orca.panels.handle('swarm.refresh', async () => {
      return refreshState(rt, { postIfChanged: true, forcePost: true })
    })
  )

  rt.disposables.push(
    orca.panels.handle('swarm.getMemberTranscript', async (input) => {
      return handleGetMemberTranscript(rt, input)
    })
  )

  // Commands
  rt.disposables.push(
    orca.commands.register('agySwarm.openPanel', async () => {
      return openSwarmPanelViaCli(rt)
    })
  )

  rt.disposables.push(
    orca.commands.register('agySwarm.refresh', async () => {
      const snapshot = await refreshState(rt, { postIfChanged: true, forcePost: true })
      return `Refreshed AgY Swarm (${snapshot.recentSwarms.length} swarms)`
    })
  )

  // Events
  rt.disposables.push(
    orca.events.on('workspace.changed', async (payload) => {
      const prevId = rt.cachedWorkspaceContext?.workspaceId ?? null
      rt.cachedWorkspaceContext = payload.context
      const nextId = payload.context?.workspaceId ?? null
      if (prevId !== nextId) {
        rt.selectionMode = 'auto'
        rt.selectedSwarmId = null
      }
      await refreshState(rt, { postIfChanged: true })
    })
  )

  rt.disposables.push(
    orca.events.on('agent.status.changed', async (payload) => {
      rt.recentAgentEvents.push({
        workspaceId: payload.workspaceId,
        workspaceListId: payload.workspaceListId,
        state: payload.state,
        sessionId: payload.sessionId,
        receivedAt: payload.receivedAt || getNowMs()
      })
      await refreshState(rt, { postIfChanged: true })
    })
  )

  // Settings change subscription
  rt.disposables.push(
    orca.settings.onDidChange(() => {
      void (async () => {
        const prevPollMs = rt.settings.pollIntervalMs
        await reloadSettings(rt)
        if (rt.disposed) return
        if (rt.settings.pollIntervalMs !== prevPollMs) {
          restartPollTimer(rt)
        }
        await refreshState(rt, { postIfChanged: true })
      })()
    })
  )

  await refreshState(rt, { postIfChanged: false })
  restartPollTimer(rt)
}

export function deactivate(): void {
  const rt = activeRuntime
  if (!rt) {
    return
  }
  rt.disposed = true
  activeRuntime = null

  if (rt.pollTimer !== null) {
    clearInterval(rt.pollTimer)
    rt.pollTimer = null
  }
  if (rt.debounceTimer !== null) {
    clearTimeout(rt.debounceTimer)
    rt.debounceTimer = null
  }

  for (const watcher of rt.watchers.values()) {
    try {
      watcher.close()
    } catch {
      // Ignore watcher teardown errors.
    }
  }
  rt.watchers.clear()

  for (const disposable of rt.disposables) {
    try {
      disposable.dispose()
    } catch {
      // Ignore disposal errors.
    }
  }
  rt.disposables.length = 0
}
