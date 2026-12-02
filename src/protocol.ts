// Shared protocol & data contract between worker (src/worker.ts) and panel (src/panel.ts).
export {}

export type SwarmSourceKind = 'acp' | 'cli' | 'app' | 'extra'

export type MemberPhase = 'working' | 'waiting' | 'stopped' | 'killed' | 'running' | 'unknown'

export type BoardMessageKind = 'brief' | 'done' | 'stall' | 'escalate' | 'message'

export interface SwarmPlanThread {
  id: string
  title: string
  goal: string
  tasks: string[]
}

export interface SwarmPlan {
  goalTitle: string
  goalLine: string
  tasks: Record<string, string>
  threads: SwarmPlanThread[]
}

export interface SwarmMember {
  name: string
  conversationId: string
  role: string
  phase: MemberPhase
  wakeMode: string
  model: string
  workspaceMode: string
  workspacePath: string | null
  waitSince: number
  lastReadSeq: number
  killed: boolean
}

export interface BoardMessage {
  seq: number
  agent: string
  text: string
  time: string
  kind: BoardMessageKind
  mentions: string[]
  seqRefs: number[]
  truncated: boolean
}

export interface NarratorSummary {
  updatedAt?: string
  headline?: string
  summary?: string
  raw?: Record<string, unknown>
}

export interface SwarmSummaryItem {
  swarmId: string
  title: string
  source: SwarmSourceKind
  brainRoot: string
  createdAt: string | null
  updatedAtMs: number
  isActive: boolean
  matchesWorkspace: boolean
  activeWorkerCount: number
  totalWorkerCount: number
  messageCount: number
}

export interface SwarmDetail {
  swarmId: string
  title: string
  source: SwarmSourceKind
  brainRoot: string
  createdAt: string | null
  updatedAtMs: number
  isActive: boolean
  matchesWorkspace: boolean
  plan: SwarmPlan | null
  members: SwarmMember[]
  messages: BoardMessage[]
  totalMessageCount: number
  messagesTruncated: boolean
  narrator: NarratorSummary | null
}

export interface SwarmPanelSnapshot {
  generatedAt: number
  workspace: {
    workspaceId: string | null
    displayName: string | null
    branch: string | null
    path: string | null
  }
  selectionMode: 'auto' | 'manual'
  selectedSwarmId: string | null
  activeSwarmId: string | null
  activeSwarm: SwarmDetail | null
  recentSwarms: SwarmSummaryItem[]
  warnings: string[]
}

export interface TranscriptStep {
  stepIndex: number
  source: string
  type: string
  status: string
  createdAt: string
  model: string | null
  summary: string
  thinkingPreview: string | null
  inputTokens: number | null
  outputTokens: number | null
}

export interface MemberTranscriptResponse {
  swarmId: string
  memberName: string
  conversationId: string | null
  transcriptPath: string | null
  steps: TranscriptStep[]
  truncatedFromTail: boolean
  error: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'swarm.getState': {
      input: { selectedSwarmId?: string | null } | undefined
      output: SwarmPanelSnapshot
    }
    'swarm.select': {
      input: { swarmId: string | null }
      output: SwarmPanelSnapshot
    }
    'swarm.refresh': {
      output: SwarmPanelSnapshot
    }
    'swarm.getMemberTranscript': {
      input: { swarmId: string; memberName: string; limit?: number }
      output: MemberTranscriptResponse
    }
  }

  interface PluginPanelEvents {
    'swarm.updated': SwarmPanelSnapshot
  }
}
