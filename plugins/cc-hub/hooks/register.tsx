import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { GitInfo, SlData } from '../types'

// cc-hub: the status line and the git row in one plugin.
//
//   ⎇ main +0,-0 +0,~0,-0,?0 ↑0,↓0 ≡ 0 ⌥ 0                     (above the prompt)
//   Opus 5.5 high ϟ │ claude-statusline │ 1h 5m │ ► auto
//   ctx ▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱ 42% (84k/200k) │ 5h ▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱ 67% (1h 16m) │ 7d ...
//
// The status line draws below the prompt (where a statusline command sits) or
// above it, under the git row. Terminal colors are ansi256 0-15, so the
// terminal's theme decides them.

const REFRESH_MS = 5000
const DEBOUNCE_MS = 250
const GIT_REFRESH_MS = 4000

const data = atom({ plugin: 'cc-hub', key: 'data' } as const, null)
// The effort the last main-loop request carried; null before the first.
const effortAtom = atom({ plugin: 'cc-hub', key: 'effort' } as const, null)
const gitInfo = atom({ plugin: 'cc-hub', key: 'git' } as const, null)

// ── colors ──────────────────────────────────────────────────────────────────
const RED = 'ansi256(1)'
const GREEN = 'ansi256(2)'
const YELLOW = 'ansi256(3)'
const MAGENTA = 'ansi256(5)'
const CYAN = 'ansi256(6)'
const GRAY = 'ansi256(8)'
const BRIGHT_BLUE = 'ansi256(12)'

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
type Piece = { text: string; color?: string; bold?: boolean }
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

function meter(label: string, pct: number | null | undefined, extra: string, style: BarStyle): Piece[] {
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

const joinParts = (parts: Piece[][]): Piece[] => parts.flatMap((p, i) => (i ? [SEP, ...p] : p))

async function buildLines($: EngineInterface, { bar: barStyle, fullPath }: Look): Promise<Piece[][] | null> {
  const d = await read($, data)
  if (!d) return null
  const mode = await read($, { plugin: 'engine', key: 'mode' })

  const shown = fullPath ? d.root.replace(/\\/g, '/') : baseName(d.root)
  const modeLook = mode ? (MODES[mode] ?? ['○', mode, GRAY]) : null

  const line1: Piece[][] = []
  // fast: a bolt right after the effort
  if (d.model)
    line1.push([
      { text: '👾 ' },
      { text: d.effort ? `${d.model} ${d.effort}` : d.model, color: BRIGHT_BLUE },
      ...(d.fast ? [{ text: ' ϟ', color: YELLOW, bold: true }] : []),
    ])
  if (shown) line1.push([{ text: shown, color: GREEN, bold: true }])
  line1.push([{ text: fmtSpan(d.now - d.startedAt, true), color: GRAY }])
  if (modeLook) line1.push([{ text: `${modeLook[0]} ${modeLook[1]}`, color: modeLook[2] }])

  const ctxExtra = d.ctxTokens != null && d.ctxWindow ? `${fmtTokens(d.ctxTokens)}/${fmtTokens(d.ctxWindow)}` : ''
  const line2: Piece[][] = [
    meter('ctx', d.ctxPercent, ctxExtra, barStyle),
    meter('5h', d.fiveHour?.percent, fmtLeft(d.fiveHour?.resetsAt ?? null, d.now), barStyle),
    meter('7d', d.sevenDay?.percent, fmtLeft(d.sevenDay?.resetsAt ?? null, d.now), barStyle),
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
    sp,
    { text: `+${g.linesAdded}`, color: c.plus }, comma, { text: `-${g.linesRemoved}`, color: c.minus }, sp,
    { text: `+${g.added}`, color: c.added }, comma, { text: `~${g.modified}`, color: c.modified }, comma,
    { text: `-${g.deleted}`, color: c.deleted }, comma, { text: `?${g.untracked}`, color: c.untracked }, sp,
    { text: `↑${g.ahead}`, color: c.ahead }, comma, { text: `↓${g.behind}`, color: c.behind }, sp,
    { text: `≡ ${g.stashes}`, color: c.stash }, sp,
    { text: `⌥ ${g.branches}`, color: c.branches },
  ]
}

// ── git row: colors ────────────────────────────────────────────────────────────────
type GitColors = {
  branch: string; branches: string; plus: string; added: string; ahead: string
  modified: string; stash: string; minus: string; deleted: string
  untracked: string; behind: string; dim: string
}

// purple: branch, branches · green: added, push (↑) · blue: modified, stash
// red: deleted · yellow: untracked, pull (↓)
// The terminal's own 16 colors: the terminal theme decides the shades.
const TERMINAL: GitColors = {
  branch: 'ansi256(5)', branches: 'ansi256(5)', plus: 'ansi256(2)', added: 'ansi256(2)', ahead: 'ansi256(2)',
  modified: 'ansi256(4)', stash: 'ansi256(4)', minus: 'ansi256(1)', deleted: 'ansi256(1)',
  untracked: 'ansi256(3)', behind: 'ansi256(3)', dim: 'ansi256(8)',
}



// ── git row: reading ─────────────────────────────────────────────────────────────────────
type Run = (argv: readonly string[]) => Promise<{ exitCode: number; stdout: string }>

const splitLines = (s: string) => s.split(/\r?\n/).filter(l => l.length > 0)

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

async function readGit(run: Run): Promise<GitInfo | null> {
  const status = await run(['git', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'])
  if (status.exitCode !== 0) return null

  const g: GitInfo = {
    branch: '', ahead: 0, behind: 0, linesAdded: 0, linesRemoved: 0,
    added: 0, modified: 0, deleted: 0, untracked: 0, conflicts: 0, stashes: 0, branches: 0,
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
  if (g.branch === '(detached)') g.branch = `⌀ ${oid.slice(0, 7)}`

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

const same = (x: GitInfo | null, y: GitInfo | null) => JSON.stringify(x) === JSON.stringify(y)

let gitBusy = false

async function refreshGit($: EngineInterface) {
  if (gitBusy) return
  gitBusy = true
  try {
    const run: Run = argv =>
      $.process.run(argv, { timeoutMs: 10_000 }).catch(() => ({ exitCode: 1, stdout: '' }))
    const g = await readGit(run)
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

async function rowsAt($: EngineInterface, place: Place, { position, gitPosition, order, showGit, look }: Places): Promise<Piece[][]> {
  const git = showGit && gitPosition === place ? await buildGitLine($) : null
  const status = position === place ? ((await buildLines($, look)) ?? []) : []
  const gitRows = git ? [git] : []
  return order === 'status-first' ? [...status, ...gitRows] : [...gitRows, ...status]
}

// ── module ──────────────────────────────────────────────────────────────────
export const register: Register = (on, options) => {
  const position = options.position === 'above' ? 'above' : 'below'
  const gitPosition = options.gitPosition === 'below' ? 'below' : 'above'
  const order = options.order === 'status-first' ? 'status-first' : 'git-first'
  const barCells = Math.max(0, Math.floor(Number(options.bar ?? 15) || 0))
  const fullPath = options.fullPath === true
  const showGit = options.git !== false
  const [full, empty] = BAR_STYLES[String(options.barStyle ?? 'slim')] ?? BAR_STYLES.slim!
  const look: Look = { bar: { cells: barCells, full, empty }, fullPath }

  on('session.start', async ($, e, next) => {
    void refresh($)
    $.clock.every(REFRESH_MS, () => refresh($))
    if (showGit) {
      void refreshGit($)
      $.clock.every(GIT_REFRESH_MS, () => refreshGit($))
    }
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
    if (showGit && ['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit'].includes(e.tool)) void refreshGit($)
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

  const places: Places = { position, gitPosition, order, showGit, look }

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || e.props.view.agentId) return next(e)
    const rows = await rowsAt($, 'above', places)
    if (!rows.length) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column" paddingLeft={2}>
        {rows.map(row => (
          <Text wrap="truncate">
            {row.map(p => <Text color={p.color} bold={p.bold}>{p.text}</Text>)}
          </Text>
        ))}
      </Box>
    )
  })

  // Below the prompt, where a statusline command's output sits (it is not drawn).
  if (position === 'below' || (showGit && gitPosition === 'below')) {
    on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
      // Up to five rows; fewer where the screen has no room for more.
      const rows = (await rowsAt($, 'below', places)).slice(0, e.props.maxRows)
      if (!rows.length) return next(e)
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          {rows.map(row => (
            <Text wrap="truncate">
              {row.map(p => <Text color={p.color} bold={p.bold}>{p.text}</Text>)}
            </Text>
          ))}
        </Box>
      )
    })
  }
}
