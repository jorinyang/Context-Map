// Turn collection for the context map: what the user asked in a session, and
// what the assistant answered before the next question.
//
// A long DSH session is mostly machinery — tool calls, step markers, delivery
// receipts, job bookkeeping (in a real 11k-event log those are ~96%). The map
// only wants the effective part, so events are projected one at a time into
// turns and everything else is dropped immediately instead of being retained.

const RUNTIME_MARK = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.'

/** Framework text that arrives as a user message but is not the user talking. */
const NOISE_PREFIXES = Object.freeze([
  '[SCHEDULE REMINDER]',
  'This is a scheduled message from the user',
  '[DeepSeek Harness restarted',
  '[Retry after a failed turn]',
  '[Checkpoint ',
  '[Handoff · part ',
  '[Message from ',
  '[Reply from ',
  // Context-map deliveries are framework/context plumbing, not the user talking.
  '[上下文交接',
])

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').trim()
}

/** Only the user's own words are turns (`source.kind === 'user'`). */
export function isUserTurnSource(source) {
  return source?.kind === 'user'
}

/** True when a user-role message is really the framework or a bot, not the user. */
export function isNoiseText(text) {
  const value = String(text ?? '').trim()
  if (value === '') return true
  if (value.startsWith(RUNTIME_MARK)) return true
  for (const prefix of NOISE_PREFIXES) {
    if (value.startsWith(prefix)) return true
    // Some framework rows wrap the marker in a heading or quotes.
    if (value.includes(prefix) && value.indexOf(prefix) < 200) return true
  }
  return false
}

const normalize = text => String(text ?? '').replaceAll(/\s+/g, ' ').trim()

/**
 * Streaming turn collector: keeps only the turns, never the events they came
 * from, so a very large session costs the size of its user turns, not its log.
 */
export function createTurnCollector() {
  const turns = []
  let current = null
  let title = ''
  let lastAt = null
  let filtered = 0
  let lastQuestion = ''

  const push = event => {
    if (event === null || typeof event !== 'object') return
    if (event.type === 'session/title') {
      const next = event.data?.title ?? event.data?.text
      if (typeof next === 'string' && next.trim() !== '') title = next.trim()
      return
    }
    if (event.type === 'user/message') {
      const data = event.data ?? {}
      const text = textOf(data.content)
      if (!isUserTurnSource(data.source)) return
      if (isNoiseText(text)) { filtered += 1; return }
      const normalized = normalize(text)
      // A repeated identical prompt adds no information to the brief.
      if (normalized === lastQuestion) { filtered += 1; return }
      lastQuestion = normalized
      current = { index: turns.length + 1, seq: event.seq, at: event.time ?? null, question: text, answer: '' }
      turns.push(current)
      return
    }
    if (current === null) return
    if (event.type === 'assistant/message') {
      const data = event.data ?? {}
      const text = textOf(data.message?.content ?? data.content)
      if (text !== '') current.answer = text
      lastAt = event.time ?? lastAt
    }
  }

  return {
    push,
    finish() { return { title, turns, lastAt, filtered } },
  }
}

/** Array form, kept for tests and for callers that already hold events. */
export function collectTurns(events) {
  const collector = createTurnCollector()
  for (const event of events) collector.push(event)
  return collector.finish()
}

/** First readable paragraph of an answer, clipped. */
export function firstParagraph(text, limit = 600) {
  const normalized = String(text ?? '').trim()
  if (normalized === '') return '（还没有回答）'
  return clip(normalized.split(/\n{2,}/)[0].trim(), limit)
}

export function clip(text, limit) {
  const normalized = String(text ?? '').replaceAll(/\s+/g, ' ').trim()
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit)}…`
}

/**
 * The merged document the receiving conversation reads: one section per
 * conversation in map order, each keeping only the latest conclusion and the
 * questions asked. The full text stays in the session logs.
 */
export function renderContextBrief(sections) {
  const rounds = sections.reduce((sum, section) => sum + section.turns.length, 0)
  const lines = [
    '# 上下文合并单',
    '',
    `生成：${new Date().toLocaleString('zh-CN')}`,
    `接入顺序：${sections.map(section => section.title || section.sessionId).join(' → ')}`,
    `共 ${sections.length} 个会话 · ${rounds} 轮`,
    '',
    '> 每段只保留「最近结论 + 问题清单」，系统事件、工具调用和框架通知已丢弃。原文在各自的 DSH 会话里，需要原话时按会话编号回查。',
    '',
  ]
  sections.forEach((section, index) => {
    const answered = section.turns.filter(turn => turn.answer !== '')
    const last = answered.at(-1)
    lines.push(`## ${index + 1}. ${section.title || section.sessionId}`)
    lines.push('')
    lines.push(`- 会话：\`${section.sessionId}\``)
    lines.push(`- 轮次：${section.turns.length}`)
    lines.push(`- 最近结论：${last === undefined ? '（还没有回答）' : firstParagraph(last.answer)}`)
    lines.push('- 问题清单：')
    if (section.turns.length === 0) lines.push('  - 你还没有在这个会话里发过言')
    for (const turn of section.turns.slice(0, 60)) lines.push(`  ${turn.index}. ${clip(turn.question, 160)}`)
    if (section.turns.length > 60) lines.push(`  - …还有 ${section.turns.length - 60} 轮，按需回查`)
    lines.push('')
  })
  return { markdown: lines.join('\n'), rounds }
}
