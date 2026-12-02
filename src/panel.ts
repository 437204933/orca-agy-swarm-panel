import type {
  BoardMessage,
  MemberTranscriptResponse,
  SwarmDetail,
  SwarmMember,
  SwarmPanelSnapshot,
  SwarmSummaryItem,
  TranscriptStep
} from './protocol'
import {
  classifyMemberPhase,
  computePhaseProgress,
  decodeWorkspaceBasename,
  escapeHtml,
  filterBoardMessages,
  formatBoardPlainText,
  formatModelLabel,
  formatRelativeTime,
  formatSourceBadge,
  formatTokenCount,
  memberSortWeight,
  renderBoardTextHtml,
  safeDecodeUriComponent
} from './panel-format'

type PanelTab = 'overview' | 'members' | 'board'

interface TranscriptCacheEntry {
  swarmId: string
  memberName: string
  loading: boolean
  data: MemberTranscriptResponse | null
  error: string | null
  lastFetchedUpdatedAtMs: number
}

interface PanelUiState {
  snapshot: SwarmPanelSnapshot | null
  initialLoading: boolean
  refreshing: boolean
  error: string | null
  activeTab: PanelTab
  filterAgent: string
  searchQuery: string
  autoScroll: boolean
  expandedMember: string | null
  copiedFeedback: boolean
  lastRenderedSwarmId: string | null
  lastRenderedBoardTailSeq: number
  lastSelectorSignature: string
  lastChipsSignature: string
  transcripts: Map<string, TranscriptCacheEntry>
}

interface PanelDomRefs {
  root: HTMLElement
  header: HTMLElement
  statusPill: HTMLElement
  sourceBadge: HTMLElement
  titleEl: HTMLElement
  refreshBtn: HTMLButtonElement
  selectorRow: HTMLElement
  swarmSelect: HTMLSelectElement
  returnLiveBtn: HTMLButtonElement
  tabsBar: HTMLElement
  tabOverviewBtn: HTMLButtonElement
  tabMembersBtn: HTMLButtonElement
  tabBoardBtn: HTMLButtonElement
  main: HTMLElement
  bannerHost: HTMLElement
  loadingView: HTMLElement
  errorView: HTMLElement
  emptyView: HTMLElement
  overviewView: HTMLElement
  membersView: HTMLElement
  boardView: HTMLElement
  boardControls: HTMLElement
  boardSearchInput: HTMLInputElement
  boardAutoScrollBtn: HTMLButtonElement
  boardCopyBtn: HTMLButtonElement
  boardChips: HTMLElement
  boardList: HTMLElement
}

const SVG_REFRESH =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 3.5v3.25h-3.25"/><path d="M2.5 12.5V9.25h3.25"/><path d="M3.3 6.2a5 5 0 0 1 8.5-1.7l1.7 1.7"/><path d="M12.7 9.8a5 5 0 0 1-8.5 1.7L2.5 9.8"/></svg>'

const SVG_COPY =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v6.5a1 1 0 0 0 1 1h.5"/></svg>'

const SVG_SWARM =
  '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="6.5" r="2.5"/><circle cx="5.5" cy="17.5" r="2.5"/><circle cx="18.5" cy="17.5" r="2.5"/><path d="M10.4 8.5 7.1 15.5"/><path d="M13.6 8.5l3.3 7"/><path d="M8 17.5h8"/></svg>'

const PANEL_STYLES = `
:root {
  color-scheme: dark;
  --agy-success-bg: color-mix(in srgb, #22c55e 16%, transparent);
  --agy-success-fg: #4ade80;
  --agy-success-border: color-mix(in srgb, #22c55e 34%, transparent);
  --agy-warn-bg: color-mix(in srgb, #f59e0b 16%, transparent);
  --agy-warn-fg: #fbbf24;
  --agy-warn-border: color-mix(in srgb, #f59e0b 34%, transparent);
  --agy-info-bg: color-mix(in srgb, #3b82f6 16%, transparent);
  --agy-info-fg: #60a5fa;
  --agy-info-border: color-mix(in srgb, #3b82f6 34%, transparent);
  --agy-danger-bg: color-mix(in srgb, var(--orca-destructive, #ef4444) 16%, transparent);
  --agy-danger-fg: var(--orca-destructive, #f87171);
  --agy-danger-border: color-mix(in srgb, var(--orca-destructive, #ef4444) 36%, transparent);
}

html.light,
html[data-theme="light"] {
  color-scheme: light;
  --agy-success-bg: color-mix(in srgb, #16a34a 12%, transparent);
  --agy-success-fg: #15803d;
  --agy-success-border: color-mix(in srgb, #16a34a 28%, transparent);
  --agy-warn-bg: color-mix(in srgb, #d97706 12%, transparent);
  --agy-warn-fg: #b45309;
  --agy-warn-border: color-mix(in srgb, #d97706 28%, transparent);
  --agy-info-bg: color-mix(in srgb, #2563eb 12%, transparent);
  --agy-info-fg: #1d4ed8;
  --agy-info-border: color-mix(in srgb, #2563eb 28%, transparent);
  --agy-danger-bg: color-mix(in srgb, var(--orca-destructive, #dc2626) 12%, transparent);
  --agy-danger-fg: var(--orca-destructive, #dc2626);
  --agy-danger-border: color-mix(in srgb, var(--orca-destructive, #dc2626) 28%, transparent);
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow-x: hidden;
  background: var(--orca-background, #111318);
  color: var(--orca-foreground, #e5e7eb);
  font-family: var(--orca-font-sans, system-ui, -apple-system, BlinkMacSystemFont, sans-serif);
  font-size: 12px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}

button, input, select {
  font: inherit;
  color: inherit;
}

button {
  cursor: pointer;
}

.panel-shell {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100vh;
  min-width: 0;
  max-width: 100%;
  overflow-x: hidden;
}

.panel-header {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px 6px;
  background: var(--orca-background, #111318);
  border-bottom: 1px solid var(--orca-border, rgba(128, 128, 128, 0.2));
}

.header-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.02em;
  flex-shrink: 0;
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.25));
  background: var(--orca-secondary, rgba(128, 128, 128, 0.14));
  color: var(--orca-secondary-foreground, var(--orca-foreground));
}

.status-pill.is-live {
  background: var(--agy-success-bg);
  color: var(--agy-success-fg);
  border-color: var(--agy-success-border);
}

.status-pill .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.status-pill.is-live .dot {
  animation: pulse-dot 1.8s ease-in-out infinite;
}

.source-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  flex-shrink: 0;
  background: var(--orca-muted, rgba(128, 128, 128, 0.16));
  color: var(--orca-muted-foreground, #9ca3af);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.2));
}

.header-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  min-width: 24px;
  padding: 0 6px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.24));
  background: var(--orca-card, transparent);
  color: var(--orca-foreground);
  flex-shrink: 0;
  transition: background 120ms ease, border-color 120ms ease;
}

.icon-btn:hover:not(:disabled) {
  background: var(--orca-accent, rgba(128, 128, 128, 0.18));
  color: var(--orca-accent-foreground, var(--orca-foreground));
}

.icon-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.icon-btn.is-spinning svg {
  animation: spin 0.9s linear infinite;
}

.selector-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.swarm-select {
  flex: 1;
  min-width: 0;
  width: 100%;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.25));
  background: var(--orca-input, var(--orca-card, rgba(128, 128, 128, 0.1)));
  color: var(--orca-foreground);
  font-size: 11.5px;
  text-overflow: ellipsis;
}

.swarm-select:focus {
  outline: 1px solid var(--orca-primary, #3b82f6);
  outline-offset: -1px;
}

.pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.25));
  background: var(--orca-secondary, rgba(128, 128, 128, 0.15));
  color: var(--orca-secondary-foreground, var(--orca-foreground));
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.pill-btn:hover {
  background: var(--orca-accent, rgba(128, 128, 128, 0.24));
  color: var(--orca-accent-foreground, var(--orca-foreground));
}

.pill-btn.is-primary {
  background: var(--orca-primary, #3b82f6);
  color: var(--orca-primary-foreground, #ffffff);
  border-color: transparent;
}

.tabs-bar {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: var(--orca-radius, 6px);
  background: var(--orca-muted, rgba(128, 128, 128, 0.14));
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.18));
}

.tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  padding: 0 4px;
  border: none;
  border-radius: calc(var(--orca-radius, 6px) - 2px);
  background: transparent;
  color: var(--orca-muted-foreground, #9ca3af);
  font-size: 11px;
  font-weight: 500;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tab-btn:hover {
  color: var(--orca-foreground);
}

.tab-btn.is-active {
  background: var(--orca-card, var(--orca-background));
  color: var(--orca-card-foreground, var(--orca-foreground));
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}

.tab-count {
  font-size: 10px;
  opacity: 0.78;
  font-variant-numeric: tabular-nums;
}

.panel-main {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.is-hidden {
  display: none !important;
}

.card {
  background: var(--orca-card, rgba(128, 128, 128, 0.08));
  color: var(--orca-card-foreground, var(--orca-foreground));
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.22));
  border-radius: var(--orca-radius, 6px);
  padding: 9px 10px;
  min-width: 0;
}

.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--orca-muted-foreground, #9ca3af);
  margin: 0 0 6px;
}

.banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--orca-radius, 6px);
  font-size: 11.5px;
  min-width: 0;
}

.banner.is-error {
  background: var(--agy-danger-bg);
  color: var(--agy-danger-fg);
  border: 1px solid var(--agy-danger-border);
}

.banner.is-warn {
  background: var(--agy-warn-bg);
  color: var(--agy-warn-fg);
  border: 1px solid var(--agy-warn-border);
}

.banner-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
  overflow-wrap: anywhere;
}

/* Loading Skeleton */
.skeleton-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.skeleton-block {
  border-radius: var(--orca-radius, 6px);
  background: linear-gradient(
    90deg,
    var(--orca-muted, rgba(128, 128, 128, 0.14)) 25%,
    var(--orca-accent, rgba(128, 128, 128, 0.24)) 50%,
    var(--orca-muted, rgba(128, 128, 128, 0.14)) 75%
  );
  background-size: 200% 100%;
  animation: shimmer 1.4s ease-in-out infinite;
}

.skeleton-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

/* Empty & Error Full States */
.state-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
  padding: 20px 14px;
}

.state-icon {
  color: var(--orca-muted-foreground, #9ca3af);
  opacity: 0.8;
}

.state-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.state-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--orca-muted-foreground, #9ca3af);
  word-break: break-word;
  overflow-wrap: anywhere;
}

.recent-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.recent-item {
  width: 100%;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.22));
  background: var(--orca-card, rgba(128, 128, 128, 0.08));
  transition: border-color 120ms ease, background 120ms ease;
}

.recent-item:hover {
  border-color: var(--orca-primary, #3b82f6);
  background: var(--orca-accent, rgba(128, 128, 128, 0.14));
}

.recent-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.recent-title {
  flex: 1;
  min-width: 0;
  font-weight: 600;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.recent-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
  color: var(--orca-muted-foreground, #9ca3af);
}

/* Overview */
.view-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.goal-title {
  margin: 0 0 3px;
  font-size: 13px;
  font-weight: 600;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.goal-line {
  margin: 0;
  font-size: 11.5px;
  color: var(--orca-muted-foreground, #9ca3af);
  word-break: break-word;
  overflow-wrap: anywhere;
}

.metrics-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

@media (min-width: 420px) {
  .metrics-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

.metric-pill {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 7px 9px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.2));
  background: var(--orca-card, rgba(128, 128, 128, 0.08));
  min-width: 0;
}

.metric-value {
  font-size: 16px;
  font-weight: 700;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}

.metric-value.is-working {
  color: var(--agy-success-fg);
}

.metric-value.is-waiting {
  color: var(--agy-warn-fg);
}

.metric-label {
  font-size: 10.5px;
  color: var(--orca-muted-foreground, #9ca3af);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.thread-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.thread-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.thread-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.thread-title {
  font-weight: 600;
  font-size: 12px;
  min-width: 0;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.progress-track {
  height: 4px;
  border-radius: 999px;
  background: var(--orca-muted, rgba(128, 128, 128, 0.2));
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--orca-primary, #3b82f6);
  transition: width 200ms ease;
}

.progress-fill.is-done {
  background: var(--agy-success-fg);
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.member-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.24));
  background: var(--orca-secondary, rgba(128, 128, 128, 0.14));
  color: var(--orca-secondary-foreground, var(--orca-foreground));
  max-width: 100%;
}

.member-chip:hover {
  border-color: var(--orca-primary, #3b82f6);
}

.phase-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--orca-muted-foreground, #9ca3af);
}

.phase-dot.is-working {
  background: var(--agy-success-fg);
  box-shadow: 0 0 0 2px var(--agy-success-bg);
}

.phase-dot.is-waiting {
  background: var(--agy-warn-fg);
}

.phase-dot.is-done {
  background: var(--orca-muted-foreground, #9ca3af);
  opacity: 0.7;
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.22));
  background: var(--orca-muted, rgba(128, 128, 128, 0.15));
  color: var(--orca-muted-foreground, #9ca3af);
  flex-shrink: 0;
  white-space: nowrap;
}

.badge.is-success {
  background: var(--agy-success-bg);
  color: var(--agy-success-fg);
  border-color: var(--agy-success-border);
}

.badge.is-warn {
  background: var(--agy-warn-bg);
  color: var(--agy-warn-fg);
  border-color: var(--agy-warn-border);
}

.badge.is-info {
  background: var(--agy-info-bg);
  color: var(--agy-info-fg);
  border-color: var(--agy-info-border);
}

.badge.is-danger {
  background: var(--agy-danger-bg);
  color: var(--agy-danger-fg);
  border-color: var(--agy-danger-border);
}

.link-btn {
  border: none;
  background: none;
  padding: 0;
  color: var(--orca-primary, #60a5fa);
  font-size: 11px;
  font-weight: 500;
}

.link-btn:hover {
  text-decoration: underline;
}

/* Members */
.member-card {
  padding: 0;
  overflow: hidden;
}

.member-toggle {
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.member-toggle:hover {
  background: var(--orca-accent, rgba(128, 128, 128, 0.08));
}

.member-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  width: 100%;
}

.member-name {
  font-weight: 600;
  font-size: 12px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.member-chevron {
  margin-left: auto;
  font-size: 11px;
  color: var(--orca-muted-foreground, #9ca3af);
  flex-shrink: 0;
}

.member-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  color: var(--orca-muted-foreground, #9ca3af);
  min-width: 0;
}

.mono-tag {
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--orca-muted, rgba(128, 128, 128, 0.14));
  color: var(--orca-foreground);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.transcript-drawer {
  border-top: 1px solid var(--orca-border, rgba(128, 128, 128, 0.2));
  background: var(--orca-background, #0d0f13);
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.transcript-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.transcript-title {
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--orca-muted-foreground, #9ca3af);
}

.transcript-steps {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
  padding-right: 2px;
}

.step-item {
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.18));
  background: var(--orca-card, rgba(128, 128, 128, 0.06));
  border-radius: calc(var(--orca-radius, 6px) - 1px);
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.step-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  font-size: 10px;
  color: var(--orca-muted-foreground, #9ca3af);
}

.step-summary {
  font-size: 11.5px;
  word-break: break-word;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.step-thinking {
  font-size: 10.5px;
  color: var(--orca-muted-foreground, #9ca3af);
  border-left: 2px solid var(--orca-border, rgba(128, 128, 128, 0.3));
  padding-left: 6px;
  word-break: break-word;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

/* Board */
.board-controls {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.22));
  background: var(--orca-card, rgba(128, 128, 128, 0.08));
}

.board-search-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.search-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.25));
  background: var(--orca-input, var(--orca-background));
  color: var(--orca-foreground);
  font-size: 11.5px;
}

.search-input:focus {
  outline: 1px solid var(--orca-primary, #3b82f6);
  outline-offset: -1px;
}

.toggle-btn {
  height: 26px;
  padding: 0 7px;
  border-radius: var(--orca-radius, 6px);
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.25));
  background: transparent;
  color: var(--orca-muted-foreground, #9ca3af);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.toggle-btn[aria-pressed="true"] {
  background: var(--agy-info-bg);
  color: var(--agy-info-fg);
  border-color: var(--agy-info-border);
}

.filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.filter-chip {
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.22));
  background: transparent;
  color: var(--orca-muted-foreground, #9ca3af);
  font-size: 10.5px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.filter-chip:hover {
  color: var(--orca-foreground);
}

.filter-chip.is-active {
  background: var(--orca-primary, #3b82f6);
  color: var(--orca-primary-foreground, #ffffff);
  border-color: transparent;
  font-weight: 600;
}

.board-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}

.msg-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color 200ms ease;
}

.msg-card.is-flash {
  border-color: var(--orca-primary, #3b82f6);
}

.msg-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
}

.msg-seq {
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--orca-muted-foreground, #9ca3af);
}

.msg-agent {
  font-weight: 600;
  font-size: 11.5px;
  color: var(--orca-foreground);
  word-break: break-word;
}

.msg-time {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--orca-muted-foreground, #9ca3af);
  white-space: nowrap;
}

.msg-body {
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.tok-mention {
  display: inline;
  padding: 0 3px;
  border-radius: 3px;
  background: var(--agy-info-bg);
  color: var(--agy-info-fg);
  font-weight: 600;
}

.tok-seq {
  display: inline;
  padding: 0 3px;
  border-radius: 3px;
  background: var(--orca-muted, rgba(128, 128, 128, 0.18));
  color: var(--orca-foreground);
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  cursor: pointer;
}

.tok-seq:hover {
  text-decoration: underline;
}

.tok-code {
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--orca-muted, rgba(128, 128, 128, 0.18));
  border: 1px solid var(--orca-border, rgba(128, 128, 128, 0.18));
}

.muted-note {
  font-size: 11px;
  color: var(--orca-muted-foreground, #9ca3af);
}

@keyframes pulse-dot {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
`

function applyTheme(colorScheme: 'light' | 'dark'): void {
  const root = document.documentElement
  root.classList.remove('light', 'dark')
  root.classList.add(colorScheme)
  root.dataset.theme = colorScheme
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) {
    return err.message
  }
  if (typeof err === 'string' && err) {
    return err
  }
  return 'Request failed'
}

function transcriptKey(swarmId: string, memberName: string): string {
  return `${swarmId}::${memberName}`
}

function kindBadgeClass(kind: BoardMessage['kind']): string {
  switch (kind) {
    case 'done':
      return 'is-success'
    case 'brief':
      return 'is-info'
    case 'stall':
      return 'is-warn'
    case 'escalate':
      return 'is-danger'
    default:
      return ''
  }
}

function threadStatusBadge(status: 'active' | 'waiting' | 'done' | 'pending'): {
  label: string
  cls: string
} {
  switch (status) {
    case 'active':
      return { label: 'Active', cls: 'is-success' }
    case 'done':
      return { label: 'Done', cls: 'is-info' }
    case 'waiting':
      return { label: 'Waiting', cls: 'is-warn' }
    case 'pending':
      return { label: 'Pending', cls: '' }
  }
}

function buildShellDom(): PanelDomRefs {
  const styleEl = document.createElement('style')
  styleEl.textContent = PANEL_STYLES
  document.head.appendChild(styleEl)

  document.body.innerHTML = ''

  const root = document.createElement('div')
  root.className = 'panel-shell'

  root.innerHTML = `
    <header class="panel-header">
      <div class="header-top">
        <span class="status-pill" data-ref="statusPill"><span class="dot"></span><span data-ref="statusText">Loading</span></span>
        <span class="source-badge is-hidden" data-ref="sourceBadge"></span>
        <div class="header-title" data-ref="titleEl">AgY Swarm</div>
        <button type="button" class="icon-btn" data-ref="refreshBtn" title="Refresh Swarm state" aria-label="Refresh">${SVG_REFRESH}</button>
      </div>
      <div class="selector-row is-hidden" data-ref="selectorRow">
        <select class="swarm-select" data-ref="swarmSelect" aria-label="Select Swarm"></select>
        <button type="button" class="pill-btn is-hidden" data-ref="returnLiveBtn" title="Return to active workspace Swarm">Auto</button>
      </div>
      <nav class="tabs-bar is-hidden" data-ref="tabsBar" role="tablist" aria-label="Swarm views">
        <button type="button" class="tab-btn is-active" role="tab" data-tab="overview">Overview</button>
        <button type="button" class="tab-btn" role="tab" data-tab="members">Members</button>
        <button type="button" class="tab-btn" role="tab" data-tab="board">Board</button>
      </nav>
    </header>
    <main class="panel-main" data-ref="main">
      <div data-ref="bannerHost"></div>
      <section class="skeleton-stack" data-ref="loadingView" aria-label="Loading Swarm">
        <div class="skeleton-block" style="height: 58px;"></div>
        <div class="skeleton-grid">
          <div class="skeleton-block" style="height: 48px;"></div>
          <div class="skeleton-block" style="height: 48px;"></div>
          <div class="skeleton-block" style="height: 48px;"></div>
          <div class="skeleton-block" style="height: 48px;"></div>
        </div>
        <div class="skeleton-block" style="height: 92px;"></div>
        <div class="skeleton-block" style="height: 92px;"></div>
      </section>
      <section class="is-hidden" data-ref="errorView"></section>
      <section class="is-hidden view-stack" data-ref="emptyView"></section>
      <section class="is-hidden view-stack" data-ref="overviewView"></section>
      <section class="is-hidden view-stack" data-ref="membersView"></section>
      <section class="is-hidden view-stack" data-ref="boardView">
        <div class="board-controls" data-ref="boardControls">
          <div class="board-search-row">
            <input type="search" class="search-input" data-ref="boardSearchInput" placeholder="Search board messages or #seq..." aria-label="Search board messages" />
            <button type="button" class="toggle-btn" data-ref="boardAutoScrollBtn" aria-pressed="true" title="Auto-scroll on new messages">Auto-scroll</button>
            <button type="button" class="icon-btn" data-ref="boardCopyBtn" title="Copy visible board messages" aria-label="Copy board messages">${SVG_COPY}<span>Copy</span></button>
          </div>
          <div class="filter-chips" data-ref="boardChips"></div>
        </div>
        <div class="board-list" data-ref="boardList"></div>
      </section>
    </main>
  `

  document.body.appendChild(root)

  const requireEl = (selector: string): HTMLElement => {
    const el = root.querySelector(selector)
    if (!(el instanceof HTMLElement)) {
      throw new Error(`Missing panel element: ${selector}`)
    }
    return el
  }

  const requireBtn = (selector: string): HTMLButtonElement => {
    const el = root.querySelector(selector)
    if (!(el instanceof HTMLButtonElement)) {
      throw new Error(`Missing panel button: ${selector}`)
    }
    return el
  }

  const requireSelect = (selector: string): HTMLSelectElement => {
    const el = root.querySelector(selector)
    if (!(el instanceof HTMLSelectElement)) {
      throw new Error(`Missing panel select: ${selector}`)
    }
    return el
  }

  const requireInput = (selector: string): HTMLInputElement => {
    const el = root.querySelector(selector)
    if (!(el instanceof HTMLInputElement)) {
      throw new Error(`Missing panel input: ${selector}`)
    }
    return el
  }

  return {
    root,
    header: requireEl('.panel-header'),
    statusPill: requireEl('[data-ref="statusPill"]'),
    sourceBadge: requireEl('[data-ref="sourceBadge"]'),
    titleEl: requireEl('[data-ref="titleEl"]'),
    refreshBtn: requireBtn('[data-ref="refreshBtn"]'),
    selectorRow: requireEl('[data-ref="selectorRow"]'),
    swarmSelect: requireSelect('[data-ref="swarmSelect"]'),
    returnLiveBtn: requireBtn('[data-ref="returnLiveBtn"]'),
    tabsBar: requireEl('[data-ref="tabsBar"]'),
    tabOverviewBtn: requireBtn('[data-tab="overview"]'),
    tabMembersBtn: requireBtn('[data-tab="members"]'),
    tabBoardBtn: requireBtn('[data-tab="board"]'),
    main: requireEl('[data-ref="main"]'),
    bannerHost: requireEl('[data-ref="bannerHost"]'),
    loadingView: requireEl('[data-ref="loadingView"]'),
    errorView: requireEl('[data-ref="errorView"]'),
    emptyView: requireEl('[data-ref="emptyView"]'),
    overviewView: requireEl('[data-ref="overviewView"]'),
    membersView: requireEl('[data-ref="membersView"]'),
    boardView: requireEl('[data-ref="boardView"]'),
    boardControls: requireEl('[data-ref="boardControls"]'),
    boardSearchInput: requireInput('[data-ref="boardSearchInput"]'),
    boardAutoScrollBtn: requireBtn('[data-ref="boardAutoScrollBtn"]'),
    boardCopyBtn: requireBtn('[data-ref="boardCopyBtn"]'),
    boardChips: requireEl('[data-ref="boardChips"]'),
    boardList: requireEl('[data-ref="boardList"]')
  }
}

function initPanel(): void {
  const dom = buildShellDom()
  const state: PanelUiState = {
    snapshot: null,
    initialLoading: true,
    refreshing: false,
    error: null,
    activeTab: 'overview',
    filterAgent: 'all',
    searchQuery: '',
    autoScroll: true,
    expandedMember: null,
    copiedFeedback: false,
    lastRenderedSwarmId: null,
    lastRenderedBoardTailSeq: 0,
    lastSelectorSignature: '',
    lastChipsSignature: '',
    transcripts: new Map()
  }

  const inFlightTranscripts = new Set<string>()
  let copyTimer: ReturnType<typeof setTimeout> | null = null

  if (document.documentElement.classList.contains('light')) {
    applyTheme('light')
  } else {
    applyTheme('dark')
  }

  const setActiveTab = (tab: PanelTab): void => {
    if (state.activeTab === tab) return
    state.activeTab = tab
    render()
  }

  const applySnapshot = (next: SwarmPanelSnapshot, clearError = true): void => {
    const prevSwarmId = state.snapshot?.activeSwarm?.swarmId ?? null
    const nextSwarmId = next.activeSwarm?.swarmId ?? null

    state.snapshot = next
    state.initialLoading = false
    if (clearError) {
      state.error = null
    }

    if (prevSwarmId !== nextSwarmId) {
      state.expandedMember = null
      state.filterAgent = 'all'
      state.lastRenderedBoardTailSeq = 0
    } else if (state.expandedMember && next.activeSwarm) {
      const stillExists = next.activeSwarm.members.some((m) => m.name === state.expandedMember)
      if (!stillExists) {
        state.expandedMember = null
      } else if (next.activeSwarm.isActive) {
        const key = transcriptKey(next.activeSwarm.swarmId, state.expandedMember)
        const existing = state.transcripts.get(key)
        if (existing && existing.lastFetchedUpdatedAtMs < next.activeSwarm.updatedAtMs) {
          void fetchMemberTranscript(next.activeSwarm.swarmId, state.expandedMember, true)
        }
      }
    }

    render()
  }

  const requestState = async (): Promise<void> => {
    state.refreshing = true
    renderHeaderControls()
    try {
      const snap = await orca.plugin.request('swarm.getState')
      applySnapshot(snap)
    } catch (err) {
      state.initialLoading = false
      state.error = getErrorMessage(err)
      render()
    } finally {
      state.refreshing = false
      renderHeaderControls()
    }
  }

  const requestRefresh = async (): Promise<void> => {
    state.refreshing = true
    renderHeaderControls()
    try {
      const snap = state.snapshot
        ? await orca.plugin.request('swarm.refresh')
        : await orca.plugin.request('swarm.getState')
      applySnapshot(snap)
    } catch (err) {
      state.initialLoading = false
      state.error = getErrorMessage(err)
      render()
    } finally {
      state.refreshing = false
      renderHeaderControls()
    }
  }

  const requestSelectSwarm = async (swarmId: string | null): Promise<void> => {
    state.refreshing = true
    renderHeaderControls()
    try {
      const snap = await orca.plugin.request('swarm.select', { swarmId })
      applySnapshot(snap)
    } catch (err) {
      state.error = getErrorMessage(err)
      render()
    } finally {
      state.refreshing = false
      renderHeaderControls()
    }
  }

  const fetchMemberTranscript = async (
    swarmId: string,
    memberName: string,
    silent = false
  ): Promise<void> => {
    const key = transcriptKey(swarmId, memberName)
    if (inFlightTranscripts.has(key)) {
      return
    }
    inFlightTranscripts.add(key)

    const prev = state.transcripts.get(key)
    const entry: TranscriptCacheEntry = {
      swarmId,
      memberName,
      loading: silent && prev?.data ? false : true,
      data: prev?.data ?? null,
      error: silent ? prev?.error ?? null : null,
      lastFetchedUpdatedAtMs: prev?.lastFetchedUpdatedAtMs ?? 0
    }
    state.transcripts.set(key, entry)
    if (!silent) {
      renderMembers()
    }

    try {
      const res = await orca.plugin.request('swarm.getMemberTranscript', {
        swarmId,
        memberName,
        limit: 40
      })
      const activeUpdatedAt = state.snapshot?.activeSwarm?.swarmId === swarmId
        ? state.snapshot.activeSwarm.updatedAtMs
        : Date.now()
      state.transcripts.set(key, {
        swarmId,
        memberName,
        loading: false,
        data: res,
        error: res.error,
        lastFetchedUpdatedAtMs: activeUpdatedAt
      })
    } catch (err) {
      state.transcripts.set(key, {
        swarmId,
        memberName,
        loading: false,
        data: prev?.data ?? null,
        error: getErrorMessage(err),
        lastFetchedUpdatedAtMs: prev?.lastFetchedUpdatedAtMs ?? 0
      })
    } finally {
      inFlightTranscripts.delete(key)
      if (state.activeTab === 'members' && state.expandedMember === memberName) {
        renderMembers()
      }
    }
  }

  const toggleMemberExpand = (memberName: string): void => {
    const swarm = state.snapshot?.activeSwarm
    if (!swarm) return

    if (state.expandedMember === memberName) {
      state.expandedMember = null
      renderMembers()
      return
    }

    state.expandedMember = memberName
    const key = transcriptKey(swarm.swarmId, memberName)
    const cached = state.transcripts.get(key)
    renderMembers()
    if (!cached || (!cached.loading && (!cached.data || swarm.isActive))) {
      void fetchMemberTranscript(swarm.swarmId, memberName, Boolean(cached?.data))
    }
  }

  const jumpToMember = (memberName: string): void => {
    const swarm = state.snapshot?.activeSwarm
    if (!swarm) return
    state.activeTab = 'members'
    state.expandedMember = memberName
    render()
    const key = transcriptKey(swarm.swarmId, memberName)
    const cached = state.transcripts.get(key)
    if (!cached || (!cached.loading && !cached.data)) {
      void fetchMemberTranscript(swarm.swarmId, memberName, false)
    }
  }

  const copyVisibleBoard = async (): Promise<void> => {
    const swarm = state.snapshot?.activeSwarm
    if (!swarm) return
    const filtered = filterBoardMessages(swarm.messages, {
      agent: state.filterAgent,
      query: state.searchQuery
    })
    const text = formatBoardPlainText(filtered)
    if (!text) return

    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
      } else {
        const helper = document.createElement('textarea')
        helper.value = text
        helper.style.position = 'fixed'
        helper.style.opacity = '0'
        document.body.appendChild(helper)
        helper.select()
        document.execCommand('copy')
        helper.remove()
      }
      state.copiedFeedback = true
      renderBoardControls()
      if (copyTimer) clearTimeout(copyTimer)
      copyTimer = setTimeout(() => {
        state.copiedFeedback = false
        renderBoardControls()
      }, 1500)
    } catch {
      // Clipboard may be restricted in non-focused frames; fail silently.
    }
  }

  // Wire static shell events once
  dom.refreshBtn.addEventListener('click', () => {
    void requestRefresh()
  })

  dom.swarmSelect.addEventListener('change', () => {
    const val = dom.swarmSelect.value
    void requestSelectSwarm(val ? val : null)
  })

  dom.returnLiveBtn.addEventListener('click', () => {
    void requestSelectSwarm(null)
  })

  dom.tabOverviewBtn.addEventListener('click', () => setActiveTab('overview'))
  dom.tabMembersBtn.addEventListener('click', () => setActiveTab('members'))
  dom.tabBoardBtn.addEventListener('click', () => setActiveTab('board'))

  dom.boardSearchInput.addEventListener('input', () => {
    state.searchQuery = dom.boardSearchInput.value
    renderBoardMessages(false)
  })

  dom.boardAutoScrollBtn.addEventListener('click', () => {
    state.autoScroll = !state.autoScroll
    renderBoardControls()
    if (state.autoScroll) {
      dom.main.scrollTop = dom.main.scrollHeight
    }
  })

  dom.boardCopyBtn.addEventListener('click', () => {
    void copyVisibleBoard()
  })

  dom.boardChips.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const btn = target.closest('[data-agent-filter]')
    if (!(btn instanceof HTMLElement)) return
    const agent = btn.dataset.agentFilter
    if (!agent) return
    state.filterAgent = agent
    renderBoardChips()
    renderBoardMessages(false)
  })

  dom.boardList.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const seqEl = target.closest('.tok-seq')
    if (!(seqEl instanceof HTMLElement)) return
    const seq = seqEl.dataset.seq
    if (!seq) return
    const card = dom.boardList.querySelector(`[data-msg-seq="${seq}"]`)
    if (card instanceof HTMLElement) {
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      card.classList.add('is-flash')
      setTimeout(() => card.classList.remove('is-flash'), 900)
    }
  })

  dom.emptyView.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const item = target.closest('[data-select-swarm]')
    if (item instanceof HTMLElement && item.dataset.selectSwarm) {
      void requestSelectSwarm(item.dataset.selectSwarm)
      return
    }
    const retry = target.closest('[data-action="refresh"]')
    if (retry instanceof HTMLElement) {
      void requestRefresh()
    }
  })

  dom.errorView.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    if (target.closest('[data-action="retry"]')) {
      void requestRefresh()
    }
  })

  dom.bannerHost.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    if (target.closest('[data-action="retry"]')) {
      void requestRefresh()
    }
  })

  dom.overviewView.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const memberBtn = target.closest('[data-jump-member]')
    if (memberBtn instanceof HTMLElement && memberBtn.dataset.jumpMember) {
      jumpToMember(memberBtn.dataset.jumpMember)
      return
    }
    if (target.closest('[data-action="goto-board"]')) {
      setActiveTab('board')
    }
  })

  dom.membersView.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const refreshBtn = target.closest('[data-refresh-transcript]')
    if (refreshBtn instanceof HTMLElement && refreshBtn.dataset.refreshTranscript) {
      const swarmId = state.snapshot?.activeSwarm?.swarmId
      if (swarmId) {
        void fetchMemberTranscript(swarmId, refreshBtn.dataset.refreshTranscript, false)
      }
      return
    }
    const toggleBtn = target.closest('[data-toggle-member]')
    if (toggleBtn instanceof HTMLElement && toggleBtn.dataset.toggleMember) {
      toggleMemberExpand(toggleBtn.dataset.toggleMember)
    }
  })

  function renderHeaderControls(): void {
    dom.refreshBtn.disabled = state.refreshing
    dom.refreshBtn.classList.toggle('is-spinning', state.refreshing)

    const snap = state.snapshot
    const active = snap?.activeSwarm ?? null
    const statusTextEl = dom.statusPill.querySelector('[data-ref="statusText"]')

    if (state.initialLoading && !snap) {
      dom.statusPill.classList.remove('is-live')
      if (statusTextEl) statusTextEl.textContent = 'Loading'
      dom.sourceBadge.classList.add('is-hidden')
      dom.titleEl.textContent = 'AgY Swarm'
      dom.selectorRow.classList.add('is-hidden')
      dom.tabsBar.classList.add('is-hidden')
      return
    }

    if (!snap) {
      dom.statusPill.classList.remove('is-live')
      if (statusTextEl) statusTextEl.textContent = 'Error'
      dom.sourceBadge.classList.add('is-hidden')
      dom.titleEl.textContent = 'AgY Swarm'
      dom.selectorRow.classList.add('is-hidden')
      dom.tabsBar.classList.add('is-hidden')
      return
    }

    const recent = snap.recentSwarms
    const showSelector = recent.length > 0 || active !== null
    dom.selectorRow.classList.toggle('is-hidden', !showSelector)

    if (active) {
      dom.statusPill.classList.toggle('is-live', active.isActive)
      if (statusTextEl) statusTextEl.textContent = active.isActive ? 'Live' : 'Historical'
      dom.sourceBadge.textContent = formatSourceBadge(active.source)
      dom.sourceBadge.classList.remove('is-hidden')
      dom.titleEl.textContent = active.title || active.swarmId
      dom.titleEl.title = active.title || active.swarmId

      const showReturnLive =
        snap.selectionMode === 'manual' &&
        Boolean(snap.activeSwarmId) &&
        snap.activeSwarmId !== active.swarmId
      dom.returnLiveBtn.classList.toggle('is-hidden', !showReturnLive)

      dom.tabsBar.classList.remove('is-hidden')
      dom.tabOverviewBtn.classList.toggle('is-active', state.activeTab === 'overview')
      dom.tabMembersBtn.classList.toggle('is-active', state.activeTab === 'members')
      dom.tabBoardBtn.classList.toggle('is-active', state.activeTab === 'board')

      dom.tabMembersBtn.innerHTML = `Members <span class="tab-count">(${active.members.length})</span>`
      dom.tabBoardBtn.innerHTML = `Board <span class="tab-count">(${active.totalMessageCount})</span>`
    } else {
      dom.statusPill.classList.remove('is-live')
      if (statusTextEl) statusTextEl.textContent = 'Idle'
      dom.sourceBadge.classList.add('is-hidden')
      dom.titleEl.textContent = snap.workspace.displayName
        ? `AgY Swarm · ${snap.workspace.displayName}`
        : 'AgY Swarm'
      dom.titleEl.title = dom.titleEl.textContent
      dom.returnLiveBtn.classList.add('is-hidden')
      dom.tabsBar.classList.add('is-hidden')
    }

    if (showSelector) {
      syncSwarmSelector(snap)
    }
  }

  function syncSwarmSelector(snap: SwarmPanelSnapshot): void {
    const selectedValue = snap.selectionMode === 'manual' ? snap.selectedSwarmId ?? '' : ''
    const items: SwarmSummaryItem[] = [...snap.recentSwarms]

    if (snap.activeSwarm && !items.some((item) => item.swarmId === snap.activeSwarm?.swarmId)) {
      const active = snap.activeSwarm
      items.unshift({
        swarmId: active.swarmId,
        title: active.title,
        source: active.source,
        brainRoot: active.brainRoot,
        createdAt: active.createdAt,
        updatedAtMs: active.updatedAtMs,
        isActive: active.isActive,
        matchesWorkspace: active.matchesWorkspace,
        activeWorkerCount: active.members.filter((m) => !m.killed && m.phase === 'working').length,
        totalWorkerCount: active.members.length,
        messageCount: active.totalMessageCount
      })
    }

    const signature = [
      selectedValue,
      snap.selectionMode,
      ...items.map((item) => `${item.swarmId}:${item.title}:${item.isActive ? 1 : 0}:${item.activeWorkerCount}/${item.totalWorkerCount}`)
    ].join('|')

    if (signature === state.lastSelectorSignature) {
      return
    }
    if (document.activeElement === dom.swarmSelect) {
      return
    }
    state.lastSelectorSignature = signature

    dom.swarmSelect.innerHTML = ''
    const autoOpt = document.createElement('option')
    autoOpt.value = ''
    autoOpt.textContent = snap.activeSwarmId
      ? 'Auto (Active Workspace Swarm)'
      : 'Auto (No Active Swarm)'
    dom.swarmSelect.appendChild(autoOpt)

    for (const item of items) {
      const opt = document.createElement('option')
      opt.value = item.swarmId
      const prefix = formatSourceBadge(item.source)
      const stateTag = item.isActive ? 'Live' : 'Past'
      const title = item.title || item.swarmId
      opt.textContent = `[${prefix} · ${stateTag}] ${title} (${item.activeWorkerCount}/${item.totalWorkerCount})`
      dom.swarmSelect.appendChild(opt)
    }

    dom.swarmSelect.value = selectedValue
  }

  function renderBanners(): void {
    const parts: string[] = []
    if (state.error && state.snapshot) {
      parts.push(`
        <div class="banner is-error" role="alert">
          <div class="banner-text">${escapeHtml(state.error)}</div>
          <button type="button" class="pill-btn" data-action="retry">Retry</button>
        </div>
      `)
    }
    const warnings = state.snapshot?.warnings ?? []
    if (warnings.length > 0) {
      parts.push(`
        <div class="banner is-warn">
          <div class="banner-text">${warnings.map((w) => escapeHtml(w)).join(' · ')}</div>
        </div>
      `)
    }
    dom.bannerHost.innerHTML = parts.join('')
  }

  function renderEmpty(snap: SwarmPanelSnapshot): void {
    const wsName = snap.workspace.displayName
      ? ` in “${escapeHtml(snap.workspace.displayName)}”`
      : ''

    const recentHtml = snap.recentSwarms.length > 0
      ? `
        <div>
          <div class="section-heading"><span>Recent Swarms (${snap.recentSwarms.length})</span></div>
          <div class="recent-list">
            ${snap.recentSwarms
              .map((item) => {
                const title = item.title || item.swarmId
                const statusBadge = item.isActive
                  ? '<span class="badge is-success">Live</span>'
                  : '<span class="badge">Past</span>'
                const wsBadge = item.matchesWorkspace
                  ? '<span class="badge is-info">Workspace</span>'
                  : ''
                return `
                  <button type="button" class="recent-item" data-select-swarm="${escapeHtml(item.swarmId)}">
                    <div class="recent-row">
                      <span class="source-badge">${escapeHtml(formatSourceBadge(item.source))}</span>
                      <span class="recent-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
                      ${statusBadge}
                    </div>
                    <div class="recent-meta">
                      <span>${item.activeWorkerCount}/${item.totalWorkerCount} active</span>
                      <span>·</span>
                      <span>${item.messageCount} msgs</span>
                      <span>·</span>
                      <span>${escapeHtml(formatRelativeTime(item.updatedAtMs))}</span>
                      ${wsBadge}
                    </div>
                  </button>
                `
              })
              .join('')}
          </div>
        </div>
      `
      : '<div class="muted-note" style="text-align:center;">No historical AgY Swarms discovered yet.</div>'

    dom.emptyView.innerHTML = `
      <div class="card state-card">
        <div class="state-icon">${SVG_SWARM}</div>
        <h2 class="state-title">No Active AgY Swarm</h2>
        <p class="state-desc">No running AgY Swarm was matched${wsName}. Start one with <code>/swarm</code> or pick a recent Swarm below.</p>
        <button type="button" class="pill-btn" data-action="refresh">Refresh</button>
      </div>
      ${recentHtml}
    `
  }

  function renderErrorState(message: string): void {
    dom.errorView.innerHTML = `
      <div class="card state-card" role="alert">
        <h2 class="state-title">Unable to Load Swarm</h2>
        <p class="state-desc">${escapeHtml(message)}</p>
        <button type="button" class="pill-btn is-primary" data-action="retry">Retry</button>
      </div>
    `
  }

  function renderOverview(swarm: SwarmDetail): void {
    const progress = computePhaseProgress(swarm.plan, swarm.members)
    const goalTitle = swarm.plan?.goalTitle || swarm.title || swarm.swarmId
    const goalLine = swarm.plan?.goalLine || ''

    const goalHtml = `
      <div class="card">
        <div class="section-heading">
          <span>Goal</span>
          <span>${escapeHtml(formatRelativeTime(swarm.updatedAtMs))}</span>
        </div>
        <h3 class="goal-title">${escapeHtml(goalTitle)}</h3>
        ${goalLine ? `<p class="goal-line">${escapeHtml(goalLine)}</p>` : ''}
      </div>
    `

    const metricsHtml = `
      <div class="metrics-grid">
        <div class="metric-pill">
          <div class="metric-value is-working">${progress.workingMembers}</div>
          <div class="metric-label">Working</div>
        </div>
        <div class="metric-pill">
          <div class="metric-value is-waiting">${progress.waitingMembers}</div>
          <div class="metric-label">Waiting</div>
        </div>
        <div class="metric-pill">
          <div class="metric-value">${progress.doneMembers}</div>
          <div class="metric-label">Done / Killed</div>
        </div>
        <div class="metric-pill">
          <div class="metric-value">${swarm.totalMessageCount}</div>
          <div class="metric-label">Messages</div>
        </div>
      </div>
    `

    const threadsHtml =
      progress.threads.length > 0
        ? `
          <div>
            <div class="section-heading">
              <span>Phases &amp; Threads</span>
              <span>${progress.completedThreads}/${progress.totalThreads} done</span>
            </div>
            <div class="thread-list">
              ${progress.threads
                .map((thread) => {
                  const status = threadStatusBadge(thread.status)
                  const chips = thread.members
                    .map((member) => {
                      const phaseCls = `is-${classifyMemberPhase(member)}`
                      return `
                        <button type="button" class="member-chip" data-jump-member="${escapeHtml(member.name)}" title="Open ${escapeHtml(member.name)} transcript">
                          <span class="phase-dot ${phaseCls}"></span>
                          <span>${escapeHtml(member.name)}</span>
                        </button>
                      `
                    })
                    .join('')
                  return `
                    <div class="card thread-card">
                      <div class="thread-head">
                        <span class="thread-title">${escapeHtml(thread.title || thread.id)}</span>
                        <span class="badge ${status.cls}">${escapeHtml(status.label)} · ${thread.doneCount}/${thread.totalCount}</span>
                      </div>
                      ${thread.goal ? `<p class="goal-line">${escapeHtml(thread.goal)}</p>` : ''}
                      <div class="progress-track">
                        <div class="progress-fill ${thread.status === 'done' ? 'is-done' : ''}" style="width: ${Math.max(0, Math.min(100, thread.percent))}%"></div>
                      </div>
                      ${chips ? `<div class="chip-row">${chips}</div>` : ''}
                    </div>
                  `
                })
                .join('')}
            </div>
          </div>
        `
        : ''

    const narratorHeadline = swarm.narrator?.headline?.trim() ?? ''
    const narratorSummary = swarm.narrator?.summary?.trim() ?? ''
    const narratorUpdated = swarm.narrator?.updatedAt ? formatRelativeTime(swarm.narrator.updatedAt) : ''
    const narratorHtml =
      narratorHeadline || narratorSummary
        ? `
          <div class="card">
            <div class="section-heading">
              <span>Narrator</span>
              ${narratorUpdated ? `<span>${escapeHtml(narratorUpdated)}</span>` : ''}
            </div>
            ${narratorHeadline ? `<div class="goal-title">${escapeHtml(narratorHeadline)}</div>` : ''}
            ${narratorSummary ? `<p class="goal-line">${escapeHtml(narratorSummary)}</p>` : ''}
          </div>
        `
        : ''

    const highlights = swarm.messages.slice(-3).reverse()
    const highlightsHtml = `
      <div>
        <div class="section-heading">
          <span>Latest Board Highlights</span>
          <button type="button" class="link-btn" data-action="goto-board">View all →</button>
        </div>
        ${
          highlights.length > 0
            ? `<div class="board-list">${highlights.map((msg) => renderBoardMessageCard(msg)).join('')}</div>`
            : '<div class="card muted-note">No board messages yet.</div>'
        }
      </div>
    `

    dom.overviewView.innerHTML = `${goalHtml}${metricsHtml}${threadsHtml}${narratorHtml}${highlightsHtml}`
  }

  function renderMembers(): void {
    const swarm = state.snapshot?.activeSwarm
    if (!swarm) {
      dom.membersView.innerHTML = ''
      return
    }

    if (swarm.members.length === 0) {
      dom.membersView.innerHTML = '<div class="card muted-note">No members registered in this Swarm.</div>'
      return
    }

    const prevMainScroll = dom.main.scrollTop
    const existingTranscriptScrolls = new Map<string, number>()
    dom.membersView.querySelectorAll('[data-transcript-scroll]').forEach((el) => {
      if (el instanceof HTMLElement && el.dataset.transcriptScroll) {
        existingTranscriptScrolls.set(el.dataset.transcriptScroll, el.scrollTop)
      }
    })

    const sorted = [...swarm.members].sort((a, b) => {
      const diff = memberSortWeight(a.phase, a.killed, a.role) - memberSortWeight(b.phase, b.killed, b.role)
      return diff !== 0 ? diff : a.name.localeCompare(b.name)
    })

    dom.membersView.innerHTML = sorted
      .map((member) => renderMemberCard(swarm.swarmId, member))
      .join('')

    dom.membersView.querySelectorAll('[data-transcript-scroll]').forEach((el) => {
      if (el instanceof HTMLElement && el.dataset.transcriptScroll) {
        const saved = existingTranscriptScrolls.get(el.dataset.transcriptScroll)
        if (typeof saved === 'number') {
          el.scrollTop = saved
        }
      }
    })
    dom.main.scrollTop = prevMainScroll
  }

  function renderMemberCard(swarmId: string, member: SwarmMember): string {
    const phaseCat = classifyMemberPhase(member)
    const phaseLabel = member.killed ? 'killed' : member.phase
    const phaseBadgeCls =
      phaseCat === 'working'
        ? 'is-success'
        : phaseCat === 'waiting'
          ? 'is-warn'
          : ''

    const modelLabel = formatModelLabel(member.model)
    const wsBase = decodeWorkspaceBasename(member.workspacePath)
    const wsDecodedFull = member.workspacePath ? safeDecodeUriComponent(member.workspacePath) : ''
    const isExpanded = state.expandedMember === member.name

    const drawerHtml = isExpanded ? renderTranscriptDrawer(swarmId, member.name) : ''

    return `
      <div class="card member-card">
        <button type="button" class="member-toggle" data-toggle-member="${escapeHtml(member.name)}" aria-expanded="${isExpanded ? 'true' : 'false'}">
          <div class="member-row">
            <span class="phase-dot is-${phaseCat}"></span>
            <span class="member-name" title="${escapeHtml(member.name)}">${escapeHtml(member.name)}</span>
            <span class="badge">${escapeHtml(member.role || 'worker')}</span>
            <span class="badge ${phaseBadgeCls}">${escapeHtml(phaseLabel)}</span>
            <span class="member-chevron">${isExpanded ? '▾' : '▸'}</span>
          </div>
          <div class="member-meta">
            ${modelLabel ? `<span class="mono-tag" title="${escapeHtml(member.model)}">${escapeHtml(modelLabel)}</span>` : ''}
            <span class="badge">${escapeHtml(member.workspaceMode || 'inherit')}</span>
            ${member.workspacePath ? `<span class="mono-tag" title="${escapeHtml(wsDecodedFull)}">${escapeHtml(wsBase)}</span>` : ''}
            <span>read #${member.lastReadSeq}</span>
          </div>
        </button>
        ${drawerHtml}
      </div>
    `
  }

  function renderTranscriptDrawer(swarmId: string, memberName: string): string {
    const key = transcriptKey(swarmId, memberName)
    const entry = state.transcripts.get(key)
    const escapedName = escapeHtml(memberName)

    let bodyHtml = ''
    if (!entry || entry.loading) {
      bodyHtml = `
        <div class="skeleton-stack">
          <div class="skeleton-block" style="height: 36px;"></div>
          <div class="skeleton-block" style="height: 36px;"></div>
        </div>
      `
    } else if (entry.error && (!entry.data || entry.data.steps.length === 0)) {
      bodyHtml = `
        <div class="banner is-error">
          <div class="banner-text">${escapeHtml(entry.error)}</div>
          <button type="button" class="pill-btn" data-refresh-transcript="${escapedName}">Retry</button>
        </div>
      `
    } else if (!entry.data || entry.data.steps.length === 0) {
      bodyHtml = '<div class="muted-note">No transcript steps recorded yet.</div>'
    } else {
      const steps = entry.data.steps
      bodyHtml = `
        ${entry.data.truncatedFromTail ? '<div class="muted-note">Showing tail window (latest steps from last 64 KiB).</div>' : ''}
        <div class="transcript-steps" data-transcript-scroll="${escapedName}">
          ${steps.map((step) => renderTranscriptStep(step)).join('')}
        </div>
      `
    }

    return `
      <div class="transcript-drawer">
        <div class="transcript-head">
          <span class="transcript-title">Live Transcript</span>
          <button type="button" class="icon-btn" data-refresh-transcript="${escapedName}" title="Refresh transcript" aria-label="Refresh transcript">${SVG_REFRESH}</button>
        </div>
        ${bodyHtml}
      </div>
    `
  }

  function renderTranscriptStep(step: TranscriptStep): string {
    const tokens = formatTokenCount(step.inputTokens, step.outputTokens)
    const model = step.model ? formatModelLabel(step.model) : ''
    const rel = step.createdAt ? formatRelativeTime(step.createdAt) : ''
    const statusCls =
      step.status === 'error' || step.status === 'failed'
        ? 'is-danger'
        : step.status === 'running'
          ? 'is-success'
          : ''

    return `
      <div class="step-item">
        <div class="step-meta">
          <span class="msg-seq">#${step.stepIndex}</span>
          <span class="badge">${escapeHtml(step.type || step.source || 'step')}</span>
          ${step.status ? `<span class="badge ${statusCls}">${escapeHtml(step.status)}</span>` : ''}
          ${model ? `<span>${escapeHtml(model)}</span>` : ''}
          ${tokens ? `<span>${escapeHtml(tokens)}</span>` : ''}
          ${rel ? `<span style="margin-left:auto;">${escapeHtml(rel)}</span>` : ''}
        </div>
        ${step.summary ? `<div class="step-summary">${escapeHtml(step.summary)}</div>` : ''}
        ${step.thinkingPreview ? `<div class="step-thinking">${escapeHtml(step.thinkingPreview)}</div>` : ''}
      </div>
    `
  }

  function renderBoardControls(): void {
    if (dom.boardSearchInput.value !== state.searchQuery && document.activeElement !== dom.boardSearchInput) {
      dom.boardSearchInput.value = state.searchQuery
    }
    dom.boardAutoScrollBtn.setAttribute('aria-pressed', state.autoScroll ? 'true' : 'false')
    dom.boardCopyBtn.innerHTML = `${SVG_COPY}<span>${state.copiedFeedback ? 'Copied' : 'Copy'}</span>`
  }

  function renderBoardChips(): void {
    const swarm = state.snapshot?.activeSwarm
    if (!swarm) {
      dom.boardChips.innerHTML = ''
      state.lastChipsSignature = ''
      return
    }

    const agents: string[] = ['all']
    const seen = new Set<string>(['all'])
    for (const member of swarm.members) {
      if (!seen.has(member.name)) {
        seen.add(member.name)
        agents.push(member.name)
      }
    }
    for (const msg of swarm.messages) {
      if (msg.agent && !seen.has(msg.agent)) {
        seen.add(msg.agent)
        agents.push(msg.agent)
      }
    }

    if (state.filterAgent !== 'all' && !seen.has(state.filterAgent)) {
      state.filterAgent = 'all'
    }

    const sig = `${state.filterAgent}::${agents.join(',')}`
    if (sig === state.lastChipsSignature) {
      return
    }
    state.lastChipsSignature = sig

    dom.boardChips.innerHTML = agents
      .map((agent) => {
        const activeCls = state.filterAgent === agent ? 'is-active' : ''
        const label = agent === 'all' ? 'All' : agent
        return `<button type="button" class="filter-chip ${activeCls}" data-agent-filter="${escapeHtml(agent)}">${escapeHtml(label)}</button>`
      })
      .join('')
  }

  function renderBoardMessages(allowAutoScroll: boolean): boolean {
    const swarm = state.snapshot?.activeSwarm
    if (!swarm) {
      dom.boardList.innerHTML = ''
      return false
    }

    const filtered = filterBoardMessages(swarm.messages, {
      agent: state.filterAgent,
      query: state.searchQuery
    })

    const tailSeq = swarm.messages.length > 0 ? swarm.messages[swarm.messages.length - 1].seq : 0
    const hasNewMessages = tailSeq > state.lastRenderedBoardTailSeq
    state.lastRenderedBoardTailSeq = tailSeq

    const truncatedNotice = swarm.messagesTruncated
      ? `<div class="muted-note">Showing latest ${swarm.messages.length} of ${swarm.totalMessageCount} messages.</div>`
      : ''

    if (filtered.length === 0) {
      const emptyMsg =
        swarm.messages.length === 0
          ? 'No board messages yet.'
          : 'No board messages match the current filter.'
      dom.boardList.innerHTML = `${truncatedNotice}<div class="card muted-note">${emptyMsg}</div>`
      return false
    }

    dom.boardList.innerHTML = `${truncatedNotice}${filtered.map((msg) => renderBoardMessageCard(msg)).join('')}`

    if (allowAutoScroll && state.autoScroll && hasNewMessages && state.activeTab === 'board') {
      dom.main.scrollTop = dom.main.scrollHeight
      return true
    }
    return false
  }

  function renderBoardMessageCard(msg: BoardMessage): string {
    const kindCls = kindBadgeClass(msg.kind)
    const kindHtml =
      msg.kind !== 'message'
        ? `<span class="badge ${kindCls}">${escapeHtml(msg.kind)}</span>`
        : ''
    const truncHtml = msg.truncated
      ? '<span class="badge is-warn">truncated</span>'
      : ''

    return `
      <article class="card msg-card" data-msg-seq="${msg.seq}">
        <div class="msg-head">
          <span class="msg-seq">#${msg.seq}</span>
          <span class="msg-agent">${escapeHtml(msg.agent)}</span>
          ${kindHtml}
          ${truncHtml}
          <span class="msg-time" title="${escapeHtml(msg.time)}">${escapeHtml(formatRelativeTime(msg.time))}</span>
        </div>
        <div class="msg-body">${renderBoardTextHtml(msg.text)}</div>
      </article>
    `
  }

  function render(): void {
    const prevScrollTop = dom.main.scrollTop
    const wasNearBottom =
      dom.main.scrollHeight - dom.main.scrollTop - dom.main.clientHeight < 36

    renderHeaderControls()
    renderBanners()

    const showLoading = state.initialLoading && !state.snapshot
    const showErrorFull = !state.initialLoading && !state.snapshot && state.error !== null
    const showEmpty = !showLoading && !showErrorFull && state.snapshot !== null && state.snapshot.activeSwarm === null
    const activeSwarm = !showLoading && !showErrorFull ? state.snapshot?.activeSwarm ?? null : null

    dom.loadingView.classList.toggle('is-hidden', !showLoading)
    dom.errorView.classList.toggle('is-hidden', !showErrorFull)
    dom.emptyView.classList.toggle('is-hidden', !showEmpty)
    dom.overviewView.classList.toggle('is-hidden', !activeSwarm || state.activeTab !== 'overview')
    dom.membersView.classList.toggle('is-hidden', !activeSwarm || state.activeTab !== 'members')
    dom.boardView.classList.toggle('is-hidden', !activeSwarm || state.activeTab !== 'board')

    if (showErrorFull && state.error) {
      renderErrorState(state.error)
      return
    }

    if (showEmpty && state.snapshot) {
      renderEmpty(state.snapshot)
      return
    }

    if (!activeSwarm) {
      return
    }

    const switchedSwarm = state.lastRenderedSwarmId !== activeSwarm.swarmId
    state.lastRenderedSwarmId = activeSwarm.swarmId

    let didAutoScroll = false
    if (state.activeTab === 'overview') {
      renderOverview(activeSwarm)
    } else if (state.activeTab === 'members') {
      renderMembers()
    } else {
      renderBoardControls()
      renderBoardChips()
      didAutoScroll = renderBoardMessages(switchedSwarm || wasNearBottom)
    }

    if (switchedSwarm) {
      if (state.activeTab === 'board' && state.autoScroll) {
        dom.main.scrollTop = dom.main.scrollHeight
      } else {
        dom.main.scrollTop = 0
      }
    } else if (!didAutoScroll) {
      dom.main.scrollTop = prevScrollTop
    }
  }

  orca.on('theme', ({ colorScheme }) => {
    applyTheme(colorScheme)
  })

  orca.plugin.on('swarm.updated', (snap) => {
    applySnapshot(snap)
  })

  render()
  void requestState()
}

if (typeof document !== 'undefined' && typeof orca !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPanel, { once: true })
  } else {
    initPanel()
  }
}
