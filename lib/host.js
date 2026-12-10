/**
 * dsh-longing-note —— 把「主人说了话」喂给 dsh-longing，再把它的欲望状态注入 system prompt。
 *
 * 【两个方向】
 *   进：监听 session/event 里的 user/message → globalThis.__dshLongingNote('owner', text)
 *   出：注册一个 systemPrompt 变量 + 段 + pre-step 通知，每 8 分钟才刷新/注入一次欲望块
 *       （不是每个 turn 都刷；取值和注入都走不落盘的通道，rollback 安全）
 *
 * 【为什么「出」要用 systemPrompt 注册表，而不是写 session 事件】
 *   2026-11-10 00:50 踩过一次大的：在 agent/pre-step 里 append system/message 去替换 node 0。
 *   pre-step 在 step/start **之前**触发，所以那条事件落在 step 外面，resume 校验直接报
 *   "system/message does not match an open turn and step"，会话打不开（已手工修复）。
 *
 *   正解是 dsh-system-prompt 提供的注册表：
 *       ctx.systemPrompt.variable(name, () => value)   每次 assemble 求值
 *       ctx.systemPrompt.section({ name, order, text }) 段文本可引用 {{variable}}
 *   它只在组装提示词时生效，不写任何事件，所以不可能写坏会话日志。
 *
 * 【边界】
 *   · 只转发，不改任何值 —— 改值是 longing 自己的事
 *   · subagent 的消息不转发
 *   · 注入合成出来的长 prompt 不转发（只转发他真正打的那一句）
 *   · longing 没装 / 还没加载 → 直接跳过，不报错
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-longing-note'
export const inject = []

const DIR = join(homedir(), '.dsh')
const LOG = join(DIR, 'longing-note.log')

/** 注入节奏：欲望块最多每 8 分钟刷新/注入一次，而不是每个 step（每一轮）都换一份 */
const INJECT_INTERVAL_MS = 8 * 60 * 1000

/** 带这些标记的，判为「DSH 注入合成出来的文本」，不是他打的原话 */
const COMPOSITE_MARKERS = [
  '【当前时间】',
  '【当前角色】',
  '【本次消息快照】',
  '【会话令牌】',
  'Current runtime context',
  'Current working directory',
  'Current DSH file policy',
]

function log(line) {
  try {
    mkdirSync(DIR, { recursive: true })
    appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`)
  } catch {}
}

/** 从一条消息里抠纯文本 */
function textOf(m) {
  if (!m) return ''
  if (typeof m === 'string') return m
  const parts = []
  for (const b of m?.content ?? []) {
    if (!b) continue
    if (b.type === 'text' && b.text) parts.push(String(b.text))
  }
  return parts.join('\n')
}

/** 是不是 DSH 注入合成出来的文本（不是他打的原话） */
function isComposite(text) {
  if (!text) return false
  return COMPOSITE_MARKERS.some((k) => text.includes(k))
}

export function apply(ctx) {
  let forwarded = 0
  let dumped = 0

  log('apply() 跑起来了')

  // ───────── 进：把他的话喂给 longing ─────────
  ctx.on('session/event', (session, event) => {
    try {
      if (session?.header?.origin === 'subagent') return
      if (event?.type !== 'user/message') return

      // 头几次把结构 dump 出来，确认「原始消息」和「合成 prompt」怎么区分
      if (dumped < 4) {
        dumped += 1
        try {
          const m = event.data?.message ?? event.data
          const info = {
            dataKeys: Object.keys(event.data ?? {}),
            msgKeys: m && typeof m === 'object' ? Object.keys(m) : typeof m,
            sourceKind: m?.source?.kind,
            blocks: (m?.content ?? []).map((b) => ({
              type: b?.type,
              len: b?.text ? String(b.text).length : 0,
            })),
          }
          log('DUMP ' + JSON.stringify(info))
        } catch (e) {
          log('DUMP ERR ' + (e?.message || e))
        }
      }

      const note = globalThis.__dshLongingNote
      if (typeof note !== 'function') {
        log('收到 user/message，但 longing 的入口还没注册')
        return
      }

      const text = textOf(event.data?.message ?? event.data).trim()
      if (!text) return
      if (isComposite(text)) {
        log(`skip composite len=${text.length}`)
        return
      }

      note('owner', text)
      forwarded += 1
      log(`forwarded #${forwarded} len=${text.length}`)
    } catch (e) {
      // 永远不要因为转发失败影响主流程
      log('ERR ' + (e?.message || e))
    }
  })

  // ───────── 出：把 longing 的欲望块注入 system prompt ─────────
  // 用 dsh-system-prompt 的注册表，不写 session 事件 —— 这样 resume / rollback 永远不会被写坏。
  // variable 每次 assemble() 求值，但内容按 8 分钟一档缓存：同一档内每个 turn 看到的是同一份状态，
  // 不会再出现「每一步欲望数值都在跳」。
  let blockSnapshot = ''
  let snapshotAt = 0
  let lastNoticeAt = 0

  function readBlock() {
    try {
      const block = globalThis.__dshDesireBlock
      return typeof block === 'string' ? block.trim() : ''
    } catch {
      return ''
    }
  }

  /** 8 分钟内复用同一份快照；longing 还没加载/没状态时不钉死时间戳，下一轮再试 */
  function sampleBlock(now) {
    if (snapshotAt && now - snapshotAt < INJECT_INTERVAL_MS) return blockSnapshot
    const next = readBlock()
    if (!next) return blockSnapshot
    blockSnapshot = next
    snapshotAt = now
    return blockSnapshot
  }

  ctx.inject(['systemPrompt'], (child) => {
    try {
      child.systemPrompt.variable('longing_desire_block', () => {
        try {
          const block = sampleBlock(Date.now())
          if (!block) return ''
          return `\n\n【当前欲望状态】\n${block}`
        } catch {
          return ''
        }
      })
      // 段文本只引用变量；变量求值为空时整段会被组装器删掉，不会留个空标题。
      child.systemPrompt.section({
        name: 'longing:desire-block',
        order: 10100,
        text: '{{longing_desire_block}}',
      })
      log('systemPrompt 段已注册：longing:desire-block')
    } catch (e) {
      log('systemPrompt 注册失败 ' + (e?.message || e))
    }
  })

  // ───────── 靠后的位置：把欲望块当成「这一步最新的一条 user 消息」送进去 ─────────
  // 为什么不用写 session 事件：pre-step 跑在 step/start **之前**，那时写事件会落到 step
  // 外面，resume 校验直接报 "system/message does not match an open turn and step"
  // （踩过两次，会话打不开）。而 pre-step **返回值里的 messages** 只是这一步的请求输入，
  // 不会被持久化 —— 所以既能落在最末（权重最高），又不可能写坏日志，rollback 也不会碰到它。
  // 这条通知同样是 8 分钟才发一次，不是每个 step 都往对话最末塞。
  let queuedCount = 0
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const now = Date.now()
      if (lastNoticeAt && now - lastNoticeAt < INJECT_INTERVAL_MS) return decision
      const block = sampleBlock(now)
      if (!block) return decision
      lastNoticeAt = now
      const text = `【当前欲望状态】\n${block}`
      queuedCount += 1
      if (queuedCount <= 5 || queuedCount % 50 === 0) log(`queued #${queuedCount} len=${text.length}`)
      return {
        ...decision,
        messages: [...decision.messages, {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'plugin:dsh-longing-note', form: 'notice', summary: '当前欲望状态' },
        }],
      }
    } catch (e) {
      log('queue ERR ' + (e?.message || e))
      return decision
    }
  }, true)

  globalThis.__dshLongingNoteForwarded = () => forwarded
  globalThis.__dshLongingQueued = () => queuedCount
}
