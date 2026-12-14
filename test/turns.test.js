import assert from 'node:assert/strict'
import test from 'node:test'
import { collectTurns, renderContextBrief } from '../turns.js'

const text = value => [{ type: 'text', text: value }]
const events = [
  { seq: 1, type: 'session/title', data: { title: '建设 3082 工作台' } },
  { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: text('工作台先做什么') } },
  { seq: 3, type: 'assistant/message', data: { message: { content: text('先做侧边栏。\n\n细节后面再说。') } } },
  { seq: 4, type: 'user/message', data: { source: { kind: 'time-context' }, content: text('Time sampled while preparing turn 2') } },
  { seq: 5, type: 'user/message', data: { source: { kind: 'bot', senderName: 'Chief', role: 'kickoff' }, content: text('[Bot team setup]') } },
  { seq: 6, type: 'user/message', data: { source: { kind: 'user' }, content: text('第二步呢') } },
  { seq: 7, type: 'assistant/message', data: { message: { content: text('第二步做能力中心。\n\n后面再细化。') } } },
]

test('只把用户自己说的话算作一轮，注入与 Bot 发起的不算', () => {
  const result = collectTurns(events)
  assert.equal(result.title, '建设 3082 工作台')
  assert.deepEqual(result.turns.map(turn => turn.question), ['工作台先做什么', '第二步呢'])
  assert.equal(result.turns[0].answer, '先做侧边栏。\n\n细节后面再说。')
  assert.equal(result.turns[1].answer, '第二步做能力中心。\n\n后面再细化。')
})

test('合并交接单按接入顺序写，每段只留最近结论与问题清单', () => {
  const a = collectTurns(events)
  const b = collectTurns([{ seq: 1, type: 'session/title', data: { title: '审计处' } }])
  const { markdown, rounds } = renderContextBrief([
    { sessionId: 's-a', title: a.title, turns: a.turns },
    { sessionId: 's-b', title: b.title, turns: b.turns },
  ])
  assert.equal(rounds, 2)
  assert.match(markdown, /接入顺序：建设 3082 工作台 → 审计处/)
  assert.match(markdown, /## 1\. 建设 3082 工作台/)
  assert.match(markdown, /最近结论：第二步做能力中心。/)
  assert.match(markdown, /1\. 工作台先做什么/)
  // 结论只取第一段，不能把整段回答灌进去。
  assert.doesNotMatch(markdown, /后面再细化/)
  // 每段只认自己的结论；第一段的两轮都在问题清单里。
  assert.doesNotMatch(markdown, /最近结论：先做侧边栏/)
  assert.match(markdown, /## 2\. 审计处/)
  assert.match(markdown, /你还没有在这个会话里发过言/)
})

test('上下文地图投递的交接消息不算一轮', () => {
  const delivered = [
    { seq: 1, type: 'session/title', data: { title: '审计处' } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: text('[上下文交接] Chief → 审计处\n\n交接单文件：/x.md') } },
    { seq: 3, type: 'assistant/message', data: { message: { content: text('收到，我会读取该文件。') } } },
    { seq: 4, type: 'user/message', data: { source: { kind: 'user' }, content: text('帮我看下这段审计') } },
  ]
  const result = collectTurns(delivered)
  assert.equal(result.turns.length, 1)
  assert.equal(result.turns[0].question, '帮我看下这段审计')
  assert.equal(result.filtered, 1)
})
