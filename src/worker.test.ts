import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  mockHost,
  mountWorker,
  test
} from 'orca/testing'
import type { MemberPhase, SwarmPanelSnapshot } from './protocol'
import {
  enforceSnapshotBudget,
  isRecord,
  MAX_INLINE_BOARD_MESSAGES,
  MAX_SINGLE_MESSAGE_CHARS,
  MAX_SNAPSHOT_BYTES,
  parseBoardJsonl,
  parseMembersJson,
  parseNarratorViewJson,
  parsePlanJson,
  parseSwarmJson,
  safeDecodePath
} from './parser'
import {
  getMemberTranscript,
  readTranscriptTail,
  resolveMemberTranscriptPath,
  TRANSCRIPT_TAIL_MAX_BYTES
} from './transcript'
import { resolveBrainRoots } from './discovery'
import * as worker from './worker'

let tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeSwarmFixture(options: {
  brainRoot: string
  swarmId: string
  title?: string
  createdAt?: string
  members?: Record<string, unknown>
  plan?: Record<string, unknown>
  boardLines?: string[]
  narrator?: Record<string, unknown>
  mtimeMs?: number
}): Promise<string> {
  const swarmDir = path.join(options.brainRoot, options.swarmId)
  const metaDir = path.join(swarmDir, '.system_generated', 'swarm')
  await mkdir(metaDir, { recursive: true })

  const swarmJsonPath = path.join(metaDir, 'swarm.json')
  await writeFile(
    swarmJsonPath,
    JSON.stringify({
      version: 1,
      backend: 'local',
      swarm_id: options.swarmId,
      created_at: options.createdAt ?? '2026-12-02T12:00:00Z'
    }),
    'utf8'
  )

  const membersPath = path.join(metaDir, 'members.json')
  if (options.members) {
    await writeFile(
      membersPath,
      JSON.stringify({
        title: options.title ?? `Swarm ${options.swarmId}`,
        members: options.members
      }),
      'utf8'
    )
  }

  const planPath = path.join(metaDir, 'plan.json')
  if (options.plan) {
    await writeFile(planPath, JSON.stringify(options.plan), 'utf8')
  }

  const boardPath = path.join(metaDir, 'board.jsonl')
  if (options.boardLines) {
    await writeFile(boardPath, options.boardLines.join('\n'), 'utf8')
  }

  const viewDir = path.join(swarmDir, '.system_generated', 'swarm_view')
  const viewPath = path.join(viewDir, 'view.json')
  if (options.narrator) {
    await mkdir(viewDir, { recursive: true })
    await writeFile(viewPath, JSON.stringify(options.narrator), 'utf8')
  }

  if (options.mtimeMs !== undefined) {
    const dt = new Date(options.mtimeMs)
    const files = [swarmJsonPath, membersPath, planPath, boardPath, viewPath]
    for (const file of files) {
      try {
        await utimes(file, dt, dt)
      } catch {
        // File might not exist in this fixture.
      }
    }
  }

  return swarmDir
}

beforeEach(() => {
  worker.resetWorkerRuntimeForTest()
})

afterEach(async () => {
  worker.deactivate()
  worker.resetWorkerRuntimeForTest()
  const dirs = tempDirs
  tempDirs = []
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('discovery: resolveBrainRoots', () => {
  test('resolves macOS, Linux, Windows, env overrides, and extraBrainPaths', () => {
    const macRoots = resolveBrainRoots({
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
      extraBrainPaths: '~/custom/brain-a, /opt/brain-b , ~/custom/brain-a'
    })
    assert.deepEqual(
      macRoots.map((r) => [r.source, r.path]),
      [
        ['acp', '/Users/alice/Library/Application Support/orca/antigravity-agy-chat/antigravity-acp/brain'],
        ['cli', '/Users/alice/.gemini/antigravity-cli/brain'],
        ['app', '/Users/alice/.gemini/antigravity/brain'],
        ['extra', '/Users/alice/custom/brain-a'],
        ['extra', '/opt/brain-b']
      ]
    )

    const linuxRoots = resolveBrainRoots({
      platform: 'linux',
      homeDir: '/home/bob',
      env: {
        XDG_CONFIG_HOME: '/xdg/cfg',
        ANTIGRAVITY_APP_DATA_DIR: '/srv/agy-cli'
      }
    })
    assert.equal(
      linuxRoots[0]?.path,
      '/xdg/cfg/orca/antigravity-agy-chat/antigravity-acp/brain'
    )
    assert.equal(linuxRoots[1]?.path, '/srv/agy-cli/brain')

    const envOverrideRoots = resolveBrainRoots({
      platform: 'win32',
      homeDir: '/Users/win',
      env: {
        ORCA_USER_DATA_PATH: '/custom/orca-data'
      }
    })
    assert.equal(
      envOverrideRoots[0]?.path,
      path.join('/custom/orca-data', 'antigravity-agy-chat', 'antigravity-acp', 'brain')
    )
  })
})

describe('parser: defensive parsing & snapshot budget', () => {
  test('decodes %20 paths safely and tolerates malformed percent signs', () => {
    assert.equal(
      safeDecodePath('/Users/alice/Library/Application%20Support/orca/my%20repo'),
      '/Users/alice/Library/Application Support/orca/my repo'
    )
    assert.equal(
      safeDecodePath('/Users/alice/100%working/my%20project'),
      '/Users/alice/100%working/my project'
    )
    assert.equal(
      safeDecodePath('file:///Users/alice/My%20Workspace'),
      '/Users/alice/My Workspace'
    )
  })

  test('parses swarm.json, plan.json, members.json, narrator view.json, and board.jsonl defensively', () => {
    const meta = parseSwarmJson(
      JSON.stringify({ swarm_id: 's-1', created_at: '2026-12-02T10:00:00Z', version: 1 }),
      'fallback-id'
    )
    assert.equal(meta?.swarmId, 's-1')
    assert.equal(meta?.createdAt, '2026-12-02T10:00:00Z')
    assert.equal(parseSwarmJson('{broken', 'fallback-id'), null)

    const plan = parsePlanJson(
      JSON.stringify({
        goal: { title: 'Ship v1', line: 'Build worker and panel' },
        tasks: { 'author-worker': 'Implement backend' },
        threads: [{ id: 't1', title: 'Build', goal: 'Code it', tasks: ['author-worker'] }]
      })
    )
    assert.equal(plan?.goalTitle, 'Ship v1')
    assert.equal(plan?.threads.length, 1)
    assert.equal(plan?.tasks['author-worker'], 'Implement backend')

    const parsedMembers = parseMembersJson(
      JSON.stringify({
        title: 'Demo Swarm',
        members: {
          'author-worker': {
            conversation_id: 'conv-w1',
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            workspace_mode: 'share',
            workspace: '/Users/alice/My%20Repo',
            applied_model: 'gemini-4-neon-high',
            last_read_seq: 7,
            wait_since: 5,
            killed: false
          },
          coordinator: {
            conversation_id: 'conv-coord',
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            model: 'gemini-flash',
            killed: false
          },
          'old-worker': {
            conversation_id: 'conv-old',
            role: 'worker',
            phase: 'KILLED',
            killed: true
          }
        }
      })
    )
    assert.equal(parsedMembers.title, 'Demo Swarm')
    assert.equal(parsedMembers.members[0]?.name, 'coordinator')
    assert.equal(parsedMembers.members[0]?.phase, 'waiting')
    assert.equal(parsedMembers.members[1]?.name, 'author-worker')
    assert.equal(parsedMembers.members[1]?.phase, 'working')
    assert.equal(parsedMembers.members[1]?.workspacePath, '/Users/alice/My Repo')
    assert.equal(parsedMembers.members[2]?.phase, 'killed')

    const longText = 'x'.repeat(MAX_SINGLE_MESSAGE_CHARS + 500)
    const boardLines: string[] = [
      JSON.stringify({
        seq: 1,
        agent: 'coordinator',
        kind: 'brief',
        text: '@author-worker JOB: Build backend (ignore email foo@bar.com). Refs #1 #2',
        time: '2026-12-02 21:00:00'
      }),
      '',
      JSON.stringify({
        seq: 2,
        agent: 'author-worker',
        text: '@reviewer [done] Finished #1 and #2',
        time: '2026-12-02 21:05:00'
      }),
      JSON.stringify({
        seq: 3,
        agent: 'monitor',
        text: '@coordinator [stall] Swarm stalled after #2',
        time: '2026-12-02 21:10:00'
      }),
      JSON.stringify({
        seq: 4,
        agent: 'author-worker',
        text: `@coordinator [escalate] Blocked: ${longText}`,
        time: '2026-12-02 21:12:00'
      }),
      '{"seq":5,"agent":"author-worker","text":"partial trailing write'
    ]
    const board = parseBoardJsonl(boardLines.join('\n'))
    assert.equal(board.totalMessageCount, 4)
    assert.equal(board.skippedLines, 1)
    assert.equal(board.messages[0]?.kind, 'brief')
    assert.deepEqual(board.messages[0]?.mentions, ['author-worker'])
    assert.deepEqual(board.messages[0]?.seqRefs, [1, 2])
    assert.equal(board.messages[1]?.kind, 'done')
    assert.equal(board.messages[2]?.kind, 'stall')
    assert.equal(board.messages[3]?.kind, 'escalate')
    assert.equal(board.messages[3]?.truncated, true)
    assert.ok((board.messages[3]?.text.length ?? 0) <= MAX_SINGLE_MESSAGE_CHARS)

    const narrator = parseNarratorViewJson(
      JSON.stringify({
        updated_at: '2026-12-02T13:00:00Z',
        headline: 'Two workers active',
        summary: 'Backend and panel are progressing in parallel.'
      })
    )
    assert.equal(narrator?.headline, 'Two workers active')
    assert.equal(narrator?.updatedAt, '2026-12-02T13:00:00Z')
  })

  test('caps inline board messages at 120 and enforces strictly < 180 KiB snapshot budget', () => {
    const manyLines: string[] = []
    for (let i = 1; i <= 160; i += 1) {
      manyLines.push(
        JSON.stringify({
          seq: i,
          agent: 'author-worker',
          text: `msg-${i} ` + 'A'.repeat(3500),
          time: '2026-12-02 21:00:00'
        })
      )
    }
    const board = parseBoardJsonl(manyLines.join('\n'))
    assert.equal(board.totalMessageCount, 160)
    assert.equal(board.messages.length, MAX_INLINE_BOARD_MESSAGES)
    assert.equal(board.messagesTruncated, true)
    assert.equal(board.messages[0]?.seq, 41)
    assert.equal(board.messages[board.messages.length - 1]?.seq, 160)

    const hugeSnapshot: SwarmPanelSnapshot = {
      generatedAt: Date.now(),
      workspace: { workspaceId: 'ws-1', displayName: 'Repo', branch: 'main', path: '/tmp/repo' },
      selectionMode: 'auto',
      selectedSwarmId: 's-big',
      activeSwarmId: 's-big',
      activeSwarm: {
        swarmId: 's-big',
        title: 'Big Swarm',
        source: 'cli',
        brainRoot: '/tmp/brain',
        createdAt: '2026-12-02T12:00:00Z',
        updatedAtMs: Date.now(),
        isActive: true,
        matchesWorkspace: true,
        plan: null,
        members: [],
        messages: board.messages,
        totalMessageCount: board.totalMessageCount,
        messagesTruncated: board.messagesTruncated,
        narrator: {
          headline: 'Huge',
          summary: 'Summary',
          raw: { extra: 'z'.repeat(4000) }
        }
      },
      recentSwarms: [],
      warnings: []
    }

    const rawBytes = Buffer.byteLength(JSON.stringify(hugeSnapshot), 'utf8')
    assert.ok(rawBytes > 256 * 1024, `expected fixture > 256 KiB, got ${rawBytes}`)

    const budgeted = enforceSnapshotBudget(hugeSnapshot)
    const finalBytes = Buffer.byteLength(JSON.stringify(budgeted), 'utf8')
    assert.ok(finalBytes < MAX_SNAPSHOT_BYTES, `expected < ${MAX_SNAPSHOT_BYTES}, got ${finalBytes}`)
    assert.ok(finalBytes < 180 * 1024, `expected strictly < 180 KiB, got ${finalBytes}`)
    assert.equal(budgeted.activeSwarm?.messagesTruncated, true)
    assert.ok((budgeted.activeSwarm?.messages.length ?? 0) > 0)
    assert.equal(
      budgeted.activeSwarm?.messages[budgeted.activeSwarm.messages.length - 1]?.seq,
      160
    )
  })
})

describe('transcript: tail-bounded 64 KiB reader', () => {
  test('reads only the last <= 64 KiB of large transcript.jsonl and rejects traversal', async () => {
    const brainDir = await createTempDir('agy-transcript-')
    const convId = 'conv-large-1'
    const logDir = path.join(brainDir, convId, '.system_generated', 'logs')
    await mkdir(logDir, { recursive: true })
    const transcriptPath = path.join(logDir, 'transcript.jsonl')

    // Build a ~220 KiB transcript file.
    const lines: string[] = []
    for (let i = 1; i <= 260; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: i,
          source: 'MODEL',
          type: i % 2 === 0 ? 'PLANNER_RESPONSE' : 'GENERIC',
          status: 'DONE',
          created_at: `2026-12-02T13:00:${String(i % 60).padStart(2, '0')}Z`,
          model: 'gemini-4-neon-high',
          input_tokens: 1000 + i,
          output_tokens: 100 + i,
          thinking: `Thinking about step ${i}`,
          tool_calls: i % 2 === 0 ? [{ name: 'read_file' }, { name: 'edit_file' }] : undefined,
          content: `Created At: 2026-12-02\nStep ${i} output ` + 'P'.repeat(700)
        })
      )
    }
    // Append a trailing incomplete JSON line to confirm tolerance.
    lines.push('{"step_index":261,"source":"MODEL","type":"GENERIC","status":"RUN')
    await writeFile(transcriptPath, lines.join('\n'), 'utf8')

    const tail = await readTranscriptTail(transcriptPath, { limit: 10 })
    assert.ok(tail.fileSize > 180 * 1024)
    assert.ok(tail.bytesRead <= TRANSCRIPT_TAIL_MAX_BYTES)
    assert.equal(tail.truncatedFromTail, true)
    assert.equal(tail.steps.length, 10)
    assert.equal(tail.steps[tail.steps.length - 1]?.stepIndex, 260)
    assert.match(tail.steps[tail.steps.length - 1]?.summary ?? '', /Tools: read_file, edit_file/)
    assert.equal(tail.steps[tail.steps.length - 1]?.inputTokens, 1260)
    assert.equal(tail.steps[tail.steps.length - 1]?.outputTokens, 360)

    // Path traversal rejection.
    assert.equal(resolveMemberTranscriptPath(brainDir, '../escape'), null)
    assert.equal(resolveMemberTranscriptPath(brainDir, 'a/b'), null)
    const badRes = await getMemberTranscript({
      swarmId: 's-1',
      memberName: 'evil',
      brainRoot: brainDir,
      conversationId: '../escape'
    })
    assert.equal(badRes.steps.length, 0)
    assert.ok(badRes.error !== null)

    // Missing transcript file returns friendly error.
    const missingRes = await getMemberTranscript({
      swarmId: 's-1',
      memberName: 'new-worker',
      brainRoot: brainDir,
      conversationId: 'conv-does-not-exist'
    })
    assert.equal(missingRes.steps.length, 0)
    assert.match(missingRes.error ?? '', /not been created/i)
  })
})

describe('worker: CLI / pluginKey resolution', () => {
  test('resolves ORCA_CLI_COMMAND priority and pluginKey from path or plugin list --json', async () => {
    assert.equal(
      worker.resolveOrcaCliCommand({
        env: { ORCA_CLI_COMMAND: '/custom/bin/orca' },
        exists: () => true
      }),
      '/custom/bin/orca'
    )
    assert.equal(
      worker.resolveOrcaCliCommand({
        env: {},
        exists: (p) => p === worker.DEFAULT_ORCA_MAC_CLI
      }),
      worker.DEFAULT_ORCA_MAC_CLI
    )
    assert.equal(
      worker.resolveOrcaCliCommand({
        env: {},
        exists: () => false
      }),
      'orca'
    )

    const keyFromInstalledPath = await worker.resolveOwnPluginKey({
      modulePath: '/Users/alice/.config/orca/plugins/437204933.agy-swarm-panel/src/worker.ts'
    })
    assert.equal(keyFromInstalledPath, '437204933.agy-swarm-panel')

    const keyFromCli = await worker.resolveOwnPluginKey({
      modulePath: '/Users/alice/Desktop/Code/orca-agy-swarm-panel/src/worker.ts',
      orcaCli: 'orca',
      cliRunner: async (_cmd, args) => {
        assert.deepEqual(args, ['plugin', 'list', '--json'])
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            result: {
              plugins: [{ id: 'agy-swarm-panel', pluginKey: '437204933.agy-swarm-panel' }]
            }
          })
        }
      }
    })
    assert.equal(keyFromCli, '437204933.agy-swarm-panel')

    const keyFallback = await worker.resolveOwnPluginKey({
      modulePath: '/Users/alice/Desktop/Code/orca-agy-swarm-panel/src/worker.ts',
      orcaCli: 'orca',
      cliRunner: async () => ({ exitCode: 1, stdout: '', stderr: 'not running' })
    })
    assert.equal(keyFallback, 'local.agy-swarm-panel')
  })
})

describe('worker: integration with mountWorker & mockHost', () => {
  test('correlates workspace + AgY sessions, manages status bar visibility, one-shot auto-open, select, and transcript', async () => {
    const tmpRoot = await createTempDir('agy-worker-int-')
    const brainRoot = path.join(tmpRoot, 'brain')
    const workspaceDir = path.join(tmpRoot, 'My Workspace')
    const otherWorkspaceDir = path.join(tmpRoot, 'Other Workspace')
    await mkdir(brainRoot, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(otherWorkspaceDir, { recursive: true })

    const nowMs = Date.UTC(2026, 11, 2, 14, 0, 0)

    // Historical inactive swarm in focused workspace (all workers killed).
    await writeSwarmFixture({
      brainRoot,
      swarmId: 'swarm-history-1',
      title: 'Historical Swarm',
      createdAt: '2026-12-01T10:00:00Z',
      mtimeMs: nowMs - 2 * 60 * 60 * 1000,
      members: {
        coordinator: {
          conversation_id: 'swarm-history-1',
          role: 'coordinator',
          phase: 'RUNNING',
          wake_mode: 'mentions',
          workspace: encodeURI(workspaceDir),
          killed: false
        },
        worker1: {
          conversation_id: 'conv-hist-w1',
          role: 'worker',
          phase: 'KILLED',
          killed: true
        }
      },
      boardLines: [
        JSON.stringify({
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          text: '@worker1 JOB: Old task',
          time: '2026-12-01 18:00:00'
        })
      ]
    })

    const cliCalls: { cmd: string; args: readonly string[] }[] = []
    worker.configureWorkerRuntimeForTest({
      brainRoots: [{ source: 'acp', path: brainRoot }],
      now: () => nowMs,
      modulePath: '/Users/alice/.config/orca/plugins/437204933.agy-swarm-panel/src/worker.ts',
      disablePolling: true,
      disableWatchers: true,
      cliRunner: async (cmd, args) => {
        cliCalls.push({ cmd, args })
        return { exitCode: 0, stdout: '', stderr: '' }
      }
    })

    const host = mockHost({
      settings: {
        autoOpenOnSwarmStart: true,
        hideStatusBarWhenInactive: true,
        pollIntervalMs: 2000,
        extraBrainPaths: ''
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-main',
          branch: 'main',
          displayName: 'My Workspace',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-main',
              kind: 'folder',
              name: 'My Workspace',
              path: workspaceDir,
              branch: 'main',
              hostId: 'local'
            },
            {
              id: 'ws-other',
              kind: 'folder',
              name: 'Other Workspace',
              path: otherWorkspaceDir,
              branch: 'dev',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const w = await mountWorker(worker, { host })
    assert.deepEqual(w.refusals, [])

    // 1. Only historical swarm exists -> statusBar must be hidden, auto-open must NOT fire.
    const initialSnap = await w.request('swarm.getState')
    assert.equal(initialSnap.activeSwarmId, null)
    assert.equal(initialSnap.activeSwarm, null)
    assert.equal(initialSnap.recentSwarms.length, 1)
    assert.equal(initialSnap.recentSwarms[0]?.swarmId, 'swarm-history-1')
    assert.equal(initialSnap.recentSwarms[0]?.matchesWorkspace, true)
    assert.equal(initialSnap.recentSwarms[0]?.isActive, false)
    assert.equal(cliCalls.length, 0)

    const statusCalls1 = host.callsOf('statusBar.update')
    assert.ok(statusCalls1.length >= 1)
    assert.deepEqual(statusCalls1[statusCalls1.length - 1], {
      id: 'swarm-status',
      visible: false
    })

    // 2. Manual selection of historical swarm shows details, still does NOT auto-open or show status bar.
    const manualSnap = await w.request('swarm.select', { swarmId: 'swarm-history-1' })
    assert.equal(manualSnap.selectionMode, 'manual')
    assert.equal(manualSnap.selectedSwarmId, 'swarm-history-1')
    assert.equal(manualSnap.activeSwarm?.title, 'Historical Swarm')
    assert.equal(manualSnap.activeSwarmId, null)
    assert.equal(cliCalls.length, 0)

    // Switch back to auto mode.
    await w.request('swarm.select', { swarmId: null })

    // 3. Now start an active swarm in the focused workspace (with %20-encoded workspace path & AgY session).
    await writeSwarmFixture({
      brainRoot,
      swarmId: 'swarm-live-2',
      title: 'Live Build Swarm',
      createdAt: '2026-12-02T13:55:00Z',
      mtimeMs: nowMs - 5000,
      members: {
        coordinator: {
          conversation_id: 'swarm-live-2',
          role: 'coordinator',
          phase: 'RUNNING',
          wake_mode: 'mentions',
          workspace: encodeURI(workspaceDir),
          model: 'gemini-flash',
          killed: false
        },
        'author-worker': {
          conversation_id: 'conv-live-worker',
          role: 'worker',
          phase: 'RUNNING',
          wake_mode: 'working',
          workspace: encodeURI(workspaceDir),
          applied_model: 'gemini-4-neon-high',
          last_read_seq: 1,
          killed: false
        }
      },
      boardLines: [
        JSON.stringify({
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          text: '@author-worker JOB: Build it',
          time: '2026-12-02 21:55:00'
        })
      ]
    })

    // Create worker transcript for live worker.
    const liveLogDir = path.join(brainRoot, 'conv-live-worker', '.system_generated', 'logs')
    await mkdir(liveLogDir, { recursive: true })
    await writeFile(
      path.join(liveLogDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-02T13:58:00Z',
        model: 'gemini-4-neon-high',
        tool_calls: [{ name: 'write_file' }]
      }) + '\n',
      'utf8'
    )

    host.respond('agents.list', {
      agents: [
        {
          terminalId: 'term-1',
          title: 'AgY',
          agent: 'antigravity',
          state: 'working',
          stateStartedAt: nowMs - 10000,
          sessionId: 'swarm-live-2'
        }
      ]
    })

    const liveSnap = await w.request('swarm.refresh')
    assert.equal(liveSnap.activeSwarmId, 'swarm-live-2')
    assert.equal(liveSnap.activeSwarm?.isActive, true)
    assert.equal(liveSnap.activeSwarm?.matchesWorkspace, true)
    assert.equal(liveSnap.activeSwarm?.members.length, 2)

    // Auto-open runs non-blocking after panels.post; wait briefly for its async CLI dispatch.
    const openDeadline = Date.now() + 1000
    while (cliCalls.length < 1 && Date.now() < openDeadline) {
      await new Promise((r) => setTimeout(r, 10))
    }

    // Auto-open should have fired ONCE for swarm-live-2 and persisted in storage:own.
    assert.equal(cliCalls.length, 1)
    assert.deepEqual(cliCalls[0]?.args, [
      'plugin',
      'open',
      '437204933.agy-swarm-panel',
      '--panel',
      'swarm'
    ])
    const persistedIds = host.data().storage[worker.AUTO_OPENED_SWARM_IDS_STORAGE_KEY]
    assert.deepEqual(persistedIds, ['swarm-live-2'])

    // Status bar should now be visible with live worker count.
    const statusCalls2 = host.callsOf('statusBar.update')
    const lastStatus = statusCalls2[statusCalls2.length - 1]
    assert.ok(isRecord(lastStatus))
    assert.equal(lastStatus.visible, true)
    assert.equal(lastStatus.text, 'Swarm 1/1')
    assert.equal(lastStatus.tone, 'accent')

    // 4. Subsequent refreshes and agent.status.changed events must NOT trigger duplicate auto-open.
    await w.request('swarm.refresh')
    await w.emit('agent.status.changed', {
      workspaceId: 'ws-main',
      paneKey: 'pane-1',
      state: 'working',
      receivedAt: nowMs,
      sessionId: 'swarm-live-2'
    })
    assert.equal(cliCalls.length, 1)

    // 5. Fetch member transcript via panel request.
    const transcriptRes = await w.request('swarm.getMemberTranscript', {
      swarmId: 'swarm-live-2',
      memberName: 'author-worker',
      limit: 5
    })
    assert.equal(transcriptRes.error, null)
    assert.equal(transcriptRes.conversationId, 'conv-live-worker')
    assert.equal(transcriptRes.steps.length, 1)
    assert.match(transcriptRes.steps[0]?.summary ?? '', /Tools: write_file/)

    // 6. Commands work cleanly.
    const openCmdRes = await w.command('agySwarm.openPanel')
    assert.deepEqual(openCmdRes, { opened: true, pluginKey: '437204933.agy-swarm-panel' })
    assert.equal(cliCalls.length, 2)

    const refreshCmdRes = await w.command('agySwarm.refresh')
    assert.match(String(refreshCmdRes), /Refreshed AgY Swarm/)

    // 7. Switching to another workspace without an active swarm hides the status bar again.
    host.respond('agents.list', { agents: [] })
    await w.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-other',
        branch: 'dev',
        displayName: 'Other Workspace',
        terminals: []
      }
    })
    const otherSnap = await w.request('swarm.getState')
    assert.equal(otherSnap.workspace.workspaceId, 'ws-other')
    assert.equal(otherSnap.activeSwarmId, null)
    assert.equal(otherSnap.activeSwarm, null)

    const statusCalls3 = host.callsOf('statusBar.update')
    assert.deepEqual(statusCalls3[statusCalls3.length - 1], {
      id: 'swarm-status',
      visible: false
    })

    assert.deepEqual(w.refusals, [])
    await w.deactivate()
  })

  test('respects hideStatusBarWhenInactive=false and autoOpenOnSwarmStart=false', async () => {
    const tmpRoot = await createTempDir('agy-worker-settings-')
    const brainRoot = path.join(tmpRoot, 'brain')
    const workspaceDir = path.join(tmpRoot, 'Repo')
    await mkdir(brainRoot, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })

    const nowMs = Date.UTC(2026, 11, 2, 15, 0, 0)
    await writeSwarmFixture({
      brainRoot,
      swarmId: 'swarm-no-auto-open',
      title: 'Quiet Swarm',
      mtimeMs: nowMs - 1000,
      members: {
        worker1: {
          conversation_id: 'conv-q1',
          role: 'worker',
          phase: 'RUNNING',
          wake_mode: 'working',
          workspace: workspaceDir,
          killed: false
        }
      }
    })

    const cliCalls: string[] = []
    worker.configureWorkerRuntimeForTest({
      brainRoots: [{ source: 'cli', path: brainRoot }],
      now: () => nowMs,
      disablePolling: true,
      disableWatchers: true,
      cliRunner: async (cmd, args) => {
        cliCalls.push(`${cmd} ${args.join(' ')}`)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
    })

    const host = mockHost({
      settings: {
        autoOpenOnSwarmStart: false,
        hideStatusBarWhenInactive: false,
        pollIntervalMs: 500, // should be clamped to 1000
        extraBrainPaths: ''
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'Repo',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'folder',
              name: 'Repo',
              path: workspaceDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const w = await mountWorker(worker, { host })
    assert.equal(cliCalls.length, 0, 'autoOpenOnSwarmStart=false must never open panel')

    // Switch to a workspace with no swarms: hideStatusBarWhenInactive=false keeps it visible.
    await w.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-empty',
        branch: 'main',
        displayName: 'Empty',
        terminals: []
      }
    })
    const statusCalls = host.callsOf('statusBar.update')
    const lastStatus = statusCalls[statusCalls.length - 1]
    assert.ok(isRecord(lastStatus))
    assert.equal(lastStatus.visible, true)
    assert.equal(lastStatus.tone, 'neutral')

    assert.deepEqual(w.refusals, [])
    await w.deactivate()
  })

  test('correlates via agent.listSessions, watches board updates, and tears down cleanly on deactivate', async () => {
    const tmpRoot = await createTempDir('agy-worker-watch-')
    const brainRoot = path.join(tmpRoot, 'brain')
    await mkdir(brainRoot, { recursive: true })

    const nowMs = Date.UTC(2026, 11, 2, 16, 0, 0)
    const swarmDir = await writeSwarmFixture({
      brainRoot,
      swarmId: 'swarm-session-watch',
      title: 'Watched Swarm',
      mtimeMs: nowMs - 2000,
      members: {
        coordinator: {
          conversation_id: 'swarm-session-watch',
          role: 'coordinator',
          phase: 'RUNNING',
          wake_mode: 'mentions',
          killed: false
        },
        'worker-a': {
          conversation_id: 'conv-wa',
          role: 'worker',
          phase: 'RUNNING',
          wake_mode: 'working',
          killed: false
        }
      },
      boardLines: [
        JSON.stringify({
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          text: '@worker-a JOB: Start watching',
          time: '2026-12-02 22:00:00'
        })
      ]
    })

    worker.configureWorkerRuntimeForTest({
      brainRoots: [{ source: 'acp', path: brainRoot }],
      now: () => nowMs,
      disablePolling: false,
      disableWatchers: false,
      cliRunner: async () => ({ exitCode: 0, stdout: '', stderr: '' })
    })

    const host = mockHost({
      settings: {
        autoOpenOnSwarmStart: false,
        hideStatusBarWhenInactive: true,
        pollIntervalMs: 12000,
        extraBrainPaths: ''
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-watch',
          branch: 'main',
          displayName: 'Watch Repo',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-watch',
              kind: 'folder',
              name: 'Watch Repo',
              path: path.join(tmpRoot, 'unrelated-dir'),
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'swarm-session-watch',
              agent: 'antigravity',
              title: 'Watched Swarm',
              workspaceId: 'ws-watch',
              hostId: 'local',
              branch: 'main',
              createdAt: nowMs - 5000,
              updatedAt: nowMs - 1000,
              messageCount: 3,
              totalTokens: 500,
              running: true
            }
          ],
          truncated: false
        },
        'statusBar.update': { ok: true }
      }
    })

    const w = await mountWorker(worker, { host })
    const snap1 = await w.request('swarm.getState')
    assert.equal(snap1.activeSwarmId, 'swarm-session-watch')
    assert.equal(snap1.activeSwarm?.matchesWorkspace, true)
    assert.equal(snap1.activeSwarm?.totalMessageCount, 1)

    // Append a new board message on disk and wait briefly for fs.watch debounce to post swarm.updated.
    const boardPath = path.join(swarmDir, '.system_generated', 'swarm', 'board.jsonl')
    await writeFile(
      boardPath,
      [
        JSON.stringify({
          seq: 1,
          agent: 'coordinator',
          kind: 'brief',
          text: '@worker-a JOB: Start watching',
          time: '2026-12-02 22:00:00'
        }),
        JSON.stringify({
          seq: 2,
          agent: 'worker-a',
          text: '@coordinator [done] Completed #1',
          time: '2026-12-02 22:01:00'
        })
      ].join('\n'),
      'utf8'
    )

    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const latestPost = w.posts[w.posts.length - 1]
      if (
        latestPost &&
        latestPost.event === 'swarm.updated' &&
        isRecord(latestPost.payload) &&
        isRecord(latestPost.payload.activeSwarm) &&
        latestPost.payload.activeSwarm.totalMessageCount === 2
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 50))
    }

    const snap2 = await w.request('swarm.getState')
    assert.equal(snap2.activeSwarm?.totalMessageCount, 2)
    assert.equal(snap2.activeSwarm?.messages[1]?.kind, 'done')
    assert.deepEqual(w.refusals, [])

    await w.deactivate()
  })

  test('auto-open persists via storage:own across restarts and never blocks refresh or swarm.getState', async () => {
    const tmpRoot = await createTempDir('agy-worker-storage-')
    const brainRoot = path.join(tmpRoot, 'brain')
    const workspaceDir = path.join(tmpRoot, 'Storage Repo')
    await mkdir(brainRoot, { recursive: true })
    await mkdir(workspaceDir, { recursive: true })

    const nowMs = Date.UTC(2026, 11, 2, 17, 0, 0)
    await writeSwarmFixture({
      brainRoot,
      swarmId: 'swarm-preseeded',
      title: 'Preseeded Active Swarm',
      mtimeMs: nowMs - 1000,
      members: {
        worker1: {
          conversation_id: 'conv-p1',
          role: 'worker',
          phase: 'RUNNING',
          wake_mode: 'working',
          workspace: workspaceDir,
          killed: false
        }
      }
    })

    // 1. Pre-seeded storage prevents re-opening across worker restart / re-activation.
    const preseededCalls: string[] = []
    worker.configureWorkerRuntimeForTest({
      brainRoots: [{ source: 'cli', path: brainRoot }],
      now: () => nowMs,
      modulePath: '/Users/alice/.config/orca/plugins/437204933.agy-swarm-panel/src/worker.ts',
      disablePolling: true,
      disableWatchers: true,
      cliRunner: async (cmd, args) => {
        preseededCalls.push(`${cmd} ${args.join(' ')}`)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
    })

    const preseededHost = mockHost({
      storage: {
        [worker.AUTO_OPENED_SWARM_IDS_STORAGE_KEY]: ['swarm-preseeded']
      },
      settings: {
        autoOpenOnSwarmStart: true,
        hideStatusBarWhenInactive: true,
        pollIntervalMs: 2000,
        extraBrainPaths: ''
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-s1',
          branch: 'main',
          displayName: 'Storage Repo',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-s1',
              kind: 'folder',
              name: 'Storage Repo',
              path: workspaceDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const w1 = await mountWorker(worker, { host: preseededHost })
    const snapPre = await w1.request('swarm.refresh')
    assert.equal(snapPre.activeSwarmId, 'swarm-preseeded')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(preseededCalls.length, 0, 'pre-seeded swarmId in storage must not re-open')
    await w1.deactivate()

    // 2. Non-blocking auto-open: slow CLI must NOT block swarm.refresh, panels.post, or swarm.getState;
    //    persisted list stays bounded at MAX_PERSISTED_AUTO_OPENED_IDS (50).
    await writeSwarmFixture({
      brainRoot,
      swarmId: 'swarm-slow-open',
      title: 'Slow Open Swarm',
      mtimeMs: nowMs,
      members: {
        worker2: {
          conversation_id: 'conv-p2',
          role: 'worker',
          phase: 'RUNNING',
          wake_mode: 'working',
          workspace: workspaceDir,
          killed: false
        }
      }
    })

    let resolveSlowCli: (() => void) | null = null
    let slowCliStarted = false
    worker.configureWorkerRuntimeForTest({
      brainRoots: [{ source: 'cli', path: brainRoot }],
      now: () => nowMs,
      modulePath: '/Users/alice/.config/orca/plugins/437204933.agy-swarm-panel/src/worker.ts',
      disablePolling: true,
      disableWatchers: true,
      cliRunner: async () => {
        slowCliStarted = true
        await new Promise<void>((resolve) => {
          resolveSlowCli = resolve
        })
        return { exitCode: 0, stdout: '', stderr: '' }
      }
    })

    const oldIds: string[] = []
    for (let i = 1; i <= 55; i += 1) {
      oldIds.push(`old-swarm-${i}`)
    }
    oldIds.push('swarm-preseeded')

    const slowHost = mockHost({
      storage: {
        [worker.AUTO_OPENED_SWARM_IDS_STORAGE_KEY]: oldIds
      },
      settings: {
        autoOpenOnSwarmStart: true,
        hideStatusBarWhenInactive: true,
        pollIntervalMs: 2000,
        extraBrainPaths: ''
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-s1',
          branch: 'main',
          displayName: 'Storage Repo',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-s1',
              kind: 'folder',
              name: 'Storage Repo',
              path: workspaceDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const w2 = await mountWorker(worker, { host: slowHost })
    // Even while slow CLI has NOT resolved, swarm.getState and swarm.refresh return immediately!
    const fastSnap = await w2.request('swarm.getState')
    assert.equal(fastSnap.activeSwarmId, 'swarm-slow-open')
    const refreshSnap = await w2.request('swarm.refresh')
    assert.equal(refreshSnap.activeSwarmId, 'swarm-slow-open')
    assert.ok(w2.posts.some((p) => p.event === 'swarm.updated'))

    const waitStart = Date.now() + 500
    while (!slowCliStarted && Date.now() < waitStart) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(slowCliStarted, true)

    const saved = slowHost.data().storage[worker.AUTO_OPENED_SWARM_IDS_STORAGE_KEY]
    assert.ok(Array.isArray(saved))
    assert.equal(saved.length, worker.MAX_PERSISTED_AUTO_OPENED_IDS)
    assert.equal(saved[saved.length - 1], 'swarm-slow-open')

    if (resolveSlowCli) {
      resolveSlowCli()
    }
    await w2.deactivate()
  })

  test('does not falsely match workspace when agent.listSessions has workspaceId=null, and hard-caps extreme snapshots', async () => {
    const tmpRoot = await createTempDir('agy-worker-strict-ws-')
    const brainRoot = path.join(tmpRoot, 'brain')
    await mkdir(brainRoot, { recursive: true })

    const nowMs = Date.UTC(2026, 11, 2, 18, 0, 0)
    await writeSwarmFixture({
      brainRoot,
      swarmId: 'swarm-unscoped-session',
      title: 'Unscoped Session Swarm',
      mtimeMs: nowMs - 1000,
      members: {
        worker1: {
          conversation_id: 'conv-u1',
          role: 'worker',
          phase: 'RUNNING',
          wake_mode: 'working',
          killed: false
        }
      }
    })

    worker.configureWorkerRuntimeForTest({
      brainRoots: [{ source: 'cli', path: brainRoot }],
      now: () => nowMs,
      disablePolling: true,
      disableWatchers: true,
      cliRunner: async () => ({ exitCode: 0, stdout: '', stderr: '' })
    })

    const host = mockHost({
      settings: {
        autoOpenOnSwarmStart: false,
        hideStatusBarWhenInactive: true,
        pollIntervalMs: 2000,
        extraBrainPaths: ''
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-focused',
          branch: 'main',
          displayName: 'Focused Repo',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-focused',
              kind: 'folder',
              name: 'Focused Repo',
              path: path.join(tmpRoot, 'focused-repo'),
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'swarm-unscoped-session',
              agent: 'antigravity',
              title: 'Unscoped',
              workspaceId: null,
              hostId: 'local',
              branch: null,
              createdAt: nowMs - 2000,
              updatedAt: nowMs - 1000,
              messageCount: 1,
              totalTokens: 10,
              running: true
            }
          ],
          truncated: false
        },
        'statusBar.update': { ok: true }
      }
    })

    const w = await mountWorker(worker, { host })
    const snap = await w.request('swarm.getState')
    assert.equal(snap.activeSwarmId, null)
    assert.equal(snap.recentSwarms[0]?.matchesWorkspace, false)
    await w.deactivate()

    // Last-resort hard budget cap even when members + warnings + plan alone exceed 200 KiB.
    const workingPhase: MemberPhase = 'working'
    const hugeMembers = Array.from({ length: 400 }, (_, i) => ({
      name: `worker-${i}`,
      conversationId: `conv-${i}`,
      role: 'worker',
      phase: workingPhase,
      wakeMode: 'working',
      model: 'gemini-4-neon-high',
      workspaceMode: 'share',
      workspacePath: `/very/long/path/${'x'.repeat(400)}/${i}`,
      waitSince: 0,
      lastReadSeq: i,
      killed: false
    }))
    const extremeSnapshot: SwarmPanelSnapshot = {
      generatedAt: nowMs,
      workspace: { workspaceId: 'ws-1', displayName: 'Repo', branch: 'main', path: '/tmp/repo' },
      selectionMode: 'auto',
      selectedSwarmId: 's-extreme',
      activeSwarmId: 's-extreme',
      activeSwarm: {
        swarmId: 's-extreme',
        title: 'Extreme Swarm',
        source: 'cli',
        brainRoot: '/tmp/brain',
        createdAt: '2026-12-02T12:00:00Z',
        updatedAtMs: nowMs,
        isActive: true,
        matchesWorkspace: true,
        plan: {
          goalTitle: 'G'.repeat(500),
          goalLine: 'L'.repeat(1000),
          tasks: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`t-${i}`, 'T'.repeat(500)])),
          threads: []
        },
        members: hugeMembers,
        messages: [],
        totalMessageCount: 0,
        messagesTruncated: false,
        narrator: { headline: 'H'.repeat(500), summary: 'S'.repeat(5000) }
      },
      recentSwarms: [],
      warnings: Array.from({ length: 50 }, (_, i) => `Warning ${i}: ` + 'W'.repeat(2000))
    }
    const compacted = enforceSnapshotBudget(extremeSnapshot)
    const compactedBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
    assert.ok(
      compactedBytes < MAX_SNAPSHOT_BYTES,
      `expected compacted extreme snapshot < ${MAX_SNAPSHOT_BYTES}, got ${compactedBytes}`
    )
  })
})
