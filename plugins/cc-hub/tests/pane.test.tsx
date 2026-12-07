import { expect, test } from 'claude-code/testing'

const PANE_DATA = {
  branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0,
  remotes: [{ name: 'origin', url: 'git@example.com:me/repo.git' }],
  staged: [], partial: [], unstaged: [], untracked: [], conflicts: [],
  branches: [{ name: 'main', current: true, upstream: 'origin/main', track: '[ahead 1]' }],
  selected: null, diff: null,
  commits: [
    { hash: 'b3ea476', author: 'Me', when: '2 hours ago', refs: 'HEAD -> main', subject: 'chore: release 0.2.0' },
    { hash: 'e1a9c15', author: 'Me', when: '3 hours ago', refs: 'origin/main', subject: 'feat: clickable pieces' },
  ],
  commit: null, commitDiff: null,
}

const PANE = {
  plugin: 'cc-hub',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'cc-hub-git',
  props: { title: 'Git status', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

test('the git pane has a history tab listing the branch commits', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.plugin === 'cc-hub' && e.key === 'pane' ? { value: { value: PANE_DATA, version: 1 } } : next(e))

  const status = await $.ui.mount(PANE)
  expect(await status.find({ type: 'Text', text: /Remotes/ })).toBeDefined()
  expect(await status.find({ type: 'Text', text: /release 0\.2\.0/ })).toBeUndefined()
  await status.press({ key: 'tab:history' })
  expect(await status.find({ type: 'Text', text: /release 0\.2\.0/ })).toBeDefined()
  expect(await status.find({ type: 'Button', key: 'c:e1a9c15' })).toBeDefined()
  expect(await status.find({ type: 'Text', text: /Remotes/ })).toBeUndefined()
  await status.unmount()
})
