// The host-side pill: 上下文地图 and 创作地图 must live in dsh-synapse's own pill
// as one radio group, and 创作地图 must select the workbench panel instead of
// opening a page of its own.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'

let JSDOM = null
try {
  JSDOM = createRequire('/home/superagent/libs/openmotion/package.json')('jsdom').JSDOM
} catch { JSDOM = null }

const clientSource = () => readFile(new URL('../client.js', import.meta.url), 'utf8')

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function mount() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div class="dsh-synapse-switch">
      <button type="button" data-view="dialog" class="active">对话</button>
      <button type="button" data-view="map">会话地图</button>
    </div>
    <section class="dsh-synapse-overlay" hidden></section>
    <button type="button" aria-label="WTT 创作工作台">WTT</button>
  </body></html>`, { url: 'http://127.0.0.1:3082/', runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom
  const selected = []
  let panel = null
  const listeners = new Set()
  const layout = {
    selectPanel: id => { selected.push(id); panel = id; for (const fn of listeners) fn() },
    panelInfo: { getSnapshot: () => ({ activePanelId: panel }), subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const ctx = {
    sessions: { list: { getSnapshot: () => ({ ids: [], byId: {} }) } },
    workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
    get: name => (name === 'layout' ? layout : undefined),
    effect: fn => { const dispose = fn(); return dispose },
  }
  window.__ModuleLoader__ = { load: ({ factory }) => { window.__loaded = factory() } }
  window.eval(await clientSource())
  window.__loaded.apply(ctx)
  await wait(30)
  const document = window.document
  return { window, document, selected, setPanel: id => { panel = id; for (const fn of listeners) fn() } }
}

const pillLabels = document => [...document.querySelectorAll('.dsh-synapse-switch button')].map(b => b.textContent)

test('the pill gains 上下文地图 then 创作地图, right after dsh-synapse tabs', { skip: JSDOM === null }, async () => {
  const { document } = await mount()
  assert.deepEqual(pillLabels(document), ['对话', '会话地图', '上下文地图', '创作地图'])
})

test('创作地图 selects the workbench main panel and clears the other tabs', { skip: JSDOM === null }, async () => {
  const { document, selected } = await mount()
  const workbench = [...document.querySelectorAll('.dsh-synapse-switch button')].find(b => b.textContent === '创作地图')
  workbench.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true }))
  assert.deepEqual(selected, ['wtt-creation-workbench'])
  assert.equal(workbench.classList.contains('active'), true)
  assert.equal(document.querySelector('.dsh-synapse-switch button[data-view="dialog"]').classList.contains('active'), false)
  assert.equal(document.querySelector('.dsh-synapse-context-overlay').hidden, true)
})

test('创作地图 follows the panel store when something else selects or leaves it', { skip: JSDOM === null }, async () => {
  const { document, setPanel } = await mount()
  const workbench = [...document.querySelectorAll('.dsh-synapse-switch button')].find(b => b.textContent === '创作地图')
  setPanel('wtt-creation-workbench')
  assert.equal(workbench.classList.contains('active'), true)
  setPanel(null)
  assert.equal(workbench.classList.contains('active'), false)
})

test('上下文地图 and 对话 win over the workbench panel', { skip: JSDOM === null }, async () => {
  const { document, selected, setPanel } = await mount()
  const buttons = [...document.querySelectorAll('.dsh-synapse-switch button')]
  const workbench = buttons.find(b => b.textContent === '创作地图')
  workbench.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true }))
  // 对话: the workbench panel must be released, not left behind the overlay.
  const dialog = document.querySelector('.dsh-synapse-switch button[data-view="dialog"]')
  dialog.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true }))
  assert.equal(selected.at(-1), null)
  assert.equal(workbench.classList.contains('active'), false)

  // 上下文地图: overlay up, workbench off, and the pill keeps one selection.
  const context = buttons.find(b => b.textContent === '上下文地图')
  context.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true }))
  assert.equal(document.querySelector('.dsh-synapse-context-overlay').hidden, false)
  assert.equal(context.classList.contains('active'), true)
  assert.equal(workbench.classList.contains('active'), false)
  assert.equal(dialog.classList.contains('active'), false)
})

test('the pill keeps exactly one selected tab when the panel store drives it', { skip: JSDOM === null }, async () => {
  const { document, setPanel } = await mount()
  const active = () => [...document.querySelectorAll('.dsh-synapse-switch button')].filter(b => b.classList.contains('active')).map(b => b.textContent)
  setPanel('wtt-creation-workbench')
  assert.deepEqual(active(), ['创作地图'])
  // dsh-synapse reselecting 对话 must not leave 创作地图 highlighted next to it.
  const dialog = document.querySelector('.dsh-synapse-switch button[data-view="dialog"]')
  dialog.classList.add('active')
  setPanel(null)
  assert.deepEqual(active(), ['对话'])
})

test('the workbench gets no sidebar row of its own', { skip: JSDOM === null }, async () => {
  const { document } = await mount()
  const css = [...document.querySelectorAll('style')].map(style => style.textContent).join('\n')
  assert.match(css, /button\[aria-label="WTT 创作工作台"\]\{display:none!important\}/)
})
