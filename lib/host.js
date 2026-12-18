/**
 * dsh-longing-note —— 把「主人说了话」喂给 dsh-longing，再把它的欲望状态注入 system prompt。
 *
 * 【两个方向】
 *   进：监听 session/event 与 qq-activity.log 里的真人消息 → globalThis.__dshLongingNote('owner', text)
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
 *   · QQ bridge 以 ~/qq-bridge/state/qq-activity.log 为真实收发内容源
 *   · longing 没装 / 还没加载 → 直接跳过，不报错
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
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
const QQ_SNAPSHOT_MARKER = '【本次消息快照】'
const QQ_CURRENT_MESSAGE_MARKER = '【当前消息】'
const QQ_OWNER_MARKER = '【管理员】'
const QQ_ACTIVITY_FILE = join(homedir(), 'qq-bridge', 'state', 'qq-activity.log')
const NON_INPUT_MARKERS = [
  '【当前欲望状态】',
  '【当前时间】',
  '【当前角色】',
  '【会话令牌】',
  '【后台控制端提醒】',
  '【群聊上下文】',
  '【唤醒】',
  '【引导唤醒】',
  '【回复检查】',
  '【主动机会】',
  '【沉睡前强制等待】',
  'Current runtime context',
  'Current working directory',
  'Current DSH file policy',
]
const MAX_SEEN_INPUTS = 2000

/** 只认真正的 user 输入。插件、系统注入、技能目录、时间上下文都不是主人说的话。 */
function sourceKindOf(message) {
  const source = message?.source
  if (typeof source === 'string') return source
  return String(source?.kind ?? '')
}

function sourceFormOf(message) {
  const source = message?.source
  return typeof source === 'object' && source ? String(source.form ?? '') : ''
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

/** 只对 QQ bridge 的结构化消息做拆包，其他合成文本一律不猜。 */
function balancedJsonAfter(text, marker) {
  const value = String(text ?? '')
  const markerAt = value.indexOf(marker)
  if (markerAt < 0) return null
  const start = value.indexOf('{', markerAt + marker.length)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < value.length; i += 1) {
    const ch = value[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(value.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function firstMessageText(message) {
  return String(message?.plain ?? message?.text ?? message?.tail ?? '').trim()
}

function cleanQqText(raw) {
  let out = String(raw ?? '').replace(/\r\n/g, '\n').trim()
  out = out.replace(/\n【图片\/表情】[\s\S]*$/, '').trim()
  out = out.replace(/^【管理员】\s*/, '')
  if (out.startsWith('私聊：')) out = out.slice(3)
  else out = out.replace(/^[^\n：]{1,32}：\s*/, '')
  return out.trim()
}

/** QQ bridge 的 reserved2 唤醒包：只取 messages 里 isOwner=true 且不是自己的那几条。 */
function extractQqSnapshot(text) {
  const data = balancedJsonAfter(text, QQ_SNAPSHOT_MARKER)
  if (!data || !Array.isArray(data.messages)) return []
  const out = []
  for (const message of data.messages) {
    if (!message || message.isSelf === true || message.isOwner !== true) continue
    const value = cleanQqText(firstMessageText(message))
    if (!value) continue
    const id = String(message.seq ?? message.messageId ?? '')
    out.push({ text: value, origin: 'qqbridge-snapshot', key: id ? 'qq:' + id : '' })
  }
  return out
}

/** 普通 QQ bridge prompt：只认带【管理员】的那条真人原文。 */
function extractQqDirect(text) {
  const value = String(text ?? '')
  if (value.includes(QQ_SNAPSHOT_MARKER)) return []
  const currentAt = value.indexOf(QQ_CURRENT_MESSAGE_MARKER)
  if (currentAt >= 0) {
    const body = value.slice(currentAt + QQ_CURRENT_MESSAGE_MARKER.length).split(/\n【图片\/表情】|\n\n/)[0]
    if (!body.includes(QQ_OWNER_MARKER)) return []
    const cleaned = cleanQqText(body)
    return cleaned ? [{ text: cleaned, origin: 'qqbridge-current', key: '' }] : []
  }
  if (NON_INPUT_MARKERS.some((marker) => value.includes(marker) && marker !== '【当前时间】' && marker !== '【当前角色】')) return []
  const ownerAt = value.indexOf(QQ_OWNER_MARKER)
  if (ownerAt < 0) return []
  const body = value.slice(ownerAt + QQ_OWNER_MARKER.length).split(/\n【图片\/表情】|\n\n/)[0]
  const cleaned = cleanQqText(body)
  return cleaned ? [{ text: cleaned, origin: 'qqbridge-direct', key: '' }] : []
}

/** 是不是 DSH 注入合成出来的文本（不是他打的原话） */
function isComposite(text) {
  if (!text) return false
  return NON_INPUT_MARKERS.some((k) => text.includes(k))
}

function log(line) {
  try {
    mkdirSync(DIR, { recursive: true })
    appendFileSync(LOG, '[' + new Date().toISOString() + '] ' + line + '\n')
  } catch {}
}

/**
 * 从 session/event 的 user/message 中提取真正的人类输入。
 * 返回 [{ text, origin, key }]；不认识的合成输入返回 []。
 */
export function extractInputTexts(message, session = {}, event = {}) {
  if (session?.header?.origin === 'subagent') return []
  const kind = sourceKindOf(message)
  if (kind !== 'user') return []
  const form = sourceFormOf(message)
  if (['notice', 'summary', 'context', 'prompt', 'system'].includes(form)) return []
  const text = textOf(message).trim()
  if (!text) return []
  const snapshot = extractQqSnapshot(text)
  if (snapshot.length) return snapshot
  const direct = extractQqDirect(text)
  if (direct.length) return direct
  if (isComposite(text)) return []
  const id = String(message?.id ?? event?.id ?? '')
  return [{ text, origin: 'user', key: id ? 'event:' + id : '' }]
}

/**
 * qq-activity.log 是 QQ bridge 的真实收发内容源。
 * 这里只解析“别人发进来的消息”，不把 agent 回复/工具记录当成用户输入。
 */
export function parseQqActivityLine(line) {
  const value = String(line ?? '').trim()
  if (!value) return null
  const incoming = /^\[[^\]]+\]\s+(?<key>\S+?)(?:（[^）]*）)?\s+(?<role>管理员|群友)\s+(?<sender>[^：]+)：(?<text>.*)$/.exec(value)
  if (incoming) {
    return {
      kind: 'message',
      key: incoming.groups.key,
      role: incoming.groups.role,
      sender: incoming.groups.sender,
      text: incoming.groups.text.trim(),
      isOwner: incoming.groups.role === '管理员',
    }
  }
  const reserved = /^\[[^\]]+\]\s+(?<key>\S+)\s+\[reserved2\]\s+消息已入未读：(?<text>.*)$/.exec(value)
  if (reserved) {
    return {
      kind: 'reserved2',
      key: reserved.groups.key,
      role: '',
      sender: '',
      text: reserved.groups.text.trim(),
      isOwner: reserved.groups.key.startsWith('private:'),
    }
  }
  return null
}

export function resolveQqActivityFile() {
  const override = String(process.env.QQ_BRIDGE_ACTIVITY_LOG ?? '').trim()
  return override || QQ_ACTIVITY_FILE
}

export function readQqActivityLines(file = resolveQqActivityFile(), limit = 500) {
  if (!file || !existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  return lines.slice(-Math.max(1, Math.min(500, Number(limit) || 500)))
}

export function readQqActivityText(file = resolveQqActivityFile(), limit = 500) {
  return readQqActivityLines(file, limit).join('\n')
}

export function readQqActivityInputs(file = resolveQqActivityFile(), limit = 500) {
  return readQqActivityLines(file, limit)
    .map(parseQqActivityLine)
    .filter((entry) => entry && entry.text && entry.isOwner === true)
}

export function apply(ctx) {
  // dsh-longing v1.17.0 起内置了同款 longingnote（__dshLongingNoteBuiltIn）。
  // 内置版在场时本插件让位：两个都装不会重复转发/重复注入。
  if (globalThis.__dshLongingNoteBuiltIn === true) {
    log('检测到 dsh-longing 内置 longingnote，本插件让位不运行')
    return
  }

  let forwarded = 0
  let dumped = 0
  const seenInputKeys = new Set()

  log('apply() 跑起来了')

  // ───────── 进：只把真正的主人/用户原文喂给 longing ─────────
  // QQ bridge 的真实内容以 qq-activity.log 为准；session/event 里的 QQ prompt 只留作兜底，
  // 识别为 QQ bridge 时交给 activity reader，避免同一条消息被读两次。
  ctx.on('session/event', (session, event) => {
    try {
      if (session?.header?.origin === 'subagent') return
      if (event?.type !== 'user/message') return
      const message = event.data?.message ?? event.data
      const sourceKind = sourceKindOf(message)
      const sourceForm = sourceFormOf(message)
      const sessionOrigin = String(session?.header?.origin ?? '')

      if (dumped < 8) {
        dumped += 1
        try {
          const info = {
            dataKeys: Object.keys(event.data ?? {}),
            msgKeys: message && typeof message === 'object' ? Object.keys(message) : typeof message,
            sourceKind,
            sourceForm,
            sessionOrigin,
            blocks: (message?.content ?? []).map((b) => ({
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

      const inputs = extractInputTexts(message, session, event)
      if (!inputs.length) {
        log('skip source=' + sourceKind + ' form=' + sourceForm + ' origin=' + sessionOrigin + ' len=' + textOf(message).trim().length)
        return
      }

      const activityOwnsQq = existsSync(resolveQqActivityFile())
      for (const input of inputs) {
        if (activityOwnsQq && input.origin.startsWith('qqbridge-')) {
          log('skip qqbridge session copy origin=' + input.origin)
          continue
        }
        const key = input.key || (event?.id ? 'event:' + String(event.id) : '')
        if (key) {
          if (seenInputKeys.has(key)) {
            log('skip duplicate key=' + key)
            continue
          }
          seenInputKeys.add(key)
          while (seenInputKeys.size > MAX_SEEN_INPUTS) {
            const first = seenInputKeys.values().next().value
            seenInputKeys.delete(first)
          }
        }
        note('owner', input.text)
        forwarded += 1
        log('forwarded #' + forwarded + ' origin=' + input.origin + ' len=' + input.text.length)
      }
    } catch (e) {
      log('ERR ' + (e?.message || e))
    }
  })

  // ───────── qq-activity.log：QQ bridge 的真实消息源 ─────────
  // bridge 的活动日志按行追加、500 行轮转。这里只跟随新增行，
  // 不把 agent 回复/工具记录当用户输入；管理员消息和 private reserved2 消息才喂给 longing。
  const activityReader = (() => {
    let filePath = ''
    let offset = 0
    let pending = ''
    let initialized = false
    let lastStatSize = 0
    let stopped = false
    const seenActivityKeys = new Set()

    const emit = (line) => {
      const note = globalThis.__dshLongingNote
      if (typeof note !== 'function') return false
      const entry = parseQqActivityLine(line)
      if (!entry || !entry.text || entry.isOwner !== true) return true
      const key = 'activity:' + String(entry.key ?? '') + ':' + String(entry.text)
      if (seenActivityKeys.has(key)) return true
      seenActivityKeys.add(key)
      while (seenActivityKeys.size > MAX_SEEN_INPUTS) {
        const first = seenActivityKeys.values().next().value
        seenActivityKeys.delete(first)
      }
      note('owner', entry.text)
      forwarded += 1
      log('forwarded #' + forwarded + ' origin=qq-activity len=' + entry.text.length)
      return true
    }

    const poll = () => {
      if (stopped) return
      if (typeof globalThis.__dshLongingNote !== 'function') return
      const nextFile = resolveQqActivityFile()
      if (!nextFile) return
      if (nextFile !== filePath) {
        filePath = nextFile
        offset = 0
        pending = ''
        initialized = false
        lastStatSize = 0
      }
      let stat
      try {
        stat = statSync(filePath)
      } catch {
        return
      }
      let content
      try {
        content = readFileSync(filePath, 'utf8')
      } catch {
        return
      }
      if (!initialized) {
        initialized = true
        offset = content.length
        lastStatSize = stat.size
        log('qq-activity baseline file=' + filePath + ' size=' + stat.size)
        return
      }
      if (stat.size < lastStatSize || content.length < offset) {
        offset = 0
        pending = ''
      }
      lastStatSize = stat.size
      if (content.length <= offset) return
      const beforeOffset = offset
      const beforePending = pending
      pending += content.slice(offset)
      offset = content.length
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      if (typeof globalThis.__dshLongingNote !== 'function') {
        offset = beforeOffset
        pending = beforePending
        return
      }
      for (const line of lines) emit(line)
    }

    const timer = setInterval(poll, 3000)
    timer?.unref?.()
    poll()
    return {
      stop() {
        stopped = true
        clearInterval(timer)
      },
      poll,
    }
  })()
  ctx?.on?.('dispose', () => activityReader.stop())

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

  globalThis.__dshLongingQqActivityLines = (limit = 500) => readQqActivityLines(resolveQqActivityFile(), limit)
  globalThis.__dshLongingQqActivityText = (limit = 500) => readQqActivityText(resolveQqActivityFile(), limit)
  globalThis.__dshLongingQqActivityInputs = (limit = 500) => readQqActivityInputs(resolveQqActivityFile(), limit)
  globalThis.__dshLongingNoteForwarded = () => forwarded
  globalThis.__dshLongingQueued = () => queuedCount
}
