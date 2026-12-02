import { assert, describe, test } from 'orca/testing'
import type { BoardMessage, SwarmMember, SwarmPlan } from './protocol'
import {
  computePhaseProgress,
  decodeWorkspaceBasename,
  escapeHtml,
  filterBoardMessages,
  formatBoardPlainText,
  formatModelLabel,
  formatRelativeTime,
  formatSourceBadge,
  formatTokenCount,
  renderBoardTextHtml,
  tokenizeBoardText
} from './panel-format'

function makeMember(overrides: Partial<SwarmMember> = {}): SwarmMember {
  return {
    name: 'worker-1',
    conversationId: 'conv-1',
    role: 'worker',
    phase: 'working',
    wakeMode: 'wait',
    model: 'gemini-4-neon-high',
    workspaceMode: 'share',
    workspacePath: '/tmp/workspace',
    waitSince: 0,
    lastReadSeq: 2,
    killed: false,
    ...overrides
  }
}

function makeMessage(overrides: Partial<BoardMessage> = {}): BoardMessage {
  return {
    seq: 1,
    agent: 'coordinator',
    text: 'Hello swarm',
    time: '2026-12-02T13:00:00Z',
    kind: 'message',
    mentions: [],
    seqRefs: [],
    truncated: false,
    ...overrides
  }
}

describe('escapeHtml & XSS safety', () => {
  test('escapes all HTML special characters', () => {
    const payload = `<script>alert("xss")</script><img src=x onerror='alert(1)'> & more`
    const escaped = escapeHtml(payload)
    assert.equal(
      escaped,
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;img src=x onerror=&#39;alert(1)&#39;&gt; &amp; more'
    )
    assert.equal(escaped.includes('<'), false)
    assert.equal(escaped.includes('>'), false)
  })

  test('renderBoardTextHtml escapes XSS inside text, code, and broken mentions', () => {
    const payload =
      'Hi @reviewer look at #4 and `<img src=x onerror=alert(1)>` plus @<script>alert(1)</script> & "quote"'
    const html = renderBoardTextHtml(payload)
    assert.equal(html.includes('<script>'), false)
    assert.equal(html.includes('<img'), false)
    assert.equal(html.includes('<span class="tok-mention">@reviewer</span>'), true)
    assert.equal(html.includes('<span class="tok-seq" data-seq="4">#4</span>'), true)
    assert.equal(
      html.includes('<code class="tok-code">&lt;img src=x onerror=alert(1)&gt;</code>'),
      true
    )
    assert.equal(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true)
  })
})

describe('tokenizeBoardText', () => {
  test('tokenizes mentions, seq refs, inline code, and plain text without false positives', () => {
    const tokens = tokenizeBoardText(
      '@author-panel check #12, ignore foo@bar.com and #123abc, run `cat #99 @all`'
    )
    assert.deepEqual(tokens, [
      { kind: 'mention', value: '@author-panel', target: 'author-panel' },
      { kind: 'text', value: ' check ' },
      { kind: 'seq', value: '#12', seq: 12 },
      { kind: 'text', value: ', ignore foo@bar.com and #123abc, run ' },
      { kind: 'code', value: 'cat #99 @all' }
    ])
  })

  test('returns empty array for empty input', () => {
    assert.deepEqual(tokenizeBoardText(''), [])
  })
})

describe('formatModelLabel', () => {
  test('formats Gemini and Claude slugs into clean labels', () => {
    assert.equal(formatModelLabel('gemini-4-neon-high'), 'Gemini 4 Neon · High')
    assert.equal(formatModelLabel('claude-sonnet-5-5-high'), 'Claude Sonnet 5.5 · High')
    assert.equal(formatModelLabel('claude-opus-4-6-max'), 'Claude Opus 4.6 · Max')
    assert.equal(formatModelLabel('gpt-5-codex-xhigh'), 'GPT 5 Codex · XHigh')
    assert.equal(formatModelLabel('anthropic/claude-3-5-sonnet-20241022'), 'Claude 3.5 Sonnet 20241022')
  })

  test('preserves already human-formatted names and handles empty values', () => {
    assert.equal(formatModelLabel('Gemini 4 Hydrogen (High)'), 'Gemini 4 Hydrogen (High)')
    assert.equal(formatModelLabel('   '), '')
  })

  test('ignores Object.prototype keys when formatting model slugs', () => {
    assert.equal(formatModelLabel('foo-constructor'), 'Foo Constructor')
    assert.equal(formatModelLabel('toString-valueOf'), 'Tostring Valueof')
  })
})

describe('formatRelativeTime', () => {
  const now = Date.UTC(2026, 11, 2, 14, 0, 0)

  test('formats recent offsets and falls back to ISO date for older timestamps', () => {
    assert.equal(formatRelativeTime(now - 2_000, now), 'just now')
    assert.equal(formatRelativeTime(now - 32_000, now), '32s ago')
    assert.equal(formatRelativeTime(now - 5 * 60_000, now), '5m ago')
    assert.equal(formatRelativeTime(now - 3 * 3_600_000, now), '3h ago')
    assert.equal(formatRelativeTime(now - 4 * 86_400_000, now), '4d ago')
    assert.equal(formatRelativeTime('2026-10-01T10:00:00Z', now), '2026-10-01')
  })

  test('handles invalid inputs safely', () => {
    assert.equal(formatRelativeTime(0, now), '—')
    assert.equal(formatRelativeTime('', now), '—')
    assert.equal(formatRelativeTime('not-a-date', now), '—')
  })
})

describe('computePhaseProgress', () => {
  test('computes counts with null plan', () => {
    const members = [
      makeMember({ name: 'coordinator', role: 'coordinator', phase: 'waiting' }),
      makeMember({ name: 'author-worker', phase: 'working' }),
      makeMember({ name: 'author-panel', phase: 'killed', killed: true }),
      makeMember({ name: 'reviewer', phase: 'stopped' })
    ]
    const summary = computePhaseProgress(null, members)
    assert.equal(summary.totalThreads, 0)
    assert.equal(summary.totalMembers, 4)
    assert.equal(summary.workingMembers, 1)
    assert.equal(summary.waitingMembers, 1)
    assert.equal(summary.doneMembers, 2)
  })

  test('computes thread completion and active status from plan threads', () => {
    const plan: SwarmPlan = {
      goalTitle: 'Build AgY Swarm Panel',
      goalLine: 'Ship worker, panel, and review',
      tasks: {
        'author-worker': 'Implement worker',
        'author-panel': 'Implement panel',
        reviewer: 'Review implementation'
      },
      threads: [
        {
          id: 'impl',
          title: 'Implementation',
          goal: 'Write worker and panel',
          tasks: ['author-worker', 'author-panel']
        },
        {
          id: 'review',
          title: 'Review',
          goal: 'Adversarial audit',
          tasks: ['reviewer']
        }
      ]
    }
    const members = [
      makeMember({ name: 'author-worker', phase: 'stopped' }),
      makeMember({ name: 'author-panel', phase: 'working' }),
      makeMember({ name: 'reviewer', phase: 'waiting' })
    ]

    const summary = computePhaseProgress(plan, members)
    assert.equal(summary.totalThreads, 2)
    assert.equal(summary.activeThreads, 1)
    assert.equal(summary.completedThreads, 0)
    assert.equal(summary.threads[0].status, 'active')
    assert.equal(summary.threads[0].doneCount, 1)
    assert.equal(summary.threads[0].workingCount, 1)
    assert.equal(summary.threads[0].percent, 50)
    assert.equal(summary.threads[1].status, 'waiting')
    assert.equal(summary.threads[1].waitingCount, 1)
  })
})

describe('filterBoardMessages & misc formatters', () => {
  const messages: BoardMessage[] = [
    makeMessage({ seq: 1, agent: 'coordinator', kind: 'brief', text: 'Assign @author-panel' }),
    makeMessage({ seq: 2, agent: 'author-panel', kind: 'done', text: '[done] Implemented panel.ts' }),
    makeMessage({ seq: 3, agent: 'reviewer', kind: 'stall', text: 'Waiting on #2 verification' })
  ]

  test('filters by agent and keyword query including #seq', () => {
    assert.equal(filterBoardMessages(messages, { agent: 'all', query: '' }).length, 3)
    assert.deepEqual(
      filterBoardMessages(messages, { agent: 'author-panel' }).map((m) => m.seq),
      [2]
    )
    assert.deepEqual(
      filterBoardMessages(messages, { query: 'panel.ts' }).map((m) => m.seq),
      [2]
    )
    assert.deepEqual(
      filterBoardMessages(messages, { query: '#3' }).map((m) => m.seq),
      [3]
    )
    assert.deepEqual(
      filterBoardMessages(messages, { agent: 'reviewer', query: 'stall' }).map((m) => m.seq),
      [3]
    )
  })

  test('decodes percent-encoded workspace paths safely', () => {
    assert.equal(decodeWorkspaceBasename('/Users/demo/My%20Project/repo/'), 'repo')
    assert.equal(decodeWorkspaceBasename('/Users/demo/My%20Workspace'), 'My Workspace')
    assert.equal(decodeWorkspaceBasename('/Users/demo/%E0%A4%A'), '%E0%A4%A')
    assert.equal(decodeWorkspaceBasename(null), '—')
  })

  test('formats source badges, token counts, and plain-text export', () => {
    assert.equal(formatSourceBadge('acp'), 'ACP')
    assert.equal(formatSourceBadge('cli'), 'CLI')
    assert.equal(formatSourceBadge('app'), 'APP')
    assert.equal(formatTokenCount(1250, 420), '1.3k in / 420 out')
    assert.equal(formatTokenCount(null, null), '')
    const exported = formatBoardPlainText([messages[0]])
    assert.match(exported, /^\[#1\] coordinator \(brief · /)
  })
})
