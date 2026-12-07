import { expect, test } from 'claude-code/testing'

const DATA = {
  model: 'Opus 5.5',
  effort: 'high',
  fast: true,
  root: 'D:/repos/demo',
  startedAt: 0,
  now: 60_000,
  ctxPercent: 10,
  ctxTokens: 20_000,
  ctxWindow: 200_000,
  fiveHour: { percent: 20, resetsAt: null },
  sevenDay: { percent: 40, resetsAt: null },
}

test('the line under the prompt runs /model, /effort, /fast, /context and /usage', { options: { position: 'below', git: false } }, async ($, on) => {
  on('state.get', (_, e, next) => (e.plugin === 'cc-hub' && e.key === 'data' ? { value: { value: DATA, version: 1 } } : next(e)))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>? for shortcuts</Text>
  })
  const ran: string[] = []
  on('command.run', (_, e) => {
    ran.push(e.command)
    return { text: '' }
  })
  const filled: string[] = []
  on('prompt.fill', (_, e) => {
    filled.push(e.text)
    return { isFilled: true, text: e.text, cursor: e.text.length }
  })

  const ui = await $.ui.mount({
    plugin: 'cc-hub',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
  })
  expect(await ui.find({ type: 'Text', text: /shortcuts/ })).toBeDefined()
  await ui.press({ key: 'run-model' })
  await ui.press({ key: 'run-effort' })
  for (const key of ['run-fast', 'run-context', 'run-usage', 'run-usage-2']) await ui.press({ key })
  expect(ran).toEqual(['model', 'effort', 'fast', 'context', 'usage', 'usage'])
  expect(filled).toEqual([])
  await ui.unmount()
})

test('an agent in view shows its model under the prompt', { options: { position: 'below', git: false } }, async ($, on) => {
  on('state.get', (_, e, next) => (e.plugin === 'cc-hub' && e.key === 'data' ? { value: { value: DATA, version: 1 } } : next(e)))
  on('agent.list', () => ({
    value: [{ id: 'a1', label: 'Explore', name: 'scout', model: 'claude-haiku-5-5', tokenCount: 50_000, contextWindowSize: 200_000 }] as never,
  }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const band = await $.ui.mount({
    plugin: 'cc-hub',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: { agentId: 'a1' } },
  })
  const hint = await $.ui.mount({
    plugin: 'cc-hub',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
  })
  expect(await hint.find({ type: 'Text', text: /Haiku 5\.5/ })).toBeDefined()
  expect(await hint.find({ type: 'Text', text: /scout/ })).toBeDefined()
  expect(await hint.find({ type: 'Button', key: 'run-model' })).toBeUndefined()
  await hint.unmount()
  await band.unmount()
})
