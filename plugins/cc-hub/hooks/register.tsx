import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { FileEntry, GitInfo, GitPaneData, SlData } from '../types'

// cc-hub: the status line and the git row in one plugin.
//
//   ⎇ main ↑0,↓0 +0,~0,-0,?0 (+0,-0) ≡ 0 ⌥ 0                   (above the prompt)
//   Opus 5.5 high ϟ │ claude-statusline │ 1h 5m │ ► auto
//   ctx ▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱ 42% (84k/200k) │ 5h ▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱ 67% (1h 16m) │ 7d ...
//
// The status line draws below the prompt (where a statusline command sits) or
// above it, under the git row. Terminal colors are ansi256 0-15, so the
// terminal's theme decides them.

// Default refresh periods, in seconds; the options refresh, gitRefresh and paneRefresh change them.
const REFRESH_S = 5
const DEBOUNCE_MS = 250
const GIT_REFRESH_S = 4
const PANE_REFRESH_S = 4
// An option's period in ms: 1 to 600 seconds, the default when unset or not a number.
const periodMs = (value: unknown, fallback: number) => {
  const n = Number(value ?? fallback)
  return Math.round(Math.min(600, Math.max(1, Number.isFinite(n) ? n : fallback)) * 1000)
}

const data = atom({ plugin: 'cc-hub', key: 'data' } as const, null)
// The effort the last main-loop request carried; null before the first.
const effortAtom = atom({ plugin: 'cc-hub', key: 'effort' } as const, null)
const gitInfo = atom({ plugin: 'cc-hub', key: 'git' } as const, null)
const paneData = atom({ plugin: 'cc-hub', key: 'pane' } as const, null)
const selectedAtom = atom({ plugin: 'cc-hub', key: 'selected' } as const, null)
// The agent whose transcript is in view, or null for main: only the band above the
// prompt is told (`e.props.view`), and a drawing may not write state, so it is kept
// here; the line under the prompt reads it at its next refresh.
let viewing: string | null = null
// The git pane's tab, and the commit picked on its history tab.
const tabAtom = atom({ plugin: 'cc-hub', key: 'tab' } as const, 'status')
const commitAtom = atom({ plugin: 'cc-hub', key: 'commit' } as const, null)
// The stash picked on the stash tab, by its commit (a ref like stash@{0} moves as stashes come).
const stashAtom = atom({ plugin: 'cc-hub', key: 'stash' } as const, null)
const PANE = 'cc-hub-git'
const remotesAt = atom({ plugin: 'cc-hub', key: 'remotesAt' } as const, 0)
const branchesAt = atom({ plugin: 'cc-hub', key: 'branchesAt' } as const, 0)
// Whether the git pane is open: the git row's button reads it to say show or hide.
const paneShown = atom({ plugin: 'cc-hub', key: 'paneShown' } as const, false)
const LIST_ROWS = 3

// ── colors ──────────────────────────────────────────────────────────────────
const RED = 'ansi256(1)'
const GREEN = 'ansi256(2)'
const YELLOW = 'ansi256(3)'
const MAGENTA = 'ansi256(5)'
const CYAN = 'ansi256(6)'
const GRAY = 'ansi256(8)'
const BRIGHT_BLUE = 'ansi256(12)'

// The effort by its level, cold to hot; a level it does not know (a number) in the model's blue.
const EFFORT_LOOK: Record<string, { color: string; bold?: boolean }> = {
  low: { color: CYAN },
  medium: { color: GREEN },
  high: { color: YELLOW },
  xhigh: { color: MAGENTA },
  max: { color: RED, bold: true },
}
const effortLook = (effort: string) => EFFORT_LOOK[effort.toLowerCase()] ?? { color: BRIGHT_BLUE }

const usageColor = (pct: number) => (pct >= 85 ? RED : pct >= 60 ? YELLOW : GREEN)

// [icon, label, color]: plain single-width terminal characters.
const MODES: Record<string, [string, string, string]> = {
  default: ['○', 'manual', GRAY],
  acceptEdits: ['»', 'accept edits', MAGENTA],
  plan: ['◇', 'plan', CYAN],
  auto: ['►', 'auto', YELLOW],
  dontAsk: ['○', "don't ask", YELLOW],
  bypassPermissions: ['‼', 'bypass', RED],
}

// ── formatting ──────────────────────────────────────────────────────────────
const fmtTokens = (n: number) =>
  n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)

// "45s", "12m", "1h 5m", "2d 3h"
const fmtSpan = (ms: number, seconds: boolean) => {
  if (seconds && ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))}s`
  const min = seconds ? Math.floor(ms / 60_000) : Math.ceil(ms / 60_000)
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h ${min % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

const fmtLeft = (resetsAt: string | null, now: number) => {
  if (!resetsAt) return ''
  const ms = Date.parse(resetsAt) - now
  return Number.isFinite(ms) && ms > 0 ? fmtSpan(ms, false) : ''
}

// "claude-opus-5-5[1m]" → "Opus 5.5"; a name already shown nicely stays.
const prettyModel = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/i.exec(id)
  if (!m) return id
  const name = m[1] ?? ''
  const family = name.charAt(0).toUpperCase() + name.slice(1)
  return m[3] && m[3].length <= 2 ? `${family} ${m[2]}.${m[3]}` : `${family} ${m[2]}`
}

const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

// ── reading the session (statusline) ─────────────────────────────────────────────────────
async function configValue($: EngineInterface, keys: string[]): Promise<unknown> {
  const rows = await $.config.list().catch(() => [])
  return rows.find(r => keys.includes(r.key))?.value
}

let busy = false
let again = false

// Many events in a row (a tool's call and its result, a response) make one read,
// a quarter second after the first.
let scheduled = false
function schedule($: EngineInterface) {
  if (scheduled) return
  scheduled = true
  void $.clock.after(DEBOUNCE_MS, () => {
    scheduled = false
    void refresh($)
  })
}

async function refresh($: EngineInterface) {
  if (busy) {
    again = true
    return
  }
  busy = true
  try {
    const [model, root, usage, lastEffort, effortSetting, fastSetting] = await Promise.all([
      $.session.model().catch(() => ''),
      $.session.root().catch(() => ''),
      $.session.usage().catch(() => null),
      read($, effortAtom),
      configValue($, ['effortLevel', 'effort']),
      configValue($, ['fastMode', 'fast']),
    ])
    const limit = (kind: string) => {
      const w = usage?.rateLimits.find(r => r.kind === kind)
      return w ? { percent: w.percentUsed, resetsAt: w.resetsAt ?? null } : null
    }
    const ctx = usage?.context
    const next: SlData = {
      model: prettyModel(model),
      effort: lastEffort ?? (effortSetting ? String(effortSetting) : null),
      fast: fastSetting === true || fastSetting === 'true',
      root,
      startedAt: usage?.startedAt ?? Date.now(),
      now: Date.now(),
      ctxPercent: ctx?.percent ?? (ctx?.tokens != null && ctx.window ? (ctx.tokens / ctx.window) * 100 : null),
      ctxTokens: ctx?.tokens ?? null,
      ctxWindow: ctx?.window || null,
      fiveHour: limit('five_hour'),
      sevenDay: limit('seven_day'),
    }
    await update($, data, () => next)
  } catch {
    // keep the last lines
  } finally {
    busy = false
    if (again) {
      again = false
      schedule($)
    }
  }
}

// ── drawing ─────────────────────────────────────────────────────────────────
// The lines as data: each a list of pieces; the render hooks turn them into
// Text with their own surface's elements.
// `action` makes the piece a button that runs that slash command (its picker).
type Piece = { text: string; color?: string; bold?: boolean; action?: string }
// Bar styles: slim parallelograms, full-height blocks (easier to read), or plain ASCII.
type BarStyle = { cells: number; full: string; empty: string }
const BAR_STYLES: Record<string, [string, string]> = {
  slim: ['▰', '▱'],
  block: ['█', '░'],
  ascii: ['#', '-'],
}
type Look = { bar: BarStyle; fullPath: boolean }

const SEP: Piece = { text: ' │ ', color: GRAY }

function bar(pct: number, color: string, { cells, full, empty }: BarStyle): Piece[] {
  if (!cells) return []
  const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * cells)
  return [
    { text: full.repeat(filled), color },
    { text: empty.repeat(cells - filled), color: GRAY },
    { text: ' ' },
  ]
}

// The meter's pieces all run `action`: one button over the label, the bar and the numbers.
function meter(label: string, pct: number | null | undefined, extra: string, style: BarStyle, action: string): Piece[] {
  return meterPieces(label, pct, extra, style).map(p => ({ ...p, action }))
}

function meterPieces(label: string, pct: number | null | undefined, extra: string, style: BarStyle): Piece[] {
  if (pct == null || !Number.isFinite(pct)) return [{ text: `${label} --`, color: GRAY }]
  const p = Math.round(pct)
  const color = usageColor(p)
  return [
    { text: `${label} `, color: GRAY },
    ...bar(p, color, style),
    { text: `${p}%`, color, bold: true },
    ...(extra ? [{ text: ` (${extra})`, color: GRAY }] : []),
  ]
}

// A row's runs: pieces in a row with one action are one button; its key is
// `run-<action>`, then `run-<action>-2` and on where the action comes again.
type Segment = { action?: string; key: string; pieces: Piece[] }
function segmentsOf(pieces: Piece[]): Segment[] {
  const segs: Segment[] = []
  const seen: Record<string, number> = {}
  for (const p of pieces) {
    const last = segs[segs.length - 1]
    if (last && last.action === p.action) last.pieces.push(p)
    else {
      const n = p.action ? (seen[p.action] = (seen[p.action] ?? 0) + 1) : 0
      segs.push({ action: p.action, key: p.action ? `run-${p.action}${n > 1 ? `-${n}` : ''}` : `t${segs.length}`, pieces: [p] })
    }
  }
  return segs
}

const joinParts = (parts: Piece[][]): Piece[] => parts.flatMap((p, i) => (i ? [SEP, ...p] : p))

async function buildLines($: EngineInterface, { bar: barStyle, fullPath }: Look): Promise<Piece[][] | null> {
  const d = await read($, data)
  if (!d) return null
  const mode = await read($, { plugin: 'engine', key: 'mode' })

  const shown = fullPath ? d.root.replace(/\\/g, '/') : baseName(d.root)
  const modeLook = mode ? (MODES[mode] ?? ['○', mode, GRAY]) : null

  // An agent's transcript in view: its model, effort and context, and its name;
  // no buttons, as /model and /effort change the session's, not the agent's.
  const viewId = viewing
  const agent = viewId ? ((await $.agent.list().catch(() => [])).find(a => a.id === viewId) ?? null) : null

  const line1: Piece[][] = []
  // fast: a bolt right after the effort
  if (agent) {
    const effort = agent.effort !== undefined ? String(agent.effort) : d.effort
    line1.push([
      { text: '👾 ' },
      { text: agent.model ? prettyModel(agent.model) : (d.model ?? '?'), color: BRIGHT_BLUE },
      ...(effort ? [{ text: ' ' }, { text: effort, ...effortLook(effort) }] : []),
    ])
    line1.push([{ text: `↳ ${agent.name ?? agent.label}`, color: MAGENTA }])
  } else if (d.model)
    line1.push([
      { text: '👾 ' },
      { text: d.model, color: BRIGHT_BLUE, action: 'model' },
      ...(d.effort ? [{ text: ' ' }, { text: d.effort, ...effortLook(d.effort), action: 'effort' }] : []),
      ...(d.fast ? [{ text: ' ' }, { text: 'ϟ', color: YELLOW, bold: true, action: 'fast' }] : []),
    ])
  if (shown) line1.push([{ text: shown, color: GREEN, bold: true }])
  line1.push([{ text: `◷ ${fmtSpan(d.now - d.startedAt, true)}`, color: GRAY }])
  if (modeLook) line1.push([{ text: `${modeLook[0]} ${modeLook[1]}`, color: modeLook[2] }])

  const ctxTokens = agent ? agent.tokenCount : d.ctxTokens
  const ctxWindow = agent ? (agent.contextWindowSize ?? null) : d.ctxWindow
  const ctxPercent = agent ? (ctxWindow && ctxTokens != null ? (ctxTokens / ctxWindow) * 100 : null) : d.ctxPercent
  const ctxExtra = ctxTokens != null && ctxWindow ? `${fmtTokens(ctxTokens)}/${fmtTokens(ctxWindow)}` : ''
  const line2: Piece[][] = [
    agent ? meterPieces('ctx', ctxPercent, ctxExtra, barStyle) : meter('ctx', ctxPercent, ctxExtra, barStyle, 'context'),
    meter('5h', d.fiveHour?.percent, fmtLeft(d.fiveHour?.resetsAt ?? null, d.now), barStyle, 'usage'),
    meter('7d', d.sevenDay?.percent, fmtLeft(d.sevenDay?.resetsAt ?? null, d.now), barStyle, 'usage'),
  ]

  return [joinParts(line1), joinParts(line2)]
}


// The git row as pieces, in the terminal's own colors; null before the first read or outside a repo.
async function buildGitLine($: EngineInterface): Promise<Piece[] | null> {
  const g = await read($, gitInfo)
  if (!g) return null
  const c = TERMINAL
  const comma: Piece = { text: ',', color: c.dim }
  const sp: Piece = { text: ' ' }
  return [
    { text: `⎇ ${g.branch}`, color: c.branch, bold: true },
    // * : tracked changes not committed yet (untracked files alone don't count)
    ...(g.added + g.modified + g.deleted + g.conflicts > 0 ? [{ text: '*', color: c.untracked, bold: true }] : []),
    // commits ahead and behind the upstream, right after the branch
    sp, { text: `↑${g.ahead}`, color: c.ahead }, comma, { text: `↓${g.behind}`, color: c.behind },
    // a linked worktree, by its name
    ...(g.worktree ? [sp, { text: `⧉ ${g.worktree}`, color: c.worktree, bold: true }] : []),
    // an operation stopped midway, and its conflicts
    ...(g.op ? [sp, { text: g.op, color: c.deleted, bold: true }] : []),
    ...(g.conflicts > 0 ? [sp, { text: `✕${g.conflicts}`, color: c.deleted, bold: true }] : []),
    sp,
    { text: `+${g.added}`, color: c.added }, comma, { text: `~${g.modified}`, color: c.modified }, comma,
    { text: `-${g.deleted}`, color: c.deleted }, comma, { text: `?${g.untracked}`, color: c.untracked }, sp,
    // lines added and removed, in brackets after the file counts
    { text: '(', color: c.dim }, { text: `+${g.linesAdded}`, color: c.plus }, comma,
    { text: `-${g.linesRemoved}`, color: c.minus }, { text: ')', color: c.dim }, sp,
    { text: `≡ ${g.stashes}`, color: c.stash }, sp,
    { text: `⌥ ${g.branches}`, color: c.branches },
  ]
}

// ── git row: colors ────────────────────────────────────────────────────────────────
type GitColors = {
  branch: string; branches: string; plus: string; added: string; ahead: string
  modified: string; stash: string; partial: string; minus: string; deleted: string
  untracked: string; behind: string; dim: string; worktree: string
}

// purple: branch, branches, partly staged · green: added, push (↑) · blue: modified, stash
// red: deleted · yellow: untracked, pull (↓) · cyan: worktree
// The terminal's own 16 colors: the terminal theme decides the shades.
const TERMINAL: GitColors = {
  branch: 'ansi256(5)', branches: 'ansi256(5)', plus: 'ansi256(2)', added: 'ansi256(2)', ahead: 'ansi256(2)',
  modified: 'ansi256(4)', stash: 'ansi256(4)', partial: 'ansi256(5)', minus: 'ansi256(1)', deleted: 'ansi256(1)',
  untracked: 'ansi256(3)', behind: 'ansi256(3)', dim: 'ansi256(8)', worktree: 'ansi256(6)',
}



// ── git row: reading ─────────────────────────────────────────────────────────────────────
type Run = (argv: readonly string[]) => Promise<{ exitCode: number; stdout: string }>

const splitLines = (s: string) => s.split(/\r?\n/).filter(l => l.length > 0)
// The history tab's length: the branch's latest commits.
const LOG_COMMITS = 100

const sumNumstat = (out: string) => {
  let plus = 0
  let minus = 0
  for (const l of splitLines(out)) {
    const [a, d] = l.split('\t')
    plus += Number(a) || 0 // binary files show "-"
    minus += Number(d) || 0
  }
  return { plus, minus }
}

// A file's text, or null when it is missing.
type ReadFile = (path: string) => Promise<string | null>

// A git operation stopped midway, from the files it keeps in the git directory:
// "REBASE 3/7", "AM 1/2", "MERGE", "CHERRY-PICK", "REVERT", "BISECT"; with a rebase,
// the branch being rebased (HEAD is detached meanwhile).
type OpState = { op: string | null; head: string | null }
async function readOp(dir: string, readFile: ReadFile): Promise<OpState> {
  if (!dir) return { op: null, head: null }
  const at = (f: string) => readFile(`${dir}/${f}`)
  const step = async (d: string, n: string, of: string) => {
    const [a, b] = await Promise.all([at(`${d}/${n}`), at(`${d}/${of}`)])
    return a?.trim() && b?.trim() ? ` ${a.trim()}/${b.trim()}` : ''
  }
  const headName = async (d: string) => (await at(`${d}/head-name`))?.trim().replace(/^refs\/heads\//, '') || null
  if ((await at('rebase-merge/end')) != null) {
    return { op: `REBASE${await step('rebase-merge', 'msgnum', 'end')}`, head: await headName('rebase-merge') }
  }
  if ((await at('rebase-apply/last')) != null) {
    const am = (await at('rebase-apply/applying')) != null
    return { op: `${am ? 'AM' : 'REBASE'}${await step('rebase-apply', 'next', 'last')}`, head: am ? null : await headName('rebase-apply') }
  }
  for (const [file, op] of [['MERGE_HEAD', 'MERGE'], ['CHERRY_PICK_HEAD', 'CHERRY-PICK'], ['REVERT_HEAD', 'REVERT'], ['BISECT_LOG', 'BISECT']] as const) {
    if ((await at(file)) != null) return { op, head: null }
  }
  return { op: null, head: null }
}

const noFile: ReadFile = async () => null

async function readGit(run: Run, readFile: ReadFile = noFile): Promise<GitInfo | null> {
  const status = await run(['git', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'])
  if (status.exitCode !== 0) return null

  const g: GitInfo = {
    branch: '', ahead: 0, behind: 0, linesAdded: 0, linesRemoved: 0,
    added: 0, modified: 0, deleted: 0, untracked: 0, conflicts: 0, stashes: 0, branches: 0, op: null, worktree: null,
  }
  let oid = ''
  let hasCommits = true

  for (const l of splitLines(status.stdout)) {
    if (l.startsWith('# branch.head ')) g.branch = l.slice(14)
    else if (l.startsWith('# branch.oid ')) {
      oid = l.slice(13)
      hasCommits = oid !== '(initial)'
    } else if (l.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(l)
      if (m) { g.ahead = Number(m[1]); g.behind = Number(m[2]) }
    } else if (l.startsWith('? ')) g.untracked++
    else if (l.startsWith('u ')) g.conflicts++
    else if (l.startsWith('1 ') || l.startsWith('2 ')) {
      const xy = l.slice(2, 4)
      if (xy.includes('D')) g.deleted++
      else if (xy[0] === 'A') g.added++
      else g.modified++ // M, R, C, T
    }
  }
  // a linked worktree keeps its own git directory, <common>/worktrees/<name>,
  // and its own rebase or merge state there
  const dir = (await run(['git', 'rev-parse', '--absolute-git-dir'])).stdout.trim()
  g.worktree = /[\\/]worktrees[\\/]([^\\/]+)$/.exec(dir)?.[1] ?? null
  const { op, head } = await readOp(dir, readFile)
  g.op = op
  if (g.branch === '(detached)') g.branch = head ?? `⌀ ${oid.slice(0, 7)}`

  const [diff, cached, stash, heads] = await Promise.all([
    hasCommits ? run(['git', 'diff', 'HEAD', '--numstat']) : run(['git', 'diff', '--numstat']),
    hasCommits ? Promise.resolve({ exitCode: 0, stdout: '' }) : run(['git', 'diff', '--cached', '--numstat']),
    run(['git', 'rev-list', '--walk-reflogs', '--count', 'refs/stash']),
    run(['git', 'for-each-ref', '--format=%(refname)', 'refs/heads']),
  ])
  const a = sumNumstat(diff.stdout)
  const b = sumNumstat(cached.stdout)
  g.linesAdded = a.plus + b.plus
  g.linesRemoved = a.minus + b.minus
  g.stashes = stash.exitCode === 0 ? Number(stash.stdout.trim()) || 0 : 0
  g.branches = heads.exitCode === 0 ? splitLines(heads.stdout).length : 0

  return g
}

// The first 4 KiB is all a state file needs (BISECT_LOG grows).
const fileReader = ($: EngineInterface): ReadFile => path =>
  $.fs.read(path, { length: 4096 }).then(t => String(t), () => null)

const same = (x: GitInfo | null, y: GitInfo | null) => JSON.stringify(x) === JSON.stringify(y)

let gitBusy = false

async function refreshGit($: EngineInterface) {
  if (gitBusy) return
  gitBusy = true
  try {
    const run: Run = argv =>
      $.process.run(argv, { timeoutMs: 10_000 }).catch(() => ({ exitCode: 1, stdout: '' }))
    const g = await readGit(run, fileReader($))
    if (!same(g, await read($, gitInfo))) await update($, gitInfo, () => g)
  } catch {
    // keep the last row
  } finally {
    gitBusy = false
  }
}

// The rows a place draws: the git row and the status line where each is set,
// in the chosen order when both share the place.
type Place = 'above' | 'below'
type Places = { position: Place; gitPosition: Place; order: 'git-first' | 'status-first'; showGit: boolean; look: Look }

type Row = { pieces: Piece[]; isGit?: true }

async function rowsAt($: EngineInterface, place: Place, { position, gitPosition, order, showGit, look }: Places): Promise<Row[]> {
  const git = showGit && gitPosition === place ? await buildGitLine($) : null
  const status: Row[] = position === place ? ((await buildLines($, look)) ?? []).map(pieces => ({ pieces })) : []
  const gitRows: Row[] = git ? [{ pieces: git, isGit: true }] : []
  return order === 'status-first' ? [...status, ...gitRows] : [...gitRows, ...status]
}

// A piece's button: runs its slash command (/model, /effort: their pickers);
// where the engine refuses the run, the command in the prompt instead.
async function runAction($: EngineInterface, command: string) {
  try {
    await $.command.run({ command })
  } catch {
    await $.prompt.fill({ text: `/${command} ` })
  }
}

// ── git pane ────────────────────────────────────────────────────────────────
// /git-panel (or the git row's show button) opens it: remotes, staged, partly staged, unstaged, untracked and
// conflicted files, the local branches, and the diff of the file picked.

let paneOpen = false
let paneBusy = false

const gitRun = ($: EngineInterface): Run => argv =>
  $.process.run(argv, { timeoutMs: 10_000 }).catch(() => ({ exitCode: 1, stdout: '' }))

// A porcelain v2 line's path: the fields after the fixed ones; a rename's is
// "new<TAB>old", shown as "old → new".
function statusPath(line: string, fixed: number): string {
  const rest = line.split(' ').slice(fixed).join(' ')
  const [now, was] = rest.split('\t')
  return was ? `${was} → ${now}` : (now ?? rest)
}

// Each commit's signature check (%G?), kept: a check runs gpg or ssh-keygen once per
// signed commit, so a commit is checked once, the first time the pane reads it.
const sigCache = new Map<string, string>()

async function readSigs(run: Run, hashes: string[]) {
  const unread = hashes.filter(h => !sigCache.has(h))
  if (!unread.length) return
  const out = await run(['git', 'show', '-s', '--format=%H%x1f%G?', ...unread])
  if (out.exitCode !== 0) return
  for (const l of splitLines(out.stdout)) {
    const [hash, sig] = l.split('\x1f')
    if (hash) sigCache.set(hash, sig ?? '')
  }
}

async function readPane(run: Run, selected: string | null, commit: string | null, stash: string | null = null): Promise<GitPaneData | null> {
  const status = await run(['git', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'])
  if (status.exitCode !== 0) return null
  const d: GitPaneData = {
    branch: '', upstream: null, ahead: 0, behind: 0, remotes: [],
    staged: [], partial: [], unstaged: [], untracked: [], conflicts: [], branches: [],
    selected, diff: null, commits: [], commit, commitDiff: null, stashes: [], stash, stashDiff: null,
  }
  for (const l of splitLines(status.stdout)) {
    if (l.startsWith('# branch.head ')) d.branch = l.slice(14)
    else if (l.startsWith('# branch.upstream ')) d.upstream = l.slice(18)
    else if (l.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(l)
      if (m) { d.ahead = Number(m[1]); d.behind = Number(m[2]) }
    } else if (l.startsWith('? ')) d.untracked.push({ path: l.slice(2), code: '?' })
    else if (l.startsWith('u ')) d.conflicts.push({ path: statusPath(l, 10), code: l.slice(2, 4) })
    else if (l.startsWith('1 ') || l.startsWith('2 ')) {
      const xy = l.slice(2, 4)
      const entry = { path: statusPath(l, l.startsWith('1 ') ? 8 : 9), code: xy }
      const x = xy[0] !== '.'
      const y = xy[1] !== '.'
      if (x && y) d.partial.push(entry)
      else if (x) d.staged.push(entry)
      else if (y) d.unstaged.push(entry)
    }
  }

  const [remotes, heads, log, stashes] = await Promise.all([
    run(['git', 'remote', '-v']),
    run(['git', 'for-each-ref', '--format=%(HEAD)\t%(refname:short)\t%(upstream:short)\t%(upstream:track)', 'refs/heads']),
    // The current branch's history; fields split by the unit separator, as a subject may hold a tab.
    run(['git', 'log', `-n${LOG_COMMITS}`, '--format=%H%x1f%h%x1f%an%x1f%ar%x1f%D%x1f%s', 'HEAD']),
    run(['git', 'stash', 'list', '--format=%gd%x1f%H%x1f%cr%x1f%gs']),
  ])
  const full: string[] = []
  for (const l of splitLines(log.stdout)) {
    const [long, hash, author, when, refs, subject] = l.split('\x1f')
    full.push(long ?? '')
    d.commits.push({ hash: hash ?? '', author: author ?? '', when: when ?? '', refs: refs ?? '', subject: subject ?? '', sig: '' })
  }
  await readSigs(run, full.filter(Boolean))
  d.commits.forEach((k, i) => (k.sig = sigCache.get(full[i] ?? '') ?? ''))

  for (const l of splitLines(stashes.stdout)) {
    const [ref, hash, when, subject] = l.split('\x1f')
    d.stashes.push({ ref: ref ?? '', hash: hash ?? '', when: when ?? '', subject: subject ?? '' })
  }
  // The picked stash's files and patch, untracked files too; dropped meanwhile, unpicked.
  if (stash) {
    if (d.stashes.some(s => s.hash === stash)) {
      d.stashDiff = (await run(['git', 'stash', 'show', '--stat', '--patch', '--include-untracked', stash])).stdout
    } else d.stash = null
  }
  // The picked commit's message, files and patch; gone from the list, unpicked.
  if (commit) {
    if (d.commits.some(c => c.hash === commit)) {
      d.commitDiff = (await run(['git', 'show', '--stat', '--patch', '--format=%H%n%an <%ae>%n%ad%n%n%B', commit])).stdout
    } else d.commit = null
  }
  for (const l of splitLines(remotes.stdout)) {
    const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(l)
    if (m) d.remotes.push({ name: m[1] ?? '', url: m[2] ?? '' })
  }
  for (const l of splitLines(heads.stdout)) {
    const [head, name, upstream, track] = l.split('\t')
    d.branches.push({ name: name ?? '', current: head === '*', upstream: upstream ?? '', track: track ?? '' })
  }

  // The picked file's diff: staged and unstaged parts, or the whole file when untracked.
  if (selected) {
    const file = selected.includes(' → ') ? (selected.split(' → ')[1] ?? selected) : selected
    const has = (list: FileEntry[]) => list.some(f => f.path === selected)
    if (has(d.untracked)) {
      d.diff = (await run(['git', 'diff', '--no-index', '--', '/dev/null', file])).stdout
    } else if (has(d.staged) || has(d.partial) || has(d.unstaged) || has(d.conflicts)) {
      const [cached, work] = await Promise.all([
        run(['git', 'diff', '--cached', '--', file]),
        run(['git', 'diff', '--', file]),
      ])
      d.diff = [cached.stdout, work.stdout].filter(Boolean).join('\n')
    } else {
      d.selected = null
    }
  }
  return d
}

async function refreshPane($: EngineInterface) {
  if (!paneOpen || paneBusy) return
  paneBusy = true
  try {
    const d = await readPane(gitRun($), await read($, selectedAtom), await read($, commitAtom), await read($, stashAtom))
    await update($, paneData, () => d)
  } catch {
    // keep the last view
  } finally {
    paneBusy = false
  }
}

async function openPane($: EngineInterface) {
  paneOpen = true
  await refreshPane($)
  await $.ui.open({ id: PANE, title: 'Git status' })
  await update($, paneShown, () => true)
}

// The git row's button: hides the pane when it is open, shows it otherwise.
async function togglePane($: EngineInterface) {
  if ((await $.ui.panes()).some(p => p.id === PANE)) {
    await $.ui.close({ id: PANE })
    paneOpen = false
    await update($, paneShown, () => false)
  } else await openPane($)
}

// Moves a short list (remotes, branches) by a page of LIST_ROWS rows, kept within the list.
// The first row of a short list's last page: lists move a page (LIST_ROWS) at a time.
const lastPage = (total: number) => Math.max(0, Math.floor((total - 1) / LIST_ROWS) * LIST_ROWS)

async function scrollList($: EngineInterface, which: 'remotes' | 'branches', pages: number) {
  const d = await read($, paneData)
  const total = which === 'remotes' ? (d?.remotes.length ?? 0) : (d?.branches.length ?? 0)
  const move = (at: number) => Math.min(lastPage(total), Math.max(0, at + pages * LIST_ROWS))
  if (which === 'remotes') await update($, remotesAt, move)
  else await update($, branchesAt, move)
}

// Each tab's list opens one entry's details in its place: a file's diff, a commit's,
// a stash's. `null` goes back to the list; `step` moves to the entry before or after.
type Detail = 'file' | 'commit' | 'stash'

// The entries of each tab, in the order the list shows them.
const filesInOrder = (d: GitPaneData) =>
  [...d.conflicts, ...d.staged, ...d.partial, ...d.unstaged, ...d.untracked].map(f => f.path)

const entriesOf = (d: GitPaneData, which: Detail): string[] =>
  which === 'file' ? filesInOrder(d) : which === 'commit' ? d.commits.map(k => k.hash) : d.stashes.map(s => s.hash)

async function pick($: EngineInterface, which: Detail, value: string | null) {
  if (which === 'file') await update($, selectedAtom, () => value)
  else if (which === 'commit') await update($, commitAtom, () => value)
  else await update($, stashAtom, () => value)
  await refreshPane($)
}

async function step($: EngineInterface, which: Detail, by: number) {
  const d = await read($, paneData)
  if (!d) return
  const list = entriesOf(d, which)
  const cur = which === 'file' ? d.selected : which === 'commit' ? d.commit : d.stash
  const at = cur ? list.indexOf(cur) : -1
  const to = list[Math.min(list.length - 1, Math.max(0, at + by))]
  if (at >= 0 && to && to !== cur) await pick($, which, to)
}

async function pickTab($: EngineInterface, tab: 'status' | 'history' | 'stash') {
  await update($, tabAtom, () => tab)
}

// ── commit guard ────────────────────────────────────────────────────────────
// After a shell call that made a commit, its message is checked; what fails goes
// to the model with its result (so it can amend) and to the person as a toast.

const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^()\r\n]+\))?!?: \S/
// Commits git writes itself, and ones a later rebase folds in, keep their own subjects.
const GIT_MADE = /^(Merge |Revert "|fixup! |squash! |amend! )/

// A raw commit's message: what follows the header's first blank line.
const rawMessage = (commit: string) => {
  const at = commit.indexOf('\n\n')
  return at < 0 ? '' : commit.slice(at + 2)
}

type Guard = { conventional: boolean; trailer: boolean }

function checkMessage(raw: string, parsedCoAuthors: number, guard: Guard): string[] {
  const problems: string[] = []
  const subject = raw.split('\n')[0] ?? ''
  if (guard.conventional && !GIT_MADE.test(subject) && !CONVENTIONAL.test(subject)) {
    problems.push(`the subject "${subject}" is not a Conventional Commit (type(scope): description, types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert)`)
  }
  if (guard.trailer) {
    const written = raw.split('\n').filter(l => /^co-authored-by:/i.test(l.trim())).length
    if (written > 0 && /\n\s*\n\s*$/.test(raw)) {
      problems.push('the message ends with a blank line after the Co-Authored-By trailer, so GitHub drops the co-author')
    } else if (written > parsedCoAuthors) {
      problems.push('a Co-Authored-By line is not in the last paragraph of the message, so git and GitHub do not read it as a trailer')
    }
  }
  return problems
}

const COMMIT_CALL = /\bgit\b[^\n;&|]*\bcommit\b/

async function headOf(run: Run) {
  const r = await run(['git', 'rev-parse', '-q', '--verify', 'HEAD'])
  return r.exitCode === 0 ? r.stdout.trim() : ''
}

async function guardCommit(run: Run, before: string, guard: Guard): Promise<string[]> {
  const after = await headOf(run)
  if (!after || after === before) return []
  const [raw, trailers] = await Promise.all([
    run(['git', 'cat-file', 'commit', after]),
    run(['git', 'log', '-1', '--format=%(trailers:key=Co-authored-by,valueonly,separator=%x1f)', after]),
  ])
  const parsed = trailers.stdout.trim() ? trailers.stdout.trim().split('\x1f').length : 0
  return checkMessage(rawMessage(raw.stdout.replace(/\r\n/g, '\n')), parsed, guard)
}

type Answer = { deny?: unknown; isError?: unknown; context?: readonly string[] }

// A shell call: run it; when it made a commit, check the message and tell the model what fails.
async function guardCall<R extends Answer>($: EngineInterface, command: string, run: () => Promise<R>, guard: Guard): Promise<R> {
  if (!COMMIT_CALL.test(command)) return run()
  const git = gitRun($)
  const before = await headOf(git)
  const result = await run()
  if (result.deny !== undefined || result.isError) return result
  const problems = await guardCommit(git, before, guard).catch(() => [])
  if (!problems.length) return result
  void $.ui.toast(`cc-hub: commit message: ${problems.join('; ')}`)
  return {
    ...result,
    context: [...(result.context ?? []), `cc-hub commit guard: the commit just made breaks the project's rules: ${problems.join('; ')}. Fix the message with git commit --amend.`],
  }
}

// ── module ──────────────────────────────────────────────────────────────────
export const register: Register = (on, options) => {
  const position = options.position === 'above' ? 'above' : 'below'
  const gitPosition = options.gitPosition === 'below' ? 'below' : 'above'
  const order = options.order === 'status-first' ? 'status-first' : 'git-first'
  const barCells = Math.max(0, Math.floor(Number(options.bar ?? 15) || 0))
  const fullPath = options.fullPath === true
  const showGit = options.git !== false
  const periods = {
    status: periodMs(options.refresh, REFRESH_S),
    git: periodMs(options.gitRefresh, GIT_REFRESH_S),
    pane: periodMs(options.paneRefresh, PANE_REFRESH_S),
  }
  const [full, empty] = BAR_STYLES[String(options.barStyle ?? 'slim')] ?? BAR_STYLES.slim!
  const look: Look = { bar: { cells: barCells, full, empty }, fullPath }
  const guard: Guard = { conventional: options.guardConventional === true, trailer: options.guardTrailer === true }

  // The commit guard: each check is off until turned on.
  if (guard.conventional || guard.trailer) {
    on('tool.call', { tool: 'Bash' }, ($, e, next) => guardCall($, e.command, () => next(e), guard))
    on('tool.call', { tool: 'PowerShell' }, ($, e, next) => guardCall($, e.command, () => next(e), guard))
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'git-panel', description: 'Open the git status pane: remotes, staged and unstaged files, branches, diffs' })

    void refresh($)
    $.clock.every(periods.status, () => refresh($))
    if (showGit) {
      void refreshGit($)
      $.clock.every(periods.git, () => refreshGit($))
    }
    // The pane reads only while open.
    $.clock.every(periods.pane, () => refreshPane($))
    return next(e)
  })

  // Each main-loop request: its effort, then fresh context and limits.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (!e.agentId && e.effort !== undefined) await update($, effortAtom, () => String(e.effort))
    schedule($)
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    void refresh($)
    return result
  })

  // Re-read git right after a tool that may touch the repo.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit'].includes(e.tool)) {
      if (showGit) void refreshGit($)
      void refreshPane($)
    }
    // A shell's cd moves the directory Claude works in; a result grows the context.
    schedule($)
    return result
  })

  // A prompt sent, a response or a tool result appended, the context measured or compacted.
  on('prompt.submit', async ($, e, next) => {
    const result = await next(e)
    schedule($)
    return result
  })

  on('session.append', async ($, e, next) => {
    const result = await next(e)
    schedule($)
    return result
  })

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    schedule($)
    return result
  })

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    schedule($)
    return result
  })

  // /model, /effort, /fast and the like.
  on('command.run', async ($, e, next) => {
    const result = await next(e)
    if (['model', 'effort', 'fast', 'clear', 'compact'].includes(e.command)) {
      if (e.command === 'model' || e.command === 'effort') await update($, effortAtom, () => null)
      void refresh($)
    }
    return result
  })

  on('command.run', { command: 'git-panel' }, async $ => {
    await openPane($)
    return { text: 'Git status pane opened.' }
  })

  // A switch of the view, where the engine raises it: the line follows at once.
  on('ui.view', async ($, e, next) => {
    const r = await next(e)
    if (!r.deny) {
      viewing = e.agentId ?? null
      schedule($)
    }
    return r
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) {
      paneOpen = false
      await update($, paneShown, () => false)
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Code } = $.ui.resolve(e)
    const d = await read($, paneData)
    if (!d) return <Text dimColor>Not a git repository, or git is not available.</Text>
    const c = TERMINAL

    // Remotes and branches: at most three rows, ▲ ▼ move through the rest.
    const listHead = (title: string, which: 'remotes' | 'branches', at: number, total: number) => (
      // One line: the title and count, the arrows side by side, then the rows shown.
      <Box flexDirection="row" flexWrap="nowrap">
        <Text bold>{title} ({total}) </Text>
        {total > LIST_ROWS ? (
          <Button key={`up:${which}`} plain dimColor={at === 0} onPress={() => scrollList($, which, -1)}>▲</Button>
        ) : null}
        {total > LIST_ROWS ? (
          <Button key={`down:${which}`} plain dimColor={at + LIST_ROWS >= total} onPress={() => scrollList($, which, 1)}>▼</Button>
        ) : null}
        {total > LIST_ROWS ? <Text color={c.dim}> {at + 1}-{Math.min(total, at + LIST_ROWS)}</Text> : null}
      </Box>
    )
    const rAt = Math.min(await read($, remotesAt), lastPage(d.remotes.length))
    const bAt = Math.min(await read($, branchesAt), lastPage(d.branches.length))

    // ● staged · ◐ partly staged · ○ not staged or untracked · ✕ conflict
    const section = (title: string, icon: string, color: string, files: FileEntry[]) =>
      files.length === 0 ? null : (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color={color}>{title} ({files.length})</Text>
          {files.map(f => (
            <Button key={`f:${title}:${f.path}`} plain onPress={() => pick($, 'file', f.path)}>
              <Text>
                <Text>  </Text>
                <Text color={color}>{icon}</Text> {f.path}
              </Text>
            </Button>
          ))}
        </Box>
      )

    const clean = !d.staged.length && !d.partial.length && !d.unstaged.length && !d.untracked.length && !d.conflicts.length
    const tab = await read($, tabAtom)
    const g = await read($, gitInfo)
    const tabButton = (id: 'status' | 'history' | 'stash', label: string) => (
      <Button key={`tab:${id}`} plain onPress={() => pickTab($, id)}>
        <Text bold={tab === id} underline={tab === id} color={tab === id ? undefined : c.dim}>{label}</Text>
      </Button>
    )

    // The branch line and the tabs stay on every tab, lists and details alike.
    const header = (
      <>
        <Text>
          <Text bold color={c.branch}>⎇ {d.branch}</Text>
          {d.upstream ? <Text color={c.dim}> → {d.upstream}</Text> : null}
          <Text> </Text>
          <Text color={c.ahead}>↑{d.ahead}</Text>
          <Text color={c.dim}>,</Text>
          <Text color={c.behind}>↓{d.behind}</Text>
          {g?.op ? <Text bold color={c.deleted}> {g.op}</Text> : null}
        </Text>
        <Box flexDirection="row" marginTop={1}>
          {tabButton('status', 'Status')}
          <Text color={c.dim}> │ </Text>
          {tabButton('history', `History (${d.commits.length})`)}
          <Text color={c.dim}> │ </Text>
          {tabButton('stash', `Stash (${d.stashes.length})`)}
        </Box>
      </>
    )

    // An entry's details in place of its tab's list: back to the list, the entries
    // before and after it, then its title and patch, which scroll.
    const detailView = (which: Detail, cur: string, newestFirst: boolean, title: string, body: string | null, empty: string) => {
      const list = entriesOf(d, which)
      const at = list.indexOf(cur)
      const [before, after] = newestFirst ? ['newer', 'older'] : ['previous', 'next']
      const first = at <= 0
      const last = at >= list.length - 1
      return (
        <Box flexDirection="column">
          {header}
          <Box flexDirection="row" flexWrap="nowrap" marginTop={1}>
            <Button key="back" plain onPress={() => pick($, which, null)}>
              <Text bold color={c.branch}>← back</Text>
            </Button>
            <Text>   </Text>
            <Button key="prev" plain onPress={() => step($, which, -1)}>
              <Text color={first ? c.dim : undefined}>◀ {before}</Text>
            </Button>
            <Text>  </Text>
            <Button key="next" plain onPress={() => step($, which, 1)}>
              <Text color={last ? c.dim : undefined}>{after} ▶</Text>
            </Button>
            <Text color={c.dim}>   {at + 1}/{list.length}</Text>
          </Box>
          <Box flexDirection="column" overflowY="scroll" marginTop={1}>
            <Text bold wrap="truncate">{title}</Text>
            {body ? <Code source={body} format="diff" /> : <Text dimColor>{empty}</Text>}
          </Box>
        </Box>
      )
    }

    // Stash: the stashes, newest first; one picked shows its files and patch in their
    // place. Nothing here drops or applies one.
    if (tab === 'stash' && d.stash) {
      const s = d.stashes.find(x => x.hash === d.stash)
      return detailView('stash', d.stash, true, `${s?.ref ?? d.stash.slice(0, 7)} ${s?.subject ?? ''}`, d.stashDiff, 'Nothing to show.')
    }
    if (tab === 'stash') {
      return (
        <Box flexDirection="column">
          {header}
          <Box flexDirection="column" overflowY="scroll" marginTop={1}>
            {d.stashes.length === 0 ? <Text dimColor>No stashes.</Text> : null}
            {d.stashes.map(s => (
              <Button key={`s:${s.hash}`} plain onPress={() => pick($, 'stash', s.hash)}>
                <Text wrap="truncate">
                  <Text>  </Text>
                  <Text color={c.stash}>{s.ref}</Text>
                  <Text> {s.subject}</Text>
                  <Text color={c.dim}> · {s.when}</Text>
                </Text>
              </Button>
            ))}
            {d.stashes.length ? (
              <Box marginTop={1}><Text dimColor>Pick a stash to see its changes.</Text></Box>
            ) : null}
          </Box>
        </Box>
      )
    }

    // A commit's signature: ✓ good (G, U), ? signed but not checkable (E: no key or
    // allowed signers), · none (N), ✗ bad, expired or revoked (B, X, Y, R).
    const sigMark = (sig: string) => {
      const [mark, color] =
        sig === 'G' || sig === 'U' ? ['✓', c.added]
        : sig === 'E' ? ['?', c.untracked]
        : sig === 'N' ? ['·', c.dim]
        : sig ? ['✗', c.deleted]
        : [' ', c.dim]
      return <Text color={color}>{mark} </Text>
    }

    // History: the branch's commits, newest first; the ones not pushed yet (↑) in green.
    // One picked shows its message, files and patch in their place.
    if (tab === 'history' && d.commit) {
      const k = d.commits.find(x => x.hash === d.commit)
      return detailView('commit', d.commit, true, `${d.commit} ${k?.subject ?? ''}`, d.commitDiff, 'Nothing to show.')
    }
    if (tab === 'history') {
      const unpushed = d.upstream ? d.ahead : 0
      return (
        <Box flexDirection="column">
          {header}
          <Box marginTop={1}>
            <Text color={c.dim}>
              <Text color={c.added}>✓</Text> signed  <Text color={c.untracked}>?</Text> signed, not checked  <Text color={c.dim}>·</Text> unsigned  <Text color={c.deleted}>✗</Text> bad or expired
            </Text>
          </Box>
          <Box flexDirection="column" overflowY="scroll" marginTop={1}>
            {d.commits.length === 0 ? <Text dimColor>No commits yet.</Text> : null}
            {d.commits.map((k, i) => (
              <Button key={`c:${k.hash}`} plain onPress={() => pick($, 'commit', k.hash)}>
                <Text wrap="truncate">
                  <Text>  </Text>
                  {sigMark(k.sig)}
                  <Text color={i < unpushed ? c.ahead : c.untracked}>{k.hash}</Text>
                  {k.refs ? <Text color={c.branch}> ({k.refs})</Text> : null}
                  <Text> {k.subject}</Text>
                  <Text color={c.dim}> · {k.author}, {k.when}</Text>
                </Text>
              </Button>
            ))}
            {d.commits.length ? (
              <Box marginTop={1}><Text dimColor>Pick a commit to see its changes.</Text></Box>
            ) : null}
          </Box>
        </Box>
      )
    }

    // Status: a file picked shows its diff in place of the lists.
    if (d.selected) return detailView('file', d.selected, false, d.selected, d.diff, 'No changes to show.')

    return (
      <Box flexDirection="column">
        {header}

        <Box flexDirection="column" marginTop={1}>
          {listHead('Remotes', 'remotes', rAt, d.remotes.length)}
          {d.remotes.length === 0 ? <Text dimColor>  none</Text> : null}
          {d.remotes.slice(rAt, rAt + LIST_ROWS).map(r => (
            <Text wrap="truncate">  <Text color={c.branch}>{r.name}</Text> <Text color={c.dim}>{r.url}</Text></Text>
          ))}
        </Box>

        <Box flexDirection="column" marginTop={1}>
          {listHead('Branches', 'branches', bAt, d.branches.length)}
          {d.branches.slice(bAt, bAt + LIST_ROWS).map(b => (
            <Text wrap="truncate">
              {b.current ? <Text color={c.branch} bold>* {b.name}</Text> : <Text>  {b.name}</Text>}
              {b.upstream ? <Text color={c.dim}> → {b.upstream}</Text> : null}
              {b.track ? <Text color={c.untracked}> {b.track}</Text> : null}
            </Text>
          ))}
        </Box>

        <Box marginTop={1}>
          <Text color={c.dim}>
            <Text color={c.added}>●</Text> staged  <Text color={c.partial}>◐</Text> partly staged  <Text color={c.modified}>○</Text> not staged  <Text color={c.untracked}>○</Text> untracked  <Text color={c.deleted}>✕</Text> conflict
          </Text>
        </Box>

        {/* The files and the diff scroll; the header above stays put. */}
        <Box flexDirection="column" overflowY="scroll">
          {clean ? <Box marginTop={1}><Text dimColor>Working tree clean.</Text></Box> : null}
          {section('Conflicts', '✕', c.deleted, d.conflicts)}
          {section('Staged', '●', c.added, d.staged)}
          {section('Partly staged', '◐', c.partial, d.partial)}
          {section('Not staged', '○', c.modified, d.unstaged)}
          {section('Untracked', '○', c.untracked, d.untracked)}

          {clean ? null : (
            <Box marginTop={1}><Text dimColor>Pick a file to see its diff.</Text></Box>
          )}
        </Box>
      </Box>
    )
  })

  const places: Places = { position, gitPosition, order, showGit, look }

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // The band re-runs as the view moves to an agent's transcript and back.
    viewing = e.props.view.agentId ?? null
    if (e.props.hasSurvey) return next(e)
    const rows = await rowsAt($, 'above', places)
    if (!rows.length) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const shown = await read($, paneShown)
    // The git row ends with a button that shows the git pane, or hides it when open.
    return (
      <Box flexDirection="column" paddingLeft={2}>
        {rows.map(row => (
          // The row's text shrinks first, so the button stays on the same line;
          // one line tall, so the shrunk text leaves no blank line under it.
          <Box flexDirection="row" flexWrap="nowrap" height={1} overflow="hidden">
            <Box flexDirection="row" flexShrink={1} overflow="hidden">
              {segmentsOf(row.pieces).map(seg =>
                seg.action ? (
                  <Button key={seg.key} plain onPress={() => runAction($, seg.action!)}>
                    {seg.pieces.map(p => <Text color={p.color} bold={p.bold}>{p.text}</Text>)}
                  </Button>
                ) : (
                  seg.pieces.map(p => <Text color={p.color} bold={p.bold} wrap="truncate">{p.text}</Text>)
                ),
              )}
            </Box>
            {row.isGit ? (
              <Box flexShrink={0} marginLeft={1}>
                <Button key="toggle-git-pane" plain onPress={() => togglePane($)}>
                  <Text color={TERMINAL.dim}>{shown ? '[hide]' : '[show]'}</Text>
                </Button>
              </Box>
            ) : null}
          </Box>
        ))}
      </Box>
    )
  })

  // Below the prompt: the rows, then the engine's hint line under them. Drawn in
  // the hint's place, not the StatusLine's, as only it takes a press (the effort).
  if (position === 'below' || (showGit && gitPosition === 'below')) {
    on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
      if (e.surface !== 'terminal') return next(e)
      const rows = await rowsAt($, 'below', places)
      if (!rows.length) return next(e)
      const { Box, Text, Button } = $.ui.resolve(e)
      const hint = await next(e)
      const shown = await read($, paneShown)
      // As above the prompt: the git row ends with the pane's show / hide button.
      return (
        <Box flexDirection="column">
          {rows.map(row => (
            <Box flexDirection="row" flexWrap="nowrap" height={1} overflow="hidden">
              <Box flexDirection="row" flexShrink={1} overflow="hidden">
                {segmentsOf(row.pieces).map(seg =>
                  seg.action ? (
                    <Button key={seg.key} plain onPress={() => runAction($, seg.action!)}>
                      {seg.pieces.map(p => <Text color={p.color} bold={p.bold}>{p.text}</Text>)}
                    </Button>
                  ) : (
                    seg.pieces.map(p => <Text color={p.color} bold={p.bold} wrap="truncate">{p.text}</Text>)
                  ),
                )}
              </Box>
              {row.isGit ? (
                <Box flexShrink={0} marginLeft={1}>
                  <Button key="toggle-git-pane" plain onPress={() => togglePane($)}>
                    <Text color={TERMINAL.dim}>{shown ? '[hide]' : '[show]'}</Text>
                  </Button>
                </Box>
              ) : null}
            </Box>
          ))}
          {hint}
        </Box>
      )
    })
  }
}
