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

export type FileEntry = { path: string; code: string }

export type GitPaneData = {
  branch: string
  upstream: string | null
  ahead: number
  behind: number
  remotes: { name: string; url: string }[]
  staged: FileEntry[]
  partial: FileEntry[]
  unstaged: FileEntry[]
  untracked: FileEntry[]
  conflicts: FileEntry[]
  branches: { name: string; current: boolean; upstream: string; track: string }[]
  selected: string | null
  diff: string | null
  commits: { hash: string; author: string; when: string; refs: string; subject: string }[]
  commit: string | null
  commitDiff: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'cc-hub': { data: SlData | null; effort: string | null; git: GitInfo | null; pane: GitPaneData | null; selected: string | null; remotesAt: number; branchesAt: number; paneShown: boolean; tab: 'status' | 'history'; commit: string | null }
  }
}
