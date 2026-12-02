import type {
  BoardMessage,
  MemberPhase,
  SwarmMember,
  SwarmPlan,
  SwarmSourceKind
} from './protocol'

export type BoardTextToken =
  | { kind: 'text'; value: string }
  | { kind: 'mention'; value: string; target: string }
  | { kind: 'seq'; value: string; seq: number }
  | { kind: 'code'; value: string }

export type ThreadPhaseStatus = 'active' | 'waiting' | 'done' | 'pending'

export interface ThreadProgressItem {
  id: string
  title: string
  goal: string
  taskKeys: string[]
  members: SwarmMember[]
  totalCount: number
  workingCount: number
  waitingCount: number
  doneCount: number
  percent: number
  status: ThreadPhaseStatus
}

export interface PhaseProgressSummary {
  threads: ThreadProgressItem[]
  totalThreads: number
  activeThreads: number
  completedThreads: number
  totalMembers: number
  workingMembers: number
  waitingMembers: number
  doneMembers: number
}

export interface BoardFilterOptions {
  agent?: string
  query?: string
}

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}

const MODEL_TIER_LABELS: Readonly<Record<string, string>> = {
  high: 'High',
  xhigh: 'XHigh',
  medium: 'Medium',
  med: 'Medium',
  low: 'Low',
  max: 'Max',
  fast: 'Fast',
  minimal: 'Minimal',
  thinking: 'Thinking'
}

const MODEL_TOKEN_OVERRIDES: Readonly<Record<string, string>> = {
  gpt: 'GPT',
  glm: 'GLM',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  ai: 'AI',
  pro: 'Pro',
  mini: 'Mini',
  nano: 'Nano',
  flash: 'Flash',
  lite: 'Lite',
  ultra: 'Ultra',
  codex: 'Codex',
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
  claude: 'Claude',
  gemini: 'Gemini',
  neon: 'Neon',
  hydrogen: 'Hydrogen',
  oxygen: 'Oxygen'
}

const SOURCE_LABELS: Readonly<Record<SwarmSourceKind, string>> = {
  acp: 'ACP',
  cli: 'CLI',
  app: 'APP',
  extra: 'EXTRA'
}

/** Escapes untrusted text so it is safe to interpolate into HTML text or attribute values. */
export function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch)
}

/**
 * Splits board message text into typed tokens for inline code, `@mention`, `#seq`, and plain text.
 * Inline code spans are parsed first so `@` and `#` inside backticks stay literal code.
 */
export function tokenizeBoardText(text: string): BoardTextToken[] {
  if (!text) {
    return []
  }

  const tokens: BoardTextToken[] = []
  const codePattern = /`([^`\n]+)`/g
  let lastIndex = 0
  let match = codePattern.exec(text)

  while (match !== null) {
    if (match.index > lastIndex) {
      pushPlainAndRefTokens(text.slice(lastIndex, match.index), tokens)
    }
    tokens.push({ kind: 'code', value: match[1] })
    lastIndex = match.index + match[0].length
    match = codePattern.exec(text)
  }

  if (lastIndex < text.length) {
    pushPlainAndRefTokens(text.slice(lastIndex), tokens)
  }

  return tokens
}

function pushPlainAndRefTokens(segment: string, out: BoardTextToken[]): void {
  const refPattern = /(@[A-Za-z0-9][A-Za-z0-9_-]{0,63}|#\d{1,6})/g
  let lastIndex = 0
  let match = refPattern.exec(segment)

  while (match !== null) {
    const start = match.index
    const raw = match[0]
    const prevChar = start > 0 ? segment[start - 1] : ''
    const nextChar = start + raw.length < segment.length ? segment[start + raw.length] : ''

    const validBoundary = isRefBoundaryBefore(raw[0], prevChar) && isRefBoundaryAfter(raw[0], nextChar)
    if (!validBoundary) {
      match = refPattern.exec(segment)
      continue
    }

    if (start > lastIndex) {
      out.push({ kind: 'text', value: segment.slice(lastIndex, start) })
    }

    if (raw.startsWith('@')) {
      out.push({ kind: 'mention', value: raw, target: raw.slice(1) })
    } else {
      const seqNum = Number.parseInt(raw.slice(1), 10)
      if (Number.isSafeInteger(seqNum) && seqNum > 0) {
        out.push({ kind: 'seq', value: raw, seq: seqNum })
      } else {
        out.push({ kind: 'text', value: raw })
      }
    }

    lastIndex = start + raw.length
    match = refPattern.exec(segment)
  }

  if (lastIndex < segment.length) {
    out.push({ kind: 'text', value: segment.slice(lastIndex) })
  }
}

function isRefBoundaryBefore(prefix: string, prevChar: string): boolean {
  if (!prevChar) return true
  if (prefix === '@') {
    // Avoid matching email addresses like foo@bar.com
    return !/[A-Za-z0-9._%+-]/.test(prevChar)
  }
  // Avoid matching mid-word #123
  return !/[A-Za-z0-9_]/.test(prevChar)
}

function isRefBoundaryAfter(prefix: string, nextChar: string): boolean {
  if (!nextChar) return true
  if (prefix === '#') {
    // Avoid matching hex colors like #123abc or #123_foo
    return !/[A-Za-z0-9_]/.test(nextChar)
  }
  return !/[A-Za-z0-9_-]/.test(nextChar)
}

/** Renders board text into HTML with every token strictly escaped via `escapeHtml`. */
export function renderBoardTextHtml(text: string): string {
  const tokens = tokenizeBoardText(text)
  return tokens
    .map((token) => {
      switch (token.kind) {
        case 'mention':
          return `<span class="tok-mention">${escapeHtml(token.value)}</span>`
        case 'seq':
          return `<span class="tok-seq" data-seq="${token.seq}">${escapeHtml(token.value)}</span>`
        case 'code':
          return `<code class="tok-code">${escapeHtml(token.value)}</code>`
        case 'text':
          return escapeHtml(token.value)
      }
    })
    .join('')
}

/**
 * Formats a model identifier slug into a compact human-readable label.
 * Examples:
 * - `gemini-4-neon-high` -> `Gemini 4 Neon · High`
 * - `claude-sonnet-5-5-high` -> `Claude Sonnet 5.5 · High`
 */
export function formatModelLabel(modelId: string): string {
  const trimmed = modelId.trim()
  if (!trimmed) {
    return ''
  }

  // Preserve already human-formatted names such as "Gemini 4 Hydrogen (High)".
  if (/\s/.test(trimmed)) {
    return trimmed.replace(/\s+/g, ' ')
  }

  const withoutPrefix = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed
  const rawParts = withoutPrefix.split(/[-_]+/).filter((part) => part.length > 0)
  if (rawParts.length === 0) {
    return trimmed
  }

  let tierLabel: string | null = null
  const lastLower = rawParts[rawParts.length - 1].toLowerCase()
  if (rawParts.length > 1 && Object.hasOwn(MODEL_TIER_LABELS, lastLower)) {
    tierLabel = MODEL_TIER_LABELS[lastLower]
    rawParts.pop()
  }

  const merged: string[] = []
  let i = 0
  while (i < rawParts.length) {
    const current = rawParts[i]
    if (isShortVersionDigits(current) && i + 1 < rawParts.length && isShortVersionDigits(rawParts[i + 1])) {
      let version = `${current}.${rawParts[i + 1]}`
      i += 2
      while (i < rawParts.length && isShortVersionDigits(rawParts[i])) {
        version += `.${rawParts[i]}`
        i += 1
      }
      merged.push(version)
      continue
    }
    merged.push(formatModelToken(current))
    i += 1
  }

  const base = merged.join(' ')
  return tierLabel ? `${base} · ${tierLabel}` : base
}

function isShortVersionDigits(part: string): boolean {
  return /^\d{1,2}$/.test(part)
}

function formatModelToken(token: string): string {
  const lower = token.toLowerCase()
  if (Object.hasOwn(MODEL_TOKEN_OVERRIDES, lower)) {
    return MODEL_TOKEN_OVERRIDES[lower]
  }
  if (/^\d+(?:\.\d+)*$/.test(token)) {
    return token
  }
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

/** Formats an epoch millisecond timestamp or ISO/SQLite datetime string into a relative label. */
export function formatRelativeTime(msOrIso: number | string, nowMs: number = Date.now()): string {
  const targetMs = parseTimestampMs(msOrIso)
  if (targetMs === null) {
    return '—'
  }

  const diff = nowMs - targetMs
  if (diff < 0) {
    const aheadSec = Math.floor(Math.abs(diff) / 1000)
    if (aheadSec < 60) return 'just now'
    const aheadMin = Math.floor(aheadSec / 60)
    if (aheadMin < 60) return `in ${aheadMin}m`
    const aheadHours = Math.floor(aheadMin / 60)
    if (aheadHours < 24) return `in ${aheadHours}h`
    return `in ${Math.floor(aheadHours / 24)}d`
  }

  if (diff < 5_000) return 'just now'
  const sec = Math.floor(diff / 1000)
  if (sec < 60) return `${sec}s ago`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`

  return new Date(targetMs).toISOString().slice(0, 10)
}

function parseTimestampMs(msOrIso: number | string): number | null {
  if (typeof msOrIso === 'number') {
    return Number.isFinite(msOrIso) && msOrIso > 0 ? msOrIso : null
  }
  const trimmed = msOrIso.trim()
  if (!trimmed) {
    return null
  }
  if (/^\d{10,16}$/.test(trimmed)) {
    const numeric = Number(trimmed)
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/** Computes overall member state counts and per-thread progress from `plan` and `members`. */
export function computePhaseProgress(
  plan: SwarmPlan | null,
  members: readonly SwarmMember[]
): PhaseProgressSummary {
  const memberCounts = countMemberPhases(members)

  if (!plan || plan.threads.length === 0) {
    return {
      threads: [],
      totalThreads: 0,
      activeThreads: 0,
      completedThreads: 0,
      totalMembers: members.length,
      workingMembers: memberCounts.working,
      waitingMembers: memberCounts.waiting,
      doneMembers: memberCounts.done
    }
  }

  const threads: ThreadProgressItem[] = plan.threads.map((thread) => {
    const matched = matchMembersForThread(thread.tasks, plan.tasks, members)
    const counts = countMemberPhases(matched)
    const totalCount = Math.max(thread.tasks.length, matched.length)
    const percent = totalCount > 0 ? Math.round((counts.done / totalCount) * 100) : 0

    let status: ThreadPhaseStatus = 'pending'
    if (counts.working > 0) {
      status = 'active'
    } else if (totalCount > 0 && counts.done >= totalCount) {
      status = 'done'
    } else if (counts.waiting > 0 || counts.done > 0) {
      status = 'waiting'
    }

    return {
      id: thread.id,
      title: thread.title,
      goal: thread.goal,
      taskKeys: [...thread.tasks],
      members: matched,
      totalCount,
      workingCount: counts.working,
      waitingCount: counts.waiting,
      doneCount: counts.done,
      percent,
      status
    }
  })

  return {
    threads,
    totalThreads: threads.length,
    activeThreads: threads.filter((t) => t.status === 'active').length,
    completedThreads: threads.filter((t) => t.status === 'done').length,
    totalMembers: members.length,
    workingMembers: memberCounts.working,
    waitingMembers: memberCounts.waiting,
    doneMembers: memberCounts.done
  }
}

function matchMembersForThread(
  taskKeys: readonly string[],
  planTasks: Readonly<Record<string, string>>,
  members: readonly SwarmMember[]
): SwarmMember[] {
  const seen = new Set<string>()
  const matched: SwarmMember[] = []

  for (const member of members) {
    if (seen.has(member.name)) continue
    const belongs = taskKeys.some((taskKey) => {
      if (member.name === taskKey || member.name.startsWith(`${taskKey}-`)) {
        return true
      }
      const taskDesc = planTasks[taskKey]
      return typeof taskDesc === 'string' && taskDesc.includes(member.name)
    })
    if (belongs) {
      seen.add(member.name)
      matched.push(member)
    }
  }

  return matched
}

export function isMemberWorking(member: SwarmMember): boolean {
  return !member.killed && (member.phase === 'working' || member.phase === 'running')
}

export function isMemberDone(member: SwarmMember): boolean {
  return member.killed || member.phase === 'killed' || member.phase === 'stopped'
}

export function classifyMemberPhase(member: SwarmMember): 'working' | 'waiting' | 'done' | 'unknown' {
  if (isMemberDone(member)) return 'done'
  if (isMemberWorking(member)) return 'working'
  if (member.phase === 'waiting') return 'waiting'
  return 'unknown'
}

function countMemberPhases(members: readonly SwarmMember[]): {
  working: number
  waiting: number
  done: number
} {
  let working = 0
  let waiting = 0
  let done = 0
  for (const member of members) {
    const category = classifyMemberPhase(member)
    if (category === 'working') working += 1
    else if (category === 'waiting') waiting += 1
    else if (category === 'done') done += 1
  }
  return { working, waiting, done }
}

/** Filters board messages by sender agent and/or case-insensitive search query. */
export function filterBoardMessages(
  messages: readonly BoardMessage[],
  opts: BoardFilterOptions
): BoardMessage[] {
  const agentFilter = opts.agent?.trim()
  const useAgent = Boolean(agentFilter && agentFilter !== 'all')
  const query = opts.query?.trim().toLowerCase() ?? ''

  if (!useAgent && !query) {
    return [...messages]
  }

  return messages.filter((msg) => {
    if (useAgent && msg.agent !== agentFilter) {
      return false
    }
    if (!query) {
      return true
    }
    const seqLabel = `#${msg.seq}`
    return (
      msg.text.toLowerCase().includes(query) ||
      msg.agent.toLowerCase().includes(query) ||
      msg.kind.toLowerCase().includes(query) ||
      seqLabel.includes(query)
    )
  })
}

/** Safely URI-decodes a workspace path and extracts its final directory segment. */
export function decodeWorkspaceBasename(workspacePath: string | null): string {
  if (!workspacePath) {
    return '—'
  }
  const decoded = safeDecodeUriComponent(workspacePath)
  const parts = decoded.split(/[\\/]+/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : decoded || '—'
}

/** Safely decodes percent-encoded segments without throwing on malformed sequences. */
export function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** Returns uppercase display badge text for a discovery source kind. */
export function formatSourceBadge(source: SwarmSourceKind): string {
  return Object.hasOwn(SOURCE_LABELS, source) ? SOURCE_LABELS[source] : String(source).toUpperCase()
}

/** Formats a list of board messages into plain text for clipboard export. */
export function formatBoardPlainText(messages: readonly BoardMessage[]): string {
  return messages
    .map((msg) => `[#${msg.seq}] ${msg.agent} (${msg.kind} · ${msg.time}): ${msg.text}`)
    .join('\n')
}

/** Formats optional input/output token counts for compact transcript step badges. */
export function formatTokenCount(inputTokens: number | null, outputTokens: number | null): string {
  const parts: string[] = []
  if (typeof inputTokens === 'number' && Number.isFinite(inputTokens)) {
    parts.push(`${formatCompactInt(inputTokens)} in`)
  }
  if (typeof outputTokens === 'number' && Number.isFinite(outputTokens)) {
    parts.push(`${formatCompactInt(outputTokens)} out`)
  }
  return parts.join(' / ')
}

function formatCompactInt(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

/** Returns a stable sort order for member phase display. */
export function memberSortWeight(phase: MemberPhase, killed: boolean, role: string): number {
  if (role === 'coordinator') return 0
  if (!killed && (phase === 'working' || phase === 'running')) return 1
  if (!killed && phase === 'waiting') return 2
  if (killed || phase === 'killed' || phase === 'stopped') return 4
  return 3
}
