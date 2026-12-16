import { expect, test } from 'claude-code/testing'

const PANE_DATA = {
  branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0,
  remotes: [{ name: 'origin', url: 'git@example.com:me/repo.git' }],
  staged: [], partial: [], unstaged: [], untracked: [], conflicts: [],
  branches: [{ name: 'main', current: true, upstream: 'origin/main', track: '[ahead 1]' }],
  selected: null, diff: null,
  commits: [
    { hash: 'b3ea476', author: 'Me', when: '2 hours ago', refs: 'HEAD -> main', subject: 'chore: release 0.2.0', sig: 'G' },
    { hash: 'e1a9c15', author: 'Me', when: '3 hours ago', refs: 'origin/main', subject: 'feat: clickable pieces', sig: 'N' },
  ],
  commit: null, commitDiff: null,
  stashes: [{ ref: 'stash@{0}', hash: 'f00dfeed', when: '5 minutes ago', subject: 'WIP on main: b3ea476 chore: release 0.2.0' }],
  stash: null, stashDiff: null,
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

test('the branch list moves a page of three at a time', async ($, on) => {
  const branches = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(n => ({ name: `br-${n}`, current: n === 'a', upstream: '', track: '' }))
  on('state.get', (_, e, next) =>
    e.plugin === 'cc-hub' && e.key === 'pane' ? { value: { value: { ...PANE_DATA, branches }, version: 1 } } : next(e))

  const ui = await $.ui.mount(PANE)
  const shows = async (name: string) => (await ui.find({ type: 'Text', text: new RegExp(`${name}$`) })) !== undefined
  expect(await ui.find({ type: 'Text', text: /1-3/ })).toBeDefined()
  expect(await shows('br-c')).toBe(true)
  expect(await shows('br-d')).toBe(false)

  await ui.press({ key: 'down:branches' })
  expect(await ui.find({ type: 'Text', text: /4-6/ })).toBeDefined()
  expect(await shows('br-d')).toBe(true)
  expect(await shows('br-c')).toBe(false)

  await ui.press({ key: 'down:branches' })
  expect(await ui.find({ type: 'Text', text: /7-7/ })).toBeDefined()
  expect(await shows('br-g')).toBe(true)

  await ui.press({ key: 'down:branches' })
  expect(await shows('br-g')).toBe(true)

  await ui.press({ key: 'up:branches' })
  expect(await ui.find({ type: 'Text', text: /4-6/ })).toBeDefined()
  await ui.unmount()
})

test('the history tab marks signed and unsigned commits', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.plugin === 'cc-hub' && e.key === 'pane' ? { value: { value: PANE_DATA, version: 1 } } : next(e))
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab:history' })
  expect(await ui.find({ type: 'Text', text: /^✓ $/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^· $/ })).toBeDefined()
  await ui.unmount()
})

test('the stash tab lists the stashes, with no drop or apply', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.plugin === 'cc-hub' && e.key === 'pane' ? { value: { value: PANE_DATA, version: 1 } } : next(e))
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /Stash \(1\)/ })).toBeDefined()
  await ui.press({ key: 'tab:stash' })
  expect(await ui.find({ type: 'Text', text: /stash@\{0\}/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 's:f00dfeed' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /drop|apply/i })).toBeUndefined()
  await ui.unmount()
})

test('a picked commit shows in place of the list, with back and its neighbours', async ($, on) => {
  const picked = { ...PANE_DATA, commit: 'b3ea476', commitDiff: 'diff --git a/x b/x\n+one\n' }
  on('state.get', (_, e, next) =>
    e.plugin === 'cc-hub' && e.key === 'pane' ? { value: { value: picked, version: 1 } }
    : e.plugin === 'cc-hub' && e.key === 'tab' ? { value: { value: 'history', version: 1 } }
    : next(e))
  const set: unknown[] = []
  on('state.set', (_, e, next) => {
    if (e.plugin === 'cc-hub' && e.key === 'commit') set.push(e.value)
    return next(e)
  })
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /^b3ea476 chore: release 0\.2\.0$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /1\/2/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'c:e1a9c15' })).toBeUndefined()
  await ui.press({ key: 'prev' })
  await ui.press({ key: 'next' })
  await ui.press({ key: 'back' })
  expect(set).toEqual(['e1a9c15', null])
  await ui.unmount()
})
