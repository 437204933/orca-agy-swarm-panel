import { open } from 'node:fs/promises'
import path from 'node:path'
import type { MemberTranscriptResponse, TranscriptStep } from './protocol'
import { isRecord, readNumber, readString, safeJsonParse } from './parser'

export const TRANSCRIPT_TAIL_MAX_BYTES = 65536
export const DEFAULT_TRANSCRIPT_STEP_LIMIT = 20
export const MAX_TRANSCRIPT_STEP_LIMIT = 100
const MAX_SUMMARY_CHARS = 320
const MAX_THINKING_PREVIEW_CHARS = 240

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_TRANSCRIPT_STEP_LIMIT
  }
  return Math.max(1, Math.min(MAX_TRANSCRIPT_STEP_LIMIT, Math.floor(limit)))
}

function truncateText(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) {
    return collapsed
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`
}

function stripTimestampHeaders(content: string): string {
  const lines = content.split(/\r?\n/)
  const kept: string[] = []
  for (const line of lines) {
    if (/^(?:Created At|Completed At):/.test(line.trim())) {
      continue
    }
    kept.push(line)
  }
  return kept.join('\n').trim()
}

function extractToolCallNames(record: Record<string, unknown>): string[] {
  const rawCalls = record.tool_calls ?? record.toolCalls
  if (!Array.isArray(rawCalls)) {
    return []
  }
  const names: string[] = []
  for (const call of rawCalls) {
    if (!isRecord(call)) continue
    const name = readString(call, 'name', 'tool')
    if (name && name.trim().length > 0) {
      names.push(name.trim())
    }
  }
  return names
}

function buildStepSummary(record: Record<string, unknown>, type: string, status: string): string {
  const toolNames = extractToolCallNames(record)
  const rawContent =
    readString(record, 'response', 'content', 'text', 'message') ??
    readString(record, 'output', 'error')
  const cleanedContent = rawContent ? stripTimestampHeaders(rawContent) : ''

  if (toolNames.length > 0) {
    const toolPart = `Tools: ${toolNames.join(', ')}`
    if (cleanedContent.length > 0) {
      return truncateText(`${toolPart} — ${cleanedContent}`, MAX_SUMMARY_CHARS)
    }
    return truncateText(toolPart, MAX_SUMMARY_CHARS)
  }

  if (cleanedContent.length > 0) {
    return truncateText(cleanedContent, MAX_SUMMARY_CHARS)
  }

  const thinking = readString(record, 'thinking')
  if (thinking && thinking.trim().length > 0) {
    return truncateText(thinking, MAX_SUMMARY_CHARS)
  }

  return `${type} (${status})`
}

export function parseTranscriptLine(line: string): TranscriptStep | null {
  const trimmed = line.trim()
  if (trimmed.length === 0) {
    return null
  }
  const parsed = safeJsonParse(trimmed)
  if (!isRecord(parsed)) {
    return null
  }

  const stepIndex = readNumber(parsed, 'step_index', 'stepIndex', 'index')
  if (stepIndex === null) {
    return null
  }

  const source = readString(parsed, 'source') ?? 'UNKNOWN'
  const type = readString(parsed, 'type') ?? 'GENERIC'
  const status = readString(parsed, 'status') ?? 'UNKNOWN'
  const createdAt = readString(parsed, 'created_at', 'createdAt', 'timestamp') ?? ''
  const model = readString(parsed, 'model')
  const thinking = readString(parsed, 'thinking')
  const thinkingPreview =
    thinking && thinking.trim().length > 0
      ? truncateText(thinking, MAX_THINKING_PREVIEW_CHARS)
      : null
  const inputTokens = readNumber(parsed, 'input_tokens', 'inputTokens')
  const outputTokens = readNumber(parsed, 'output_tokens', 'outputTokens')
  const summary = buildStepSummary(parsed, type, status)

  return {
    stepIndex,
    source,
    type,
    status,
    createdAt,
    model,
    summary,
    thinkingPreview,
    inputTokens,
    outputTokens
  }
}

export function resolveMemberTranscriptPath(
  brainRoot: string,
  conversationId: string
): string | null {
  const trimmedId = conversationId.trim()
  if (
    trimmedId.length === 0 ||
    trimmedId === '.' ||
    trimmedId === '..' ||
    trimmedId.includes('/') ||
    trimmedId.includes('\\') ||
    trimmedId.includes('..') ||
    trimmedId.includes('\0')
  ) {
    return null
  }
  const resolvedRoot = path.resolve(brainRoot)
  const targetPath = path.resolve(
    resolvedRoot,
    trimmedId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  )
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  if (!targetPath.startsWith(rootPrefix)) {
    return null
  }
  return targetPath
}

export interface TailReadResult {
  steps: TranscriptStep[]
  truncatedFromTail: boolean
  bytesRead: number
  fileSize: number
}

/**
 * Reads ONLY the tail `<= maxTailBytes` (default 64 KiB) of a transcript.jsonl file using
 * `fs.open` + positioned `fs.read` from `Math.max(0, size - maxTailBytes)`.
 */
export async function readTranscriptTail(
  transcriptPath: string,
  options?: { limit?: number; maxTailBytes?: number }
): Promise<TailReadResult> {
  const limit = clampLimit(options?.limit)
  const maxTailBytes = Math.max(
    1024,
    Math.min(TRANSCRIPT_TAIL_MAX_BYTES, options?.maxTailBytes ?? TRANSCRIPT_TAIL_MAX_BYTES)
  )

  const fileHandle = await open(transcriptPath, 'r')
  try {
    const fileStat = await fileHandle.stat()
    const fileSize = fileStat.size
    if (fileSize <= 0) {
      return { steps: [], truncatedFromTail: false, bytesRead: 0, fileSize: 0 }
    }

    const startOffset = Math.max(0, fileSize - maxTailBytes)
    const lengthToRead = fileSize - startOffset
    const buffer = Buffer.allocUnsafe(lengthToRead)
    let totalBytesRead = 0

    while (totalBytesRead < lengthToRead) {
      const { bytesRead } = await fileHandle.read(
        buffer,
        totalBytesRead,
        lengthToRead - totalBytesRead,
        startOffset + totalBytesRead
      )
      if (bytesRead <= 0) {
        break
      }
      totalBytesRead += bytesRead
    }

    let chunk = buffer.subarray(0, totalBytesRead).toString('utf8')
    const truncatedFromTail = startOffset > 0

    if (truncatedFromTail) {
      // Drop the leading partial line cut at the tail window boundary.
      const firstNewline = chunk.indexOf('\n')
      chunk = firstNewline >= 0 ? chunk.slice(firstNewline + 1) : ''
    }

    const parsedSteps: TranscriptStep[] = []
    for (const line of chunk.split(/\r?\n/)) {
      const step = parseTranscriptLine(line)
      if (step !== null) {
        parsedSteps.push(step)
      }
    }

    const steps =
      parsedSteps.length > limit ? parsedSteps.slice(parsedSteps.length - limit) : parsedSteps

    return {
      steps,
      truncatedFromTail,
      bytesRead: totalBytesRead,
      fileSize
    }
  } finally {
    await fileHandle.close()
  }
}

export async function getMemberTranscript(params: {
  swarmId: string
  memberName: string
  brainRoot: string | null
  conversationId: string | null
  limit?: number
  maxTailBytes?: number
}): Promise<MemberTranscriptResponse> {
  const { swarmId, memberName, brainRoot, conversationId, limit, maxTailBytes } = params

  if (!brainRoot || !conversationId) {
    return {
      swarmId,
      memberName,
      conversationId: conversationId ?? null,
      transcriptPath: null,
      steps: [],
      truncatedFromTail: false,
      error: 'Member conversation transcript is unavailable.'
    }
  }

  const transcriptPath = resolveMemberTranscriptPath(brainRoot, conversationId)
  if (!transcriptPath) {
    return {
      swarmId,
      memberName,
      conversationId,
      transcriptPath: null,
      steps: [],
      truncatedFromTail: false,
      error: 'Invalid member conversation id.'
    }
  }

  try {
    const result = await readTranscriptTail(transcriptPath, { limit, maxTailBytes })
    return {
      swarmId,
      memberName,
      conversationId,
      transcriptPath,
      steps: result.steps,
      truncatedFromTail: result.truncatedFromTail,
      error: null
    }
  } catch (err: unknown) {
    const errCode =
      isRecord(err) && typeof err.code === 'string' ? err.code : null
    const message =
      errCode === 'ENOENT'
        ? 'Transcript file has not been created yet.'
        : err instanceof Error
          ? err.message
          : 'Failed to read member transcript.'
    return {
      swarmId,
      memberName,
      conversationId,
      transcriptPath,
      steps: [],
      truncatedFromTail: false,
      error: message
    }
  }
}
