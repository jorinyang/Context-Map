// Render the page in a real DOM (jsdom) instead of trusting the template by eye:
// loadState() must produce cards, and an empty or broken payload must not throw.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'

let JSDOM = null
try {
  // jsdom lives in the openmotion checkout on this host; no install step here.
  JSDOM = createRequire('/home/superagent/libs/openmotion/package.json')('jsdom').JSDOM
} catch { JSDOM = null }

const appSource = () => readFile(new URL('../app.js', import.meta.url), 'utf8')

async function boot(payload, options = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'http://127.0.0.1:3082/synapse-context/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  const { window } = dom
  const calls = []
  window.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ?? null })
    return {
      ok: true,
      json: async () => (String(url).endsWith('/cards') ? { cards: payload.cards } : payload.state),
    }
  }
  window.eval(await appSource())
  await new Promise(resolve => setTimeout(resolve, 30))
  return { window, document: window.document, calls }
}

test('the canvas renders one card per session and draws its edges', { skip: JSDOM === null }, async () => {
  const { window } = await boot({
    state: {
      sessions: [
        { sessionId: 's-a', title: 'Chief', x: 40, y: 40, order: 1 },
        { sessionId: 's-b', title: '审计处', x: 520, y: 80, order: 2 },
      ],
      edges: [{ id: 'e-1', from: 's-a', to: 's-b', createdAt: Date.now(), document: { file: '/tmp/handoff.md', bytes: 2048, rounds: 12, createdAt: Date.now() } }],
      lastDocument: null,
    },
    cards: [
      { sessionId: 's-a', title: 'Chief', turns: 54, lastQuestion: '大日志怎么处理', lastConclusion: '只留有效轮次。', filtered: 3, partial: false, missing: false, lastAt: Date.now() },
      { sessionId: 's-b', title: '审计处', turns: 0, lastQuestion: '', lastConclusion: '', filtered: 0, partial: false, missing: false, lastAt: null },
    ],
  })
  const document = window.document
  assert.equal(document.querySelectorAll('.node').length, 2)
  assert.match(document.querySelector('.node strong')?.textContent ?? '', /Chief/)
  // The edge is drawn and the receiver shows its incoming badge.
  assert.equal(document.querySelectorAll('.edge').length, 1)
  assert.equal(document.querySelector('.node.has-input')?.getAttribute('data-card'), 's-b')
  assert.equal(document.querySelector('.banner.is-error'), null)
})

test('an empty canvas renders the hint, not an error', { skip: JSDOM === null }, async () => {
  const { window } = await boot({ state: { sessions: [], edges: [], lastDocument: null }, cards: [] })
  const document = window.document
  assert.equal(document.querySelectorAll('.node').length, 0)
  assert.match(document.querySelector('.empty-state h2')?.textContent ?? '', /画布还是空的/)
  assert.equal(document.querySelector('.banner.is-error'), null)
})

test('a session whose log is gone still renders as a dashed card', { skip: JSDOM === null }, async () => {
  const { window } = await boot({
    state: { sessions: [{ sessionId: 's-x', title: '旧会话', x: 40, y: 40, order: 1 }], edges: [], lastDocument: null },
    cards: [{ sessionId: 's-x', title: '', turns: 0, lastQuestion: '', lastConclusion: '', filtered: 0, partial: false, missing: true, lastAt: null }],
  })
  const document = window.document
  assert.equal(document.querySelectorAll('.node.is-missing').length, 1)
  assert.match(document.querySelector('.node .meta')?.textContent ?? '', /读不到/)
})

test('dragging a card persists the new position', { skip: JSDOM === null }, async () => {
  const { window, document, calls } = await boot({
    state: { sessions: [{ sessionId: 's-a', title: 'Chief', x: 40, y: 40, order: 1 }], edges: [], lastDocument: null },
    cards: [{ sessionId: 's-a', title: 'Chief', turns: 1, lastQuestion: '', lastConclusion: '', filtered: 0, partial: false, missing: false, lastAt: null }],
  })
  const node = document.querySelector('[data-card="s-a"]')
  const inner = node?.querySelector('.conclusion') ?? node
  const fire = (type, target, x, y) => target.dispatchEvent(new window.MouseEvent(type, {
    bubbles: true, clientX: x, clientY: y, button: 0,
  }))
  fire('pointerdown', inner, 100, 100)
  fire('pointermove', document.querySelector('#app'), 200, 160)
  fire('pointerup', document.querySelector('#app'), 200, 160)
  await new Promise(resolve => setTimeout(resolve, 30))
  const patch = calls.find(call => call.method === 'PATCH')
  assert.ok(patch, 'a finished drag must be saved')
  assert.deepEqual(JSON.parse(patch.body), { x: 140, y: 100 })
})

test('dragging from the port onto another card creates the handoff edge', { skip: JSDOM === null }, async () => {
  const { window, document, calls } = await boot({
    state: {
      sessions: [
        { sessionId: 's-a', title: 'Chief', x: 40, y: 40, order: 1 },
        { sessionId: 's-b', title: '审计处', x: 520, y: 40, order: 2 },
      ],
      edges: [],
      lastDocument: null,
    },
    cards: [
      { sessionId: 's-a', title: 'Chief', turns: 2, lastQuestion: '', lastConclusion: '', filtered: 0, partial: false, missing: false, lastAt: null },
      { sessionId: 's-b', title: '审计处', turns: 0, lastQuestion: '', lastConclusion: '', filtered: 0, partial: false, missing: false, lastAt: null },
    ],
  })
  const port = document.querySelector('[data-card="s-a"] [data-port="out"]')
  const target = document.querySelector('[data-card="s-b"]')
  document.elementFromPoint = () => target
  const fire = (type, node, x, y) => node.dispatchEvent(new window.MouseEvent(type, {
    bubbles: true, clientX: x, clientY: y, button: 0,
  }))
  fire('pointerdown', port, 380, 100)
  fire('pointermove', document.querySelector('#app'), 520, 100)
  fire('pointerup', document.querySelector('#app'), 520, 100)
  await new Promise(resolve => setTimeout(resolve, 40))
  const post = calls.find(call => call.method === 'POST' && call.url.endsWith('/edges'))
  assert.ok(post, 'the link drag must create an edge')
  assert.deepEqual(JSON.parse(post.body), { from: 's-a', to: 's-b' })
})

test('an edge label is drawn above the cards, not inside their layer', { skip: JSDOM === null }, async () => {
  const { document } = await boot({
    state: {
      sessions: [{ sessionId: 's-a', title: 'A', x: 40, y: 40, order: 1 }, { sessionId: 's-b', title: 'B', x: 520, y: 40, order: 2 }],
      edges: [{ id: 'e-1', from: 's-a', to: 's-b', createdAt: Date.now(), document: { file: '/tmp/x.md', bytes: 4096, rounds: 3, createdAt: Date.now() } }],
      lastDocument: null,
    },
    cards: [],
  })
  const label = document.querySelector('.edge-labels .edge-label')
  assert.ok(label, 'the byte count lives in the top label layer')
  assert.equal(label.textContent, '4096 字节')
  assert.equal(document.querySelector('.nodes .edge-label'), null)
})

test('the edge follows the card while it is still being dragged', { skip: JSDOM === null }, async () => {
  const { window, document } = await boot({
    state: {
      sessions: [
        { sessionId: 's-a', title: 'Chief', x: 40, y: 40, order: 1 },
        { sessionId: 's-b', title: '审计处', x: 520, y: 200, order: 2 },
      ],
      edges: [{ id: 'e-1', from: 's-a', to: 's-b', createdAt: Date.now(), document: { file: '/tmp/x.md', bytes: 1024, rounds: 2, createdAt: Date.now() } }],
      lastDocument: null,
    },
    cards: [
      { sessionId: 's-a', title: 'Chief', turns: 1, lastQuestion: '', lastConclusion: '', filtered: 0, partial: false, missing: false, lastAt: null },
      { sessionId: 's-b', title: '审计处', turns: 0, lastQuestion: '', lastConclusion: '', filtered: 0, partial: false, missing: false, lastAt: null },
    ],
  })
  const path = () => document.querySelector('.edge-line')?.getAttribute('d') ?? ''
  const startX = d => Number(String(d).match(/^M\s+([-\d.]+)/)?.[1] ?? NaN)
  const before = path()
  assert.ok(before.startsWith('M'), 'the edge is drawn before the drag')
  const node = document.querySelector('[data-card="s-a"]')
  const fire = (type, target, x, y) => target.dispatchEvent(new window.MouseEvent(type, {
    bubbles: true, clientX: x, clientY: y, button: 0,
  }))
  fire('pointerdown', node.querySelector('.meta') ?? node, 100, 100)
  fire('pointermove', document.querySelector('#app'), 220, 160)
  const during = path()
  assert.notEqual(during, before, 'the line must be redrawn while the card moves')
  assert.equal(Math.round(startX(during) - startX(before)), 120, 'the line starts where the dragged card now is')
  fire('pointerup', document.querySelector('#app'), 220, 160)
})
