// The 上下文地图 canvas. One card per conversation, placed anywhere on an
// infinite canvas; an edge from A to B means "B receives A's accumulated
// context brief", written to the handoff folder when the edge is drawn.
//
// The page runs inside the DSH overlay iframe: the parent sends the session
// catalogue, the page keeps the map in the plugin's own API.
const CARD_WIDTH = 340

const state = {
  catalog: [],
  sessions: [],
  edges: [],
  cards: new Map(),
  lastDocument: null,
  view: { x: 40, y: 40, zoom: 1 },
  query: '',
  picking: false,
  busy: false,
  error: '',
  notice: '',
  selectedEdge: null,
  drag: null,
  link: null,
  pan: null,
}

const app = document.querySelector('#app')
// The page lives at /synapse-context/, so a page-relative prefix resolves to
// /synapse-context/api whatever mount path the deployment uses.
const API = 'api'

function post(type, payload = {}) {
  if (window.parent === window) return
  window.parent.postMessage({ source: 'dsh-synapse-context', type, ...payload }, window.location.origin)
}

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    headers: { 'content-type': 'application/json' },
    cache: 'no-store',
    ...options,
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body?.error ?? `请求失败（${response.status}）`)
  return body
}

const escapeHtml = value => String(value ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

/** Session ids and edge ids only carry safe characters; keep the selectors literal. */
const cssEscape = value => String(value ?? '').replaceAll(/["\\]/g, '')

const timeText = value => (value === null || value === undefined || Number.isNaN(Number(value))
  ? '—'
  : new Date(Number(value)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))

function setError(error) {
  state.error = error instanceof Error ? error.message : String(error ?? '')
  state.notice = ''
  render()
}

async function loadState() {
  const [map, cardBody] = await Promise.all([api('/state'), api('/cards')])
  state.sessions = Array.isArray(map.sessions) ? map.sessions : []
  state.edges = Array.isArray(map.edges) ? map.edges : []
  state.lastDocument = map.lastDocument ?? null
  const cards = new Map()
  for (const card of Array.isArray(cardBody.cards) ? cardBody.cards : []) cards.set(card.sessionId, card)
  state.cards = cards
  if (state.selectedEdge !== null && !state.edges.some(edge => edge.id === state.selectedEdge)) state.selectedEdge = null
  render()
}

const nodeOf = sessionId => state.sessions.find(row => row.sessionId === sessionId)
const cardOf = sessionId => state.cards.get(sessionId)

function incoming(sessionId) {
  return state.edges.filter(edge => edge.to === sessionId).length
}

/* ---------------------------------------------------------------- rendering */

/** A card being dragged follows the pointer; its stored row still has the old spot. */
function liveNode(sessionId) {
  const row = nodeOf(sessionId)
  if (row === undefined) return undefined
  const drag = state.drag
  if (drag !== null && drag.sessionId === sessionId && drag.nextX !== undefined && drag.nextY !== undefined) {
    return { ...row, x: drag.nextX, y: drag.nextY }
  }
  return row
}

function edgePath(from, to) {
  const source = liveNode(from)
  const target = liveNode(to)
  if (source === undefined || target === undefined) return ''
  const fromElement = document.querySelector(`[data-card="${cssEscape(from)}"]`)
  const toElement = document.querySelector(`[data-card="${cssEscape(to)}"]`)
  const fromHeight = fromElement instanceof HTMLElement ? fromElement.offsetHeight : 150
  const toHeight = toElement instanceof HTMLElement ? toElement.offsetHeight : 150
  const sx = source.x + CARD_WIDTH
  const sy = source.y + fromHeight / 2
  // Aim at the target's left edge when it sits to the right, otherwise at its
  // right edge so the path never cuts back across its own card.
  const toTheRight = target.x + CARD_WIDTH / 2 > source.x + CARD_WIDTH / 2
  const tx = toTheRight ? target.x : target.x + CARD_WIDTH
  const ty = target.y + toHeight / 2
  const bend = Math.max(60, Math.abs(tx - sx) / 2)
  const direction = toTheRight ? 1 : -1
  return `M ${sx} ${sy} C ${sx + bend * direction} ${sy}, ${tx - bend * direction} ${ty}, ${tx} ${ty}`
}

function drawEdges() {
  const svg = document.querySelector('.edges')
  if (!(svg instanceof Element)) return
  svg.innerHTML = state.edges.map(edge => {
    const path = edgePath(edge.from, edge.to)
    if (path === '') return ''
    const active = edge.id === state.selectedEdge
    const bytes = edge.document === null ? 0 : edge.document.bytes
    return `<g class="edge${active ? ' is-active' : ''}" data-edge="${escapeHtml(edge.id)}">
      <path class="edge-hit" d="${path}"></path>
      <path class="edge-line" d="${path}"></path>
    </g>`
  }).join('') + (state.link === null ? '' : `<path class="edge-line is-draft" d="${state.link.path}"></path>`)
  const labels = document.querySelector('.edge-labels')
  if (labels instanceof Element) {
    // The chip around the byte count is the reliable click target: an SVG line
    // is hard to hit, a small rounded label is not.
    labels.innerHTML = state.edges.map(edge => `<g class="edge-chip" data-edge="${escapeHtml(edge.id)}"><rect rx="7"></rect><text class="edge-label"></text></g>`).join('')
  }
  drawEdgeLabels()
}

/** Place each label at the middle of its curve, above the line. */
function drawEdgeLabels() {
  for (const edge of state.edges) {
    const chip = document.querySelector(`.edge-chip[data-edge="${cssEscape(edge.id)}"]`)
    if (!(chip instanceof Element)) continue
    const text = chip.querySelector('.edge-label')
    const rect = chip.querySelector('rect')
    if (!(text instanceof Element) || !(rect instanceof Element)) continue
    const source = liveNode(edge.from)
    const target = liveNode(edge.to)
    if (source === undefined || target === undefined) continue
    const fromElement = document.querySelector(`[data-card="${cssEscape(edge.from)}"]`)
    const toElement = document.querySelector(`[data-card="${cssEscape(edge.to)}"]`)
    const fromHeight = fromElement instanceof HTMLElement ? fromElement.offsetHeight : 150
    const toHeight = toElement instanceof HTMLElement ? toElement.offsetHeight : 150
    const mx = (source.x + CARD_WIDTH + target.x) / 2
    const my = (source.y + fromHeight / 2 + target.y + toHeight / 2) / 2
    const label = edge.document === null ? '链路' : `${edge.document.bytes} 字节`
    text.textContent = label
    // Put the chip just above the line, centred on its midpoint.
    const width = 14 + label.length * 7
    const height = 18
    const left = mx - width / 2
    const top = my - height - 2
    rect.setAttribute('x', String(left))
    rect.setAttribute('y', String(top))
    rect.setAttribute('width', String(width))
    rect.setAttribute('height', String(height))
    text.setAttribute('x', String(mx))
    text.setAttribute('y', String(top + 13))
    text.setAttribute('text-anchor', 'middle')
  }
}

function cardHtml(session, index) {
  const card = cardOf(session.sessionId) ?? {}
  const meta = card.missing === true
    ? '会话日志读不到（可能已归档）'
    : `第 ${card.turns ?? 0} 轮 · 最近 ${timeText(card.lastAt)}${card.partial === true ? ' · 日志过大，只读了一部分' : ''}`
  const conclusion = typeof card.lastConclusion === 'string' && card.lastConclusion !== ''
    ? `<p class="conclusion">${escapeHtml(card.lastConclusion)}</p>`
    : ''
  const question = typeof card.lastQuestion === 'string' && card.lastQuestion !== ''
    ? `<p class="question">最近一问：${escapeHtml(card.lastQuestion)}</p>`
    : ''
  const incomingCount = incoming(session.sessionId)
  return `<article class="node${card.missing === true ? ' is-missing' : ''}${incomingCount > 0 ? ' has-input' : ''}"
      data-card="${escapeHtml(session.sessionId)}" style="left:${session.x}px;top:${session.y}px;width:${CARD_WIDTH}px">
    <header>
      <span class="index">${index + 1}</span>
      <strong title="${escapeHtml(session.sessionId)}">${escapeHtml(card.title || session.title || session.sessionId)}</strong>
      ${incomingCount > 0 ? `<span class="badge" title="有 ${incomingCount} 条上下文接入">← ${incomingCount}</span>` : ''}
      <button type="button" class="ghost" data-action="remove" data-session="${escapeHtml(session.sessionId)}" title="从画布移除（连同它的连线）">移除</button>
    </header>
    <p class="meta">${escapeHtml(meta)}</p>
    ${question}${conclusion}
    <footer>
      <span class="hint">拖右上圆点到另一个会话，把上下文交接过去</span>
      <button type="button" class="ghost" data-action="compose-one" data-session="${escapeHtml(session.sessionId)}">最新结论单</button>
    </footer>
    <span class="port out" data-port="out" data-session="${escapeHtml(session.sessionId)}" title="从这里拖一条线到接收方"></span>
    <span class="port in" title="接收方"></span>
  </article>`
}

function deliveryLine(edge) {
  const delivery = edge.delivery
  if (delivery === null || delivery === undefined) return '<p class="meta">还没有投递给接收方</p>'
  if (delivery.ok === true) return `<p class="meta delivered">已投递到接收方会话 · ${timeText(delivery.at)}</p>`
  return `<p class="meta failed">投递失败：${escapeHtml(delivery.error || '未知原因')}</p>`
}

function edgePanel() {
  const edge = state.edges.find(item => item.id === state.selectedEdge)
  if (edge === undefined) return ''
  const from = cardOf(edge.from)?.title || nodeOf(edge.from)?.title || edge.from
  const to = cardOf(edge.to)?.title || nodeOf(edge.to)?.title || edge.to
  const document = edge.document
  return `<section class="edge-panel">
    <header><strong>${escapeHtml(from)} → ${escapeHtml(to)}</strong><button type="button" class="ghost" data-action="close-edge">×</button></header>
    ${document === null
      ? '<p class="meta">这条连线还没有交接单</p>'
      : `<code>${escapeHtml(document.file)}</code><p class="meta">第 ${document.revision ?? 1} 版 · ${document.rounds} 轮 · ${document.bytes} 字节 · ${timeText(document.createdAt)}<br>重生成会覆盖同一个文件，接收方每次读到的都是最新版</p>`}
    ${deliveryLine(edge)}
    <div class="edge-actions">
      <button type="button" data-action="regenerate" data-edge="${escapeHtml(edge.id)}">按最新内容重生成</button>
      ${edge.delivery !== null && edge.delivery.ok !== true ? `<button type="button" data-action="deliver" data-edge="${escapeHtml(edge.id)}">重试投递</button>` : ''}
      <button type="button" class="danger" data-action="delete-edge" data-edge="${escapeHtml(edge.id)}">删除连线</button>
    </div>
  </section>`
}

function picker() {
  if (!state.picking) return ''
  const onMap = new Set(state.sessions.map(row => row.sessionId))
  const query = state.query.trim().toLowerCase()
  const items = state.catalog
    .filter(item => !onMap.has(item.sessionId))
    .filter(item => query === '' || String(item.title).toLowerCase().includes(query) || item.sessionId.includes(query))
    .slice(0, 60)
  return `<section class="picker"><header><strong>把会话放到画布上</strong><button type="button" class="ghost" data-action="close-picker" aria-label="关闭">×</button></header>
    <input data-filter placeholder="搜索会话标题或编号" value="${escapeHtml(state.query)}" aria-label="搜索会话">
    <div class="picker-list">${items.map(item => `<button type="button" data-action="add" data-session="${escapeHtml(item.sessionId)}" data-title="${escapeHtml(item.title)}"><span>${escapeHtml(item.title)}</span><i>${escapeHtml(item.workspaceTitle ?? '')}</i></button>`).join('') || '<p class="empty">没有可加入的会话</p>'}</div>
  </section>`
}

function render() {
  const count = state.sessions.length
  const view = state.view
  app.innerHTML = `<main class="shell">
    <header class="topbar">
      <div class="brand"><span class="dot"></span><strong>上下文地图</strong><span class="sub">每个会话一张卡；从一张卡拉线到另一张，把上下文交接过去</span></div>
      <div class="actions">
        <button type="button" data-action="open-picker">＋ 加入会话</button>
        <button type="button" data-action="fit">还原视图</button>
        <button type="button" data-action="zoom-out" title="缩小">−</button>
        <span class="zoom">${Math.round(view.zoom * 100)}%</span>
        <button type="button" data-action="zoom-in" title="放大">＋</button>
        <button type="button" class="primary" data-action="compose" ${count === 0 || state.busy ? 'disabled' : ''}>全部合并</button>
      </div>
    </header>
    ${state.error !== '' ? `<div class="banner is-error" role="alert"><span>${escapeHtml(state.error)}</span><button type="button" class="ghost" data-action="dismiss">×</button></div>` : ''}
    ${state.notice !== '' ? `<div class="banner" role="status"><span>${escapeHtml(state.notice)}</span><button type="button" class="ghost" data-action="dismiss">×</button></div>` : ''}
    <section class="stage" data-stage>
      <div class="world" data-world style="transform: translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})">
        <svg class="edges" aria-hidden="true"></svg>
        <div class="nodes">${state.sessions.map(cardHtml).join('')}</div>
        <svg class="edge-labels" aria-hidden="true"></svg>
      </div>
      ${count === 0 ? `<div class="empty-state"><h2>画布还是空的</h2><p>点右上角「＋ 加入会话」把要串联的会话放进来，拖卡摆放位置，再从一张卡的圆点拉线到另一张卡。</p></div>` : ''}
      <p class="canvas-hint">拖动空白处平移画布 · 拖动卡片换位置 · 圆点拉线建立交接</p>
    </section>
    ${edgePanel()}
    ${picker()}
  </main>`
  drawEdges()
}

/* ------------------------------------------------------------------ actions */

async function addSession(sessionId, title, x, y) {
  state.busy = true
  try {
    await api('/sessions', { method: 'POST', body: JSON.stringify({ sessionId, title, x, y }) })
    await loadState()
    state.notice = `已放到画布上：${title || sessionId}`
    state.query = ''
    state.picking = false
  } catch (error) { setError(error) } finally { state.busy = false; render() }
}

async function removeSession(sessionId) {
  state.busy = true
  try {
    const result = await api(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
    await loadState()
    state.notice = result.removedEdges > 0 ? `已移除，并删掉 ${result.removedEdges} 条连线` : '已从画布移除'
  } catch (error) { setError(error) } finally { state.busy = false; render() }
}

async function moveSession(sessionId, x, y) {
  try {
    await api(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: JSON.stringify({ x, y }) })
    const row = nodeOf(sessionId)
    if (row !== undefined) { row.x = x; row.y = y }
  } catch (error) { setError(error) }
}

async function connect(from, to) {
  state.busy = true
  state.notice = '正在生成交接单…'
  render()
  try {
    const result = await api('/edges', { method: 'POST', body: JSON.stringify({ from, to }) })
    await loadState()
    const edge = result.edge
    state.selectedEdge = edge.id
    const base = edge.document === null
      ? '连线已建立'
      : `已建立交接：${edge.document.rounds} 轮 · ${edge.document.bytes} 字节 → ${edge.document.file}`
    state.notice = edge.delivery?.ok === true
      ? `${base}；已把文件链接投递给接收方会话`
      : edge.delivery?.ok === false
        ? `${base}；投递失败：${edge.delivery.error}（可在连线上重试）`
        : base
  } catch (error) { setError(error) } finally { state.busy = false; render() }
}

async function deliver(edgeId) {
  state.busy = true
  state.notice = '正在投递到接收方会话…'
  render()
  try {
    const result = await api(`/edges/${encodeURIComponent(edgeId)}/deliver`, { method: 'POST' })
    await loadState()
    state.selectedEdge = edgeId
    state.notice = result.edge.delivery.ok === true ? '已投递到接收方会话' : `投递失败：${result.edge.delivery.error}`
  } catch (error) { setError(error) } finally { state.busy = false; render() }
}

async function regenerate(edgeId) {
  state.busy = true
  state.notice = '正在按最新内容重生成…'
  render()
  try {
    const result = await api(`/edges/${encodeURIComponent(edgeId)}/handoff`, { method: 'POST' })
    await loadState()
    state.notice = `已重新生成：${result.edge.document.bytes} 字节 → ${result.edge.document.file}`
  } catch (error) { setError(error) } finally { state.busy = false; render() }
}

async function deleteEdge(edgeId) {
  try {
    const result = await api(`/edges/${encodeURIComponent(edgeId)}`, { method: 'DELETE' })
    state.selectedEdge = null
    await loadState()
    const revoked = result.revoked ?? {}
    state.notice = `已删除连线；交接单已作废${revoked.notified === true ? '，并已通知接收方忽略' : '（没能通知到接收方）'}`
  } catch (error) { setError(error) } finally { state.busy = false; render() }
}

async function compose() {
  state.busy = true
  state.notice = '正在生成合并交接单…'
  render()
  try {
    const document = await api('/compose', { method: 'POST' })
    state.lastDocument = document
    state.notice = `已生成：${document.file}`
  } catch (error) { setError(error) } finally { state.busy = false; render() }
}

async function composeOne(sessionId) {
  const card = cardOf(sessionId)
  if (card === undefined) return
  state.notice = `「${card.title || sessionId}」：第 ${card.turns} 轮 · 最近 ${timeText(card.lastAt)}；最近结论：${card.lastConclusion || '（还没有回答）'}`
  render()
}

function fit() {
  state.view = { x: 40, y: 40, zoom: 1 }
  render()
}

function zoomBy(factor) {
  const zoom = Math.min(1.6, Math.max(0.4, Math.round(state.view.zoom * factor * 100) / 100))
  state.view = { ...state.view, zoom }
  render()
}

/* --------------------------------------------------------------- interaction */

function worldPoint(event) {
  const stage = document.querySelector('[data-stage]')
  const rect = stage instanceof HTMLElement ? stage.getBoundingClientRect() : { left: 0, top: 0 }
  return {
    x: (event.clientX - rect.left - state.view.x) / state.view.zoom,
    y: (event.clientY - rect.top - state.view.y) / state.view.zoom,
  }
}

function updateDraftLine(event) {
  if (state.link === null) return
  const point = worldPoint(event)
  const source = liveNode(state.link.from)
  if (source === undefined) return
  const element = document.querySelector(`[data-card="${cssEscape(state.link.from)}"]`)
  const height = element instanceof HTMLElement ? element.offsetHeight : 150
  const sx = source.x + CARD_WIDTH
  const sy = source.y + height / 2
  const bend = Math.max(60, Math.abs(point.x - sx) / 2)
  state.link.path = `M ${sx} ${sy} C ${sx + bend} ${sy}, ${point.x - bend} ${point.y}, ${point.x} ${point.y}`
  const draft = document.querySelector('.edge-line.is-draft')
  if (draft instanceof Element) draft.setAttribute('d', state.link.path)
}

app.addEventListener('click', async event => {
  const button = event.target.closest('[data-action]')
  if (!(button instanceof HTMLElement)) return
  const action = button.dataset.action
  const data = { ...button.dataset }
  if (action === 'open-picker') { state.picking = true; state.query = ''; render(); document.querySelector('[data-filter]')?.focus(); return }
  if (action === 'close-picker') { state.picking = false; render(); return }
  if (action === 'add') { await addSession(data.session, data.title, 60 + Math.random() * 120, 60 + Math.random() * 120); return }
  if (action === 'remove') { await removeSession(data.session); return }
  if (action === 'compose') { await compose(); return }
  if (action === 'compose-one') { await composeOne(data.session); return }
  if (action === 'regenerate') { await regenerate(data.edge); return }
  if (action === 'deliver') { await deliver(data.edge); return }
  if (action === 'delete-edge') { await deleteEdge(data.edge); return }
  if (action === 'close-edge') { state.selectedEdge = null; render(); return }
  if (action === 'fit') { fit(); return }
  if (action === 'zoom-in') { zoomBy(1.15); return }
  if (action === 'zoom-out') { zoomBy(1 / 1.15); return }
  if (action === 'dismiss') { state.error = ''; state.notice = ''; render() }
})

app.addEventListener('input', event => {
  const input = event.target
  if (!(input instanceof HTMLInputElement) || input.dataset.filter === undefined) return
  state.query = input.value
  const caret = input.selectionStart
  render()
  const next = document.querySelector('[data-filter]')
  if (next instanceof HTMLInputElement) { next.focus(); next.setSelectionRange(caret, caret) }
})

// Start a card drag, a link drag or a canvas pan, depending on what was hit.
app.addEventListener('pointerdown', event => {
  if (event.button !== 0) return
  const target = event.target
  if (!(target instanceof Element)) return
  const port = target.closest('[data-port="out"]')
  if (port instanceof HTMLElement) {
    event.preventDefault()
    state.link = { from: port.dataset.session ?? '', path: '' }
    updateDraftLine(event)
    render()
    return
  }
  const node = target.closest('.node')
  if (node instanceof HTMLElement) {
    if (target.closest('button') !== null) return
    const sessionId = node.dataset.card ?? ''
    const row = nodeOf(sessionId)
    if (row === undefined) return
    event.preventDefault()
    state.drag = { sessionId, startX: event.clientX, startY: event.clientY, x: row.x, y: row.y, moved: false }
    node.classList.add('is-dragging')
    return
  }
  const edge = target.closest('[data-edge]')
  if (edge instanceof Element) {
    const id = edge.getAttribute('data-edge')
    if (id !== null) { state.selectedEdge = id; render(); return }
  }
  // Empty canvas: pan.
  event.preventDefault()
  state.pan = { startX: event.clientX, startY: event.clientY, x: state.view.x, y: state.view.y }
  document.querySelector('[data-stage]')?.classList.add('is-panning')
})

window.addEventListener('pointermove', event => {
  if (state.link !== null) { updateDraftLine(event); return }
  if (state.drag !== null) {
    const drag = state.drag
    const dx = (event.clientX - drag.startX) / state.view.zoom
    const dy = (event.clientY - drag.startY) / state.view.zoom
    if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true
    const node = document.querySelector(`[data-card="${cssEscape(drag.sessionId)}"]`)
    if (node instanceof HTMLElement) {
      node.style.left = `${drag.x + dx}px`
      node.style.top = `${drag.y + dy}px`
      drag.nextX = drag.x + dx
      drag.nextY = drag.y + dy
      drawEdges()
    }
    return
  }
  if (state.pan !== null) {
    const pan = state.pan
    state.view = { ...state.view, x: pan.x + (event.clientX - pan.startX), y: pan.y + (event.clientY - pan.startY) }
    const world = document.querySelector('[data-world]')
    if (world instanceof HTMLElement) world.style.transform = `translate3d(${state.view.x}px, ${state.view.y}px, 0) scale(${state.view.zoom})`
  }
})

window.addEventListener('pointerup', async event => {
  if (state.link !== null) {
    const from = state.link.from
    state.link = null
    const under = document.elementFromPoint(event.clientX, event.clientY)
    const node = under instanceof Element ? under.closest('.node') : null
    const to = node instanceof HTMLElement ? node.dataset.card ?? '' : ''
    if (to !== '' && to !== from) { await connect(from, to); return }
    state.notice = to === from ? '不能把会话连到自己' : ''
    render()
    return
  }
  if (state.drag !== null) {
    const drag = { ...state.drag }
    state.drag = null
    document.querySelector(`[data-card="${cssEscape(drag.sessionId)}"]`)?.classList.remove('is-dragging')
    if (drag.moved === true && drag.nextX !== undefined && drag.nextY !== undefined) {
      const row = nodeOf(drag.sessionId)
      if (row !== undefined) { row.x = Math.round(drag.nextX); row.y = Math.round(drag.nextY) }
      await moveSession(drag.sessionId, Math.round(drag.nextX), Math.round(drag.nextY))
    }
    render()
    return
  }
  if (state.pan !== null) {
    state.pan = null
    document.querySelector('[data-stage]')?.classList.remove('is-panning')
  }
})

window.addEventListener('pointercancel', () => {
  // A pen/touch sequence can be cancelled instead of released; keep the card
  // where the user dropped it and save that position.
  if (state.drag !== null) {
    const drag = state.drag
    state.drag = null
    document.querySelector(`[data-card="${cssEscape(drag.sessionId)}"]`)?.classList.remove('is-dragging')
    if (drag.moved === true && drag.nextX !== undefined && drag.nextY !== undefined) {
      void moveSession(drag.sessionId, Math.round(drag.nextX), Math.round(drag.nextY))
    }
    render()
  }
  state.link = null
  state.pan = null
})

app.addEventListener('wheel', event => {
  if (event.ctrlKey !== true && event.metaKey !== true) return
  event.preventDefault()
  zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1)
}, { passive: false })

window.addEventListener('resize', () => drawEdges())

window.addEventListener('message', event => {
  if (event.origin !== window.location.origin) return
  if (event.data?.source !== 'dsh-synapse-context') return
  if (event.data.type === 'synapse-context:catalog') {
    state.catalog = Array.isArray(event.data.sessions) ? event.data.sessions : []
    render()
    return
  }
  if (event.data.type === 'synapse-context:refresh') void loadState().catch(setError)
})

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (state.picking) { state.picking = false; render(); return }
    if (state.selectedEdge !== null) { state.selectedEdge = null; render(); return }
    post('synapse-context:close')
  }
  if ((event.key === 'Delete' || event.key === 'Backspace') && state.selectedEdge !== null) {
    void deleteEdge(state.selectedEdge)
  }
})

post('synapse-context:request-catalog')
void loadState().catch(setError)
