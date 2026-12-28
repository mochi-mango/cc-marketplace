import { expect, test } from 'claude-code/testing'

const GIT = {
  branch: 'main', ahead: 0, behind: 0, linesAdded: 3, linesRemoved: 1,
  added: 0, modified: 1, deleted: 0, untracked: 0, conflicts: 2, stashes: 0, branches: 1,
  op: 'REBASE 3/7', worktree: 'wt-demo',
}

test('the git row shows its worktree, an operation stopped midway and its conflicts', { options: { position: 'above', gitPosition: 'below' } }, async ($, on) => {
  on('state.get', (_, e, next) => (e.plugin === 'cc-hub' && e.key === 'git' ? { value: { value: GIT, version: 1 } } : next(e)))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>hint</Text>
  })
  const ui = await $.ui.mount({
    plugin: 'cc-hub',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: 'hint' },
  })
  expect(await ui.find({ type: 'Text', text: /^REBASE 3\/7$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^✕2$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^⧉ wt-demo$/ })).toBeDefined()
  await ui.unmount()
})

const RAW = (message: string) => `tree 1\nparent 2\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\n${message}`

function gitOf(on: Parameters<Parameters<typeof test>[1]>[1], message: string, coAuthors: number) {
  let heads = 0
  on('process.run', (_, e) => {
    const argv = e.argv.join(' ')
    const out = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '' } }) as never
    if (argv.includes('rev-parse -q --verify HEAD')) return out(heads++ === 0 ? 'aaa\n' : 'bbb\n')
    if (argv.includes('cat-file commit')) return out(RAW(message))
    if (argv.includes('trailers:key=Co-authored-by')) return out(`${Array(coAuthors).fill('C <c@d>').join('\x1f')}\n`)
    return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
  })
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false } as never }))
  on('clock.after', () => ({ value: undefined }) as never)
}

const guardOn = { options: { guardConventional: true, guardTrailer: true, git: false } }

test('the commit guard tells the model about a subject that is not conventional', guardOn, async ($, on) => {
  gitOf(on, 'added stuff\n', 0)
  const r = await $.tool.call({ tool: 'Bash', command: 'git commit -m "added stuff"' })
  expect(JSON.stringify(r)).toMatch(/not a Conventional Commit/)
})

test('the commit guard catches a blank line after the co-author trailer', guardOn, async ($, on) => {
  gitOf(on, 'feat: x\n\nCo-Authored-By: C <c@d>\n\n', 0)
  const r = await $.tool.call({ tool: 'Bash', command: 'git commit -F msg' })
  expect(JSON.stringify(r)).toMatch(/blank line after the Co-Authored-By/)
})

test('the commit guard passes a good message', guardOn, async ($, on) => {
  gitOf(on, 'feat(cc-hub): x\n\nCo-Authored-By: C <c@d>\n', 1)
  const r = await $.tool.call({ tool: 'Bash', command: 'git commit -F msg' })
  expect(JSON.stringify(r)).not.toMatch(/commit guard/)
})

test('the commit guard is off by default', { options: { git: false } }, async ($, on) => {
  gitOf(on, 'added stuff\n', 0)
  const r = await $.tool.call({ tool: 'Bash', command: 'git commit -m "added stuff"' })
  expect(JSON.stringify(r)).not.toMatch(/commit guard/)
})

test('the git row under the prompt has the show button too', { options: { position: 'above', gitPosition: 'below' } }, async ($, on) => {
  on('state.get', (_, e, next) => (e.plugin === 'cc-hub' && e.key === 'git' ? { value: { value: GIT, version: 1 } } : next(e)))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>hint</Text>
  })
  const opened: string[] = []
  on('ui.panes', () => ({ value: [] }) as never)
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } } as never
  })
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }) as never)
  const ui = await $.ui.mount({
    plugin: 'cc-hub',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: 'hint' },
  })
  expect(await ui.find({ type: 'Text', text: '[show]' })).toBeDefined()
  await ui.press({ key: 'toggle-git-pane' })
  expect(opened).toEqual(['cc-hub-git'])
  await ui.unmount()
})
