import { realpathSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  SwarmDetail,
  SwarmSourceKind,
  SwarmSummaryItem
} from './protocol'
import {
  isRecord,
  parseBoardJsonl,
  parseMembersJson,
  parseNarratorViewJson,
  parsePlanJson,
  parseSwarmJson,
  safeDecodePath
} from './parser'

export const MAX_RECENT_SWARMS = 20
export const DEFAULT_ACTIVE_STALE_MS = 30 * 60 * 1000
const DISCOVERY_CONCURRENCY = 12

export interface BrainRootConfig {
  source: SwarmSourceKind
  path: string
}

export interface ResolveBrainRootsOptions {
  extraBrainPaths?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  platform?: NodeJS.Platform
}

export interface FocusedWorkspaceInfo {
  workspaceId: string | null
  displayName: string | null
  branch: string | null
  path: string | null
  canonicalPath: string | null
}

export interface SessionCorrelation {
  focusedSessionIds: Set<string>
  liveRunningSessionIds: Set<string>
  warnings: string[]
}

export interface DiscoveredSwarmRecord {
  swarmDir: string
  swarmMetaDir: string
  viewDir: string
  detail: SwarmDetail
  summary: SwarmSummaryItem
}

export interface DiscoveryResult {
  swarms: DiscoveredSwarmRecord[]
  recentSwarms: SwarmSummaryItem[]
  warnings: string[]
}

export interface RecentAgentStatusEvent {
  workspaceId: string | null
  workspaceListId?: string
  state: 'working' | 'blocked' | 'waiting' | 'done'
  sessionId?: string
  receivedAt: number
}

const SOURCE_PRIORITY: Record<SwarmSourceKind, number> = {
  acp: 0,
  cli: 1,
  app: 2,
  extra: 3
}

function expandHomePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') {
    return homeDir
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

export function canonicalizeFsPath(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  const decoded = safeDecodePath(rawPath)
  if (!decoded) {
    return ''
  }
  let resolved: string
  try {
    resolved = realpathSync(decoded)
  } catch {
    resolved = path.resolve(decoded)
  }
  const normalized = path.normalize(resolved)
  const root = path.parse(normalized).root
  let trimmed = normalized
  while (trimmed.length > root.length && (trimmed.endsWith('/') || trimmed.endsWith('\\'))) {
    trimmed = trimmed.slice(0, -1)
  }
  if (platform === 'darwin' || platform === 'win32') {
    return trimmed.toLowerCase()
  }
  return trimmed
}

export function resolveOrcaUserDataPath(options?: {
  env?: NodeJS.ProcessEnv
  homeDir?: string
  platform?: NodeJS.Platform
}): string {
  const env = options?.env ?? process.env
  const homeDir = options?.homeDir ?? os.homedir()
  const platform = options?.platform ?? process.platform

  const envPath = env.ORCA_USER_DATA_PATH?.trim()
  if (envPath) {
    return path.resolve(expandHomePath(envPath, homeDir))
  }

  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'orca')
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming')
    return path.join(appData, 'orca')
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config')
  return path.join(xdgConfig, 'orca')
}

export function resolveBrainRoots(options?: ResolveBrainRootsOptions): BrainRootConfig[] {
  const env = options?.env ?? process.env
  const homeDir = options?.homeDir ?? os.homedir()
  const platform = options?.platform ?? process.platform

  const candidates: BrainRootConfig[] = []

  // 1. Orca ACP brain root
  const orcaUserData = resolveOrcaUserDataPath({ env, homeDir, platform })
  candidates.push({
    source: 'acp',
    path: path.join(orcaUserData, 'antigravity-agy-chat', 'antigravity-acp', 'brain')
  })

  // 2. AgY CLI brain root
  const agyCliBase = env.ANTIGRAVITY_APP_DATA_DIR?.trim()
    ? path.resolve(expandHomePath(env.ANTIGRAVITY_APP_DATA_DIR.trim(), homeDir))
    : path.join(homeDir, '.gemini', 'antigravity-cli')
  candidates.push({
    source: 'cli',
    path: path.join(agyCliBase, 'brain')
  })

  // 3. Antigravity App brain root
  candidates.push({
    source: 'app',
    path: path.join(homeDir, '.gemini', 'antigravity', 'brain')
  })

  // 4. Extra comma-separated brain paths from settings
  const extraRaw = options?.extraBrainPaths ?? ''
  if (extraRaw.trim().length > 0) {
    for (const part of extraRaw.split(',')) {
      const expanded = expandHomePath(part, homeDir)
      if (!expanded) continue
      const decoded = safeDecodePath(expanded)
      if (!decoded) continue
      candidates.push({
        source: 'extra',
        path: path.resolve(decoded)
      })
    }
  }

  // Deduplicate by canonical path while keeping highest priority source.
  const seen = new Set<string>()
  const unique: BrainRootConfig[] = []
  for (const item of candidates) {
    const key = canonicalizeFsPath(item.path, platform)
    if (!key || seen.has(key)) {
      continue
    }
    seen.add(key)
    unique.push(item)
  }
  return unique
}

export function doesPathMatchWorkspace(
  memberWorkspacePath: string | null,
  focusedCanonicalPath: string | null,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!memberWorkspacePath || !focusedCanonicalPath) {
    return false
  }
  const memberCanon = canonicalizeFsPath(memberWorkspacePath, platform)
  if (!memberCanon) {
    return false
  }
  if (memberCanon === focusedCanonicalPath) {
    return true
  }
  const root = path.parse(focusedCanonicalPath).root.toLowerCase()
  if (focusedCanonicalPath === root) {
    return false
  }
  const sep = platform === 'win32' ? '\\' : '/'
  const prefix = focusedCanonicalPath.endsWith(sep)
    ? focusedCanonicalPath
    : `${focusedCanonicalPath}${sep}`
  return memberCanon.startsWith(prefix)
}

export async function resolveFocusedWorkspace(
  orca: OrcaWorkerApi,
  overrideContext?: {
    workspaceId?: string
    branch: string
    displayName: string
    terminals: { id: string; title?: string }[]
  } | null
): Promise<{ workspace: FocusedWorkspaceInfo; warnings: string[] }> {
  const warnings: string[] = []

  let context = overrideContext
  if (context === undefined) {
    if (orca.host.has('workspace.readContext')) {
      try {
        context = await orca.host.call('workspace.readContext')
      } catch (err: unknown) {
        warnings.push(
          `workspace.readContext failed: ${err instanceof Error ? err.message : String(err)}`
        )
        context = null
      }
    } else {
      context = null
    }
  }

  const workspaceId =
    context && typeof context.workspaceId === 'string' && context.workspaceId.trim().length > 0
      ? context.workspaceId.trim()
      : null
  const displayName = context?.displayName ?? null
  const branch = context?.branch ?? null

  let workspacePath: string | null = null
  if (workspaceId && orca.host.has('workspace.list')) {
    try {
      const listRes = await orca.host.call('workspace.list')
      const matched = listRes.workspaces.find((ws) => ws.id === workspaceId)
      if (matched && typeof matched.path === 'string' && matched.path.trim().length > 0) {
        workspacePath = safeDecodePath(matched.path)
      }
    } catch (err: unknown) {
      warnings.push(`workspace.list failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const canonicalPath = workspacePath ? canonicalizeFsPath(workspacePath) : null
  return {
    workspace: {
      workspaceId,
      displayName,
      branch,
      path: workspacePath,
      canonicalPath
    },
    warnings
  }
}

export async function collectSessionCorrelation(
  orca: OrcaWorkerApi,
  workspaceId: string | null,
  recentEvents: readonly RecentAgentStatusEvent[]
): Promise<SessionCorrelation> {
  const focusedSessionIds = new Set<string>()
  const liveRunningSessionIds = new Set<string>()
  const warnings: string[] = []

  // 1. agents.list — pass { workspaceId } ONLY if host API minor >= 10.
  if (orca.host.has('agents.list')) {
    try {
      const canPassWorkspaceId =
        orca.api.major > 1 || (orca.api.major === 1 && orca.api.minor >= 10)
      const agentsRes =
        canPassWorkspaceId && workspaceId
          ? await orca.host.call('agents.list', { workspaceId })
          : await orca.host.call('agents.list')

      for (const agent of agentsRes.agents) {
        const agentKind = typeof agent.agent === 'string' ? agent.agent.toLowerCase() : ''
        if (agentKind !== 'antigravity') {
          continue
        }
        const sessionId =
          typeof agent.sessionId === 'string' && agent.sessionId.trim().length > 0
            ? agent.sessionId.trim()
            : null
        if (!sessionId) {
          continue
        }
        const agentWorkspaceId =
          isRecord(agent) && typeof agent.workspaceId === 'string' ? agent.workspaceId.trim() : null
        const matchesFocusedAgent =
          (canPassWorkspaceId && workspaceId !== null) ||
          workspaceId === null ||
          (agentWorkspaceId !== null && agentWorkspaceId === workspaceId)
        if (matchesFocusedAgent) {
          focusedSessionIds.add(sessionId)
        }
        if (agent.state === 'working' || agent.state === 'waiting' || agent.state === 'blocked') {
          liveRunningSessionIds.add(sessionId)
        }
      }
    } catch (err: unknown) {
      warnings.push(`agents.list failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 2. agent.listSessions — query latest 50 sessions for focused workspace (if available).
  if (orca.host.has('agent.listSessions')) {
    try {
      const sessionsRes = workspaceId
        ? await orca.host.call('agent.listSessions', { workspaceId, limit: 50 })
        : await orca.host.call('agent.listSessions', { limit: 50 })

      for (const session of sessionsRes.sessions) {
        if (session.agent.toLowerCase() !== 'antigravity') {
          continue
        }
        const sessionId = session.sessionId.trim()
        if (!sessionId) {
          continue
        }
        const matchesFocused =
          workspaceId === null ? true : session.workspaceId === workspaceId
        if (matchesFocused) {
          focusedSessionIds.add(sessionId)
        }
        if (session.running) {
          liveRunningSessionIds.add(sessionId)
        }
      }
    } catch (err: unknown) {
      warnings.push(
        `agent.listSessions failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  // 3. Fold in recent agent.status.changed events (latest state per sessionId wins).
  const latestBySession = new Map<string, RecentAgentStatusEvent>()
  for (const evt of recentEvents) {
    const sid = evt.sessionId?.trim()
    if (!sid) continue
    const prev = latestBySession.get(sid)
    if (!prev || evt.receivedAt >= prev.receivedAt) {
      latestBySession.set(sid, evt)
    }
  }
  for (const [sid, evt] of latestBySession.entries()) {
    const matchesFocused =
      workspaceId !== null &&
      (evt.workspaceId === workspaceId || evt.workspaceListId === workspaceId)
    if (matchesFocused) {
      focusedSessionIds.add(sid)
    }
    if (evt.state === 'working' || evt.state === 'waiting' || evt.state === 'blocked') {
      liveRunningSessionIds.add(sid)
    } else if (evt.state === 'done') {
      liveRunningSessionIds.delete(sid)
    }
  }

  return { focusedSessionIds, liveRunningSessionIds, warnings }
}

async function readTextIfExists(filePath: string): Promise<{ text: string; mtimeMs: number } | null> {
  try {
    const [fileStat, text] = await Promise.all([stat(filePath), readFile(filePath, 'utf8')])
    return { text, mtimeMs: fileStat.mtimeMs }
  } catch {
    return null
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let nextIndex = 0

  async function loop(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current])
    }
  }

  const runners: Promise<void>[] = []
  const count = Math.min(concurrency, items.length)
  for (let i = 0; i < count; i += 1) {
    runners.push(loop())
  }
  await Promise.all(runners)
  return results
}

async function parseSwarmCandidate(
  root: BrainRootConfig,
  entryName: string,
  workspace: FocusedWorkspaceInfo,
  correlation: SessionCorrelation,
  nowMs: number,
  activeStaleMs: number,
  platform: NodeJS.Platform
): Promise<DiscoveredSwarmRecord | null> {
  const swarmDir = path.join(root.path, entryName)
  const swarmMetaDir = path.join(swarmDir, '.system_generated', 'swarm')
  const viewDir = path.join(swarmDir, '.system_generated', 'swarm_view')
  const swarmJsonPath = path.join(swarmMetaDir, 'swarm.json')

  const swarmJsonFile = await readTextIfExists(swarmJsonPath)
  if (!swarmJsonFile) {
    return null
  }

  const meta = parseSwarmJson(swarmJsonFile.text, entryName)
  if (!meta) {
    return null
  }

  const [membersFile, planFile, boardFile, viewFile] = await Promise.all([
    readTextIfExists(path.join(swarmMetaDir, 'members.json')),
    readTextIfExists(path.join(swarmMetaDir, 'plan.json')),
    readTextIfExists(path.join(swarmMetaDir, 'board.jsonl')),
    readTextIfExists(path.join(viewDir, 'view.json'))
  ])

  const parsedMembers = membersFile
    ? parseMembersJson(membersFile.text)
    : { title: null, members: [] }
  const plan = planFile ? parsePlanJson(planFile.text) : null
  const parsedBoard = boardFile
    ? parseBoardJsonl(boardFile.text)
    : { messages: [], totalMessageCount: 0, messagesTruncated: false, skippedLines: 0 }
  const narrator = viewFile ? parseNarratorViewJson(viewFile.text) : null

  const mtimes = [
    swarmJsonFile.mtimeMs,
    membersFile?.mtimeMs ?? 0,
    planFile?.mtimeMs ?? 0,
    boardFile?.mtimeMs ?? 0,
    viewFile?.mtimeMs ?? 0
  ]
  const maxMtimeMs = Math.max(...mtimes)
  const createdAtMs = meta.createdAt ? Date.parse(meta.createdAt) : Number.NaN
  const updatedAtMs =
    maxMtimeMs > 0
      ? Math.round(maxMtimeMs)
      : Number.isFinite(createdAtMs)
        ? Math.round(createdAtMs)
        : 0

  const workers = parsedMembers.members.filter((m) => m.role !== 'coordinator')
  const totalWorkerCount = workers.length
  const activeWorkerCount = workers.filter(
    (m) => !m.killed && (m.phase === 'working' || m.phase === 'waiting' || m.phase === 'running')
  ).length

  const candidateIds = new Set<string>([meta.swarmId, entryName])
  for (const member of parsedMembers.members) {
    if (member.conversationId) {
      candidateIds.add(member.conversationId)
    }
  }

  let matchedBySession = false
  let hasLiveSession = false
  for (const id of candidateIds) {
    if (correlation.focusedSessionIds.has(id)) {
      matchedBySession = true
    }
    if (correlation.liveRunningSessionIds.has(id)) {
      hasLiveSession = true
    }
  }

  let matchedByPath = false
  if (!matchedBySession && workspace.canonicalPath) {
    for (const member of parsedMembers.members) {
      if (doesPathMatchWorkspace(member.workspacePath, workspace.canonicalPath, platform)) {
        matchedByPath = true
        break
      }
    }
  }

  const matchesWorkspace = matchedBySession || matchedByPath

  const allKilled =
    parsedMembers.members.length > 0 && parsedMembers.members.every((m) => m.killed || m.phase === 'killed')
  const isFreshOnDisk = updatedAtMs > 0 && nowMs - updatedAtMs <= activeStaleMs
  const isActive =
    !allKilled && (hasLiveSession || (activeWorkerCount > 0 && isFreshOnDisk))

  const title =
    parsedMembers.title ??
    (plan && plan.goalTitle.trim().length > 0 ? plan.goalTitle.trim() : null) ??
    `Swarm ${meta.swarmId.slice(0, 8)}`

  const summary: SwarmSummaryItem = {
    swarmId: meta.swarmId,
    title,
    source: root.source,
    brainRoot: root.path,
    createdAt: meta.createdAt,
    updatedAtMs,
    isActive,
    matchesWorkspace,
    activeWorkerCount,
    totalWorkerCount,
    messageCount: parsedBoard.totalMessageCount
  }

  const detail: SwarmDetail = {
    swarmId: meta.swarmId,
    title,
    source: root.source,
    brainRoot: root.path,
    createdAt: meta.createdAt,
    updatedAtMs,
    isActive,
    matchesWorkspace,
    plan,
    members: parsedMembers.members,
    messages: parsedBoard.messages,
    totalMessageCount: parsedBoard.totalMessageCount,
    messagesTruncated: parsedBoard.messagesTruncated,
    narrator
  }

  return {
    swarmDir,
    swarmMetaDir,
    viewDir,
    detail,
    summary
  }
}

export async function discoverSwarms(params: {
  roots: readonly BrainRootConfig[]
  workspace: FocusedWorkspaceInfo
  correlation: SessionCorrelation
  nowMs?: number
  activeStaleMs?: number
  platform?: NodeJS.Platform
}): Promise<DiscoveryResult> {
  const nowMs = params.nowMs ?? Date.now()
  const activeStaleMs = params.activeStaleMs ?? DEFAULT_ACTIVE_STALE_MS
  const platform = params.platform ?? process.platform
  const warnings: string[] = [...params.correlation.warnings]

  const scanTasks: { root: BrainRootConfig; entryName: string }[] = []

  for (const root of params.roots) {
    try {
      const entries = await readdir(root.path, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.name.startsWith('.')) {
          continue
        }
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          scanTasks.push({ root, entryName: entry.name })
        }
      }
    } catch (err: unknown) {
      const errCode = isRecord(err) && typeof err.code === 'string' ? err.code : null
      if (errCode !== 'ENOENT' || root.source === 'extra') {
        warnings.push(
          `Cannot scan ${root.source} brain root (${root.path}): ${errCode ?? (err instanceof Error ? err.message : String(err))}`
        )
      }
    }
  }

  const rawDiscovered = await runWithConcurrency(scanTasks, DISCOVERY_CONCURRENCY, (task) =>
    parseSwarmCandidate(
      task.root,
      task.entryName,
      params.workspace,
      params.correlation,
      nowMs,
      activeStaleMs,
      platform
    )
  )

  const bySwarmId = new Map<string, DiscoveredSwarmRecord>()
  for (const record of rawDiscovered) {
    if (!record) continue
    const existing = bySwarmId.get(record.detail.swarmId)
    if (!existing) {
      bySwarmId.set(record.detail.swarmId, record)
      continue
    }
    const preferNew =
      record.detail.updatedAtMs > existing.detail.updatedAtMs ||
      (record.detail.updatedAtMs === existing.detail.updatedAtMs &&
        SOURCE_PRIORITY[record.detail.source] < SOURCE_PRIORITY[existing.detail.source])
    if (preferNew) {
      bySwarmId.set(record.detail.swarmId, record)
    }
  }

  const swarms = Array.from(bySwarmId.values())
  swarms.sort((a, b) => {
    const aScore = (a.summary.isActive && a.summary.matchesWorkspace ? 4 : 0) +
      (a.summary.isActive ? 2 : 0) +
      (a.summary.matchesWorkspace ? 1 : 0)
    const bScore = (b.summary.isActive && b.summary.matchesWorkspace ? 4 : 0) +
      (b.summary.isActive ? 2 : 0) +
      (b.summary.matchesWorkspace ? 1 : 0)
    if (aScore !== bScore) {
      return bScore - aScore
    }
    if (a.summary.updatedAtMs !== b.summary.updatedAtMs) {
      return b.summary.updatedAtMs - a.summary.updatedAtMs
    }
    return a.summary.swarmId.localeCompare(b.summary.swarmId)
  })

  const recentSwarms = swarms.slice(0, MAX_RECENT_SWARMS).map((item) => item.summary)

  return {
    swarms,
    recentSwarms,
    warnings
  }
}
