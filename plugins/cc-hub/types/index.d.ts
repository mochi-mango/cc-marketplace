export type SlData = {
  model: string
  effort: string | null
  fast: boolean
  root: string
  startedAt: number
  now: number
  ctxPercent: number | null
  ctxTokens: number | null
  ctxWindow: number | null
  fiveHour: { percent: number; resetsAt: string | null } | null
  sevenDay: { percent: number; resetsAt: string | null } | null
}

export type GitInfo = {
  branch: string
  ahead: number
  behind: number
  linesAdded: number
  linesRemoved: number
  added: number
  modified: number
  deleted: number
  untracked: number
  conflicts: number
  stashes: number
  branches: number
}

declare module 'claude-code' {
  interface PluginState {
    'cc-hub': { data: SlData | null; effort: string | null; git: GitInfo | null }
  }
}
