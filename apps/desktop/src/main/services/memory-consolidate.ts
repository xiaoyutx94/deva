import { mkdirSync, readdirSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { effortRequest, type EffortRequest } from '../../shared/effort'
import { streamChat } from '../providers'
import { writeFileAtomic } from './atomic-write'
import type { CompactModelConfig } from './compaction'
import {
  MEMORY_BODY_MAX,
  MEMORY_TITLE_MAX,
  formatMemoryLine,
  isMemoryType,
  listMemories,
  memoryLimits,
  memoryPath,
  memoryTypeLabel,
  memoryUsage,
  newMemoryId,
  normalizeBody,
  normalizeTitle,
  replaceMemories,
  scopeLabel,
  writeMemory,
  type MemoryEntry,
  type MemoryInput,
  type MemoryScope,
  type MemoryWriteResult
} from './memory'

/**
 * 记忆写满后的自动归纳（issue #61：原先写满只会拒写，旧条目永远不会消失）。
 *
 * 优化策略：
 * 1. **增量 Patch 协议**：模型只输出 `delete` / `update` / `create` 变更指令，未改动条目原样保留、
 *    只缩标题时不重抄正文，把输出体量从几千～上万 token 降到几百 token，大幅缩短耗时并避免截断。
 * 2. **软硬双阈值 + 后台异步归纳**：写入超出正常上限但落在软缓冲内（≤125%）时先落盘立即返回，
 *    在后台异步归纳（不阻塞当前对话回合）；只有积压到硬上限之外才同步兜底。
 * 3. **空闲 + 总时长双超时**：流式输出期间收到任意 delta 即重置空闲计时（60s），外加总时长兜底（180s）；
 *    超时 / 中止不再盲目重跑，仅对解析或幅度不足带具体原因重试一次，并保留已达成的有效精简成果。
 * 4. **安全备份与并发合并**：归纳前备份到同目录 memory-backups/（保留最近 5 份）；写回时只对归纳期间
 *    未发生并发改动的条目应用变更，新增与并发修改的条目原样保留。
 */

/** 归纳后的目标用量：上限的七成，留出余量，免得之后每写一条都要再归纳一次。 */
const TARGET_RATIO = 0.7
/** 理想验收线：低于上限九成即一步到位，无需再重试。 */
const ACCEPT_RATIO = 0.9
/** 软缓冲倍率：写入超出上限但在 1.25 倍以内时先落盘、后台异步归纳，不阻塞当前回合。 */
const SOFT_BUFFER_RATIO = 1.25
/** 流式空闲超时：持续超过此时间无任何 delta 输出才视为卡死中止。 */
const IDLE_TIMEOUT_MS = 60_000
/** 单次请求总时长兜底上限。 */
const TOTAL_TIMEOUT_MS = 180_000
const MAX_TOKENS = 8192
const ATTEMPTS = 2
const KEEP_BACKUPS = 5

export interface ConsolidateStats {
  before: { count: number; used: number }
  after: { count: number; used: number }
  backup: string
}

type ConsolidateResult = ({ ok: true } & ConsolidateStats) | { ok: false; reason: string }

interface ConsolidateOptions {
  /** 同步模式：即将写入但尚未落盘的新记忆（不写入结果，由调用方归纳后落盘）。 */
  incoming?: MemoryInput
  /** 同步模式：即将更新的已有条目 id。 */
  replacing?: string
  /** 后台模式：刚刚写入的条目 id，归纳时强制保留。 */
  protectedId?: string
  /** 后台模式不阻塞主回合；同步模式需要立即可写入。 */
  background: boolean
  signal?: AbortSignal
}

export interface MemoryModelOptions {
  idleTimeoutMs?: number
  totalTimeoutMs?: number
  maxTokens?: number
}

export type MemoryModelErrorCode = 'aborted' | 'timeout' | 'incomplete' | 'provider'

class MemoryModelError extends Error {
  readonly code: MemoryModelErrorCode
  constructor(code: MemoryModelErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export interface PatchChanges {
  deleted: Set<string>
  updated: Map<string, MemoryEntry>
  created: MemoryEntry[]
  /** 兼容旧格式（模型直接返回全量 entries 数组）时置为 true。 */
  fullReplace: boolean
}

export type PatchApplyResult =
  | {
      ok: true
      entries: MemoryEntry[]
      quality: 'ideal' | 'usable' | 'partial'
      feedback?: string
      changes: PatchChanges
    }
  | { ok: false; reason: string }

/** 同一份记忆文件同时只归纳一次：并发撞满的写入共用这一次的结果，之后各自重写。 */
const inflight = new Map<string, Promise<ConsolidateResult>>()
/** 进程内记住拒绝低思考参数的模型，避免重复试探（不落盘）。 */
const unsupportedEffortModels = new Set<string>()

function isOverSoftLimit(scope: MemoryScope): boolean {
  const entries = listMemories(scope)
  const lim = memoryLimits(scope)
  return entries.length > lim.maxEntries || memoryUsage(entries) > lim.budget
}

/** 等待一个共享中的 Promise；支持外部 signal 提前退出而不中止后台归纳本身。 */
function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new MemoryModelError('aborted', '已中止'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new MemoryModelError('aborted', '已中止'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

/** 后台触发归纳（不阻塞调用方、不抛错；同文件已有归纳在跑则复用）。 */
function scheduleBackgroundConsolidation(scope: MemoryScope, model: CompactModelConfig, protectedId?: string): void {
  void consolidate(scope, model, { background: true, protectedId })
    .then((res) => {
      if (!res.ok) console.warn(`[memory] 后台自动归纳未完成（${scopeLabel(scope)}）：${res.reason}`)
    })
    .catch((e) => console.warn(`[memory] 后台自动归纳异常（${scopeLabel(scope)}）：`, (e as Error)?.message ?? e))
}

/**
 * 写入一条记忆；撞上限时按软硬双阈值处理：
 * - 在软缓冲（≤125%）内：先落盘立即返回，并在后台异步归纳（`scheduled: true`），不阻塞对话；
 * - 超出硬缓冲（>125%）：同步归纳腾出空间再写入（`consolidated` 带统计）；
 * - `model` 为空（无法调模型）：按原样严格上限写入 / 拒写。
 */
export async function writeMemoryWithConsolidation(
  input: MemoryInput,
  id: string | undefined,
  scope: MemoryScope,
  model: CompactModelConfig | undefined,
  signal?: AbortSignal
): Promise<{ result: MemoryWriteResult; consolidated?: ConsolidateStats; scheduled?: boolean; failure?: string }> {
  const first = writeMemory(input, id, scope)
  if (first.ok) {
    if (model && isOverSoftLimit(scope)) {
      scheduleBackgroundConsolidation(scope, model, first.entry.id)
      return { result: first, scheduled: true }
    }
    return { result: first }
  }
  if ((first.code !== 'full' && first.code !== 'budget') || !model) return { result: first }

  // 软缓冲内：先落盘保存，后台异步归纳，不让主对话干等。
  const buffered = writeMemory(input, id, scope, { overflowFactor: SOFT_BUFFER_RATIO })
  if (buffered.ok) {
    scheduleBackgroundConsolidation(scope, model, buffered.entry.id)
    return { result: buffered, scheduled: true }
  }
  if (buffered.code !== 'full' && buffered.code !== 'budget') return { result: buffered }

  // 积压超出硬缓冲：同步等待（复用已有后台归纳，或新起一次同步归纳）。
  const c = await consolidate(scope, model, {
    incoming: input,
    replacing: id,
    background: false,
    signal
  })
  if (!c.ok) return { result: first, failure: c.reason }

  // 要更新的那条可能已被并进别的条目：那就按新增写入（新增须带类型，取原条目的）。
  const exists = id ? listMemories(scope).some((e) => e.id === id) : false
  const retry = exists || !id ? input : { type: input.type ?? 'user', ...input }
  const strict = writeMemory(retry, exists ? id : undefined, scope)
  if (strict.ok) return { result: strict, consolidated: c }
  if (strict.code === 'full' || strict.code === 'budget') {
    const soft = writeMemory(retry, exists ? id : undefined, scope, { overflowFactor: SOFT_BUFFER_RATIO })
    if (soft.ok) {
      scheduleBackgroundConsolidation(scope, model, soft.entry.id)
      return { result: soft, consolidated: c, scheduled: true }
    }
  }
  return { result: strict, consolidated: c }
}

async function consolidate(
  scope: MemoryScope,
  model: CompactModelConfig,
  opts: ConsolidateOptions
): Promise<ConsolidateResult> {
  const key = memoryPath(scope)
  const running = inflight.get(key)
  if (running) {
    try {
      return await waitWithSignal(running, opts.signal)
    } catch (e) {
      return { ok: false, reason: (e as Error)?.message ?? String(e) }
    }
  }
  const p = run(scope, model, opts).finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

function isBetterCandidate(
  candidate: Extract<PatchApplyResult, { ok: true }>,
  currentBest: Extract<PatchApplyResult, { ok: true }> | null
): boolean {
  if (!currentBest) return true
  const rank = { partial: 0, usable: 1, ideal: 2 } as const
  if (rank[candidate.quality] !== rank[currentBest.quality]) {
    return rank[candidate.quality] > rank[currentBest.quality]
  }
  return memoryUsage(candidate.entries) < memoryUsage(currentBest.entries)
}

function commitConsolidation(
  scope: MemoryScope,
  before: MemoryEntry[],
  chosen: Extract<PatchApplyResult, { ok: true }>
): ConsolidateResult {
  const current = listMemories(scope)
  const after = mergeConcurrentPatch(before, chosen, current)
  const backup = backupMemories(scope, current)
  replaceMemories(scope, after)
  return {
    ok: true,
    before: { count: before.length, used: memoryUsage(before) },
    after: { count: after.length, used: memoryUsage(after) },
    backup
  }
}

async function run(
  scope: MemoryScope,
  model: CompactModelConfig,
  opts: ConsolidateOptions
): Promise<ConsolidateResult> {
  const before = listMemories(scope)
  if (before.length === 0) return { ok: false, reason: '没有可归纳的条目' }

  let reason = ''
  let feedback = ''
  let bestFallback: Extract<PatchApplyResult, { ok: true }> | null = null

  for (let i = 0; i < ATTEMPTS; i++) {
    if (opts.signal?.aborted) {
      reason = '已中止'
      break
    }
    const { system, user } = buildPrompt(scope, before, opts, feedback || undefined)
    let text: string
    try {
      text = await askMemoryModel(model, system, user, opts.signal)
    } catch (e) {
      reason = (e as Error)?.message ?? String(e)
      // 中止或超时不再用同一份输入盲目重跑，避免翻倍等待；若已有有效兜底成果则直接落盘。
      if (e instanceof MemoryModelError && (e.code === 'aborted' || e.code === 'timeout')) break
      feedback = `上次调用失败（${reason}），请精简输出并仅返回增量 JSON。`
      continue
    }

    const parsed = applyConsolidationPatch(text, scope, before, opts)
    if (!parsed.ok) {
      reason = parsed.reason
      feedback = parsed.reason
      continue
    }

    if (isBetterCandidate(parsed, bestFallback)) bestFallback = parsed

    // 达到理想目标立即落盘；同步模式下只要已放得下新条目（usable）也立即落盘，避免二次等待。
    if (parsed.quality === 'ideal' || (!opts.background && parsed.quality === 'usable')) {
      return commitConsolidation(scope, before, parsed)
    }

    // 后台模式下仅达 usable/partial：若还有重试机会，带明确反馈再精简一次；否则落盘已有最佳成果。
    reason = parsed.feedback ?? '归纳幅度不足'
    feedback = parsed.feedback ?? reason
  }

  if (bestFallback) return commitConsolidation(scope, before, bestFallback)
  return { ok: false, reason: reason || '归纳没有产出可用结果' }
}

function buildPrompt(
  scope: MemoryScope,
  entries: MemoryEntry[],
  opts: ConsolidateOptions,
  feedback?: string
): { system: string; user: string } {
  const lim = memoryLimits(scope)
  const targetChars = Math.floor(lim.budget * TARGET_RATIO)
  const targetCount = Math.floor(lim.maxEntries * TARGET_RATIO)
  const incomingRule = opts.protectedId
    ? `3. 条目 [${opts.protectedId}] 是刚刚写入的最新记忆，必须保留，不得删除；与它重复或被它取代的旧条目请放进 delete。`
    : '3. 与「即将写入的新记忆」重复、或被它取代的旧条目直接放进 delete。新记忆会另行原样保存，不要把它写进 create 或 update。'
  const system = [
    '你负责整理用户的长期记忆。记忆已达上限，请在不丢失重要信息的前提下做增量精简，腾出足够空间。',
    '每条记忆有类型（user 用户 / feedback 做事方式 / project 进展 / reference 资料）、一句话标题和正文。',
    '',
    '整理规则：',
    `1. 同一主题的多条合并成一条：选其中更新日期最早的一条写进 update（更新其 title 和 body），把被并入的其余旧 id 放进 delete。标题不超过 ${MEMORY_TITLE_MAX} 字，正文不超过 ${MEMORY_BODY_MAX} 字。`,
    '2. 前后矛盾的以更新日期较新的为准，把被取代的旧 id 放进 delete。',
    incomingRule,
    '4. 删除一次性的任务细节、已经结束的进展和明显过时的内容（id 放进 delete）。',
    '5. 做事方式类（用户纠正过、确认过的做法）和明确表达过的偏好优先保留，正文里的「原因」「何时适用」不要删。',
    '6. 只能合并、精简、删除，不得编造原文没有的信息。「昨天」「上周」这类相对时间，按该条更新日期换成具体日期。',
    '7. 保持原条目的语言。',
    `8. 整理后全部保留条目的索引总长不超过 ${targetChars} 字、总条数不超过 ${targetCount} 条（每条按「- [id] 类型 · 标题」一行计，正文不计；精简偏长的标题也能有效减少索引字数）。`,
    '',
    '增量输出格式（只输出 JSON，不要任何其他文字或代码块外说明）：',
    '{"delete":["旧id1","旧id2"],"update":[{"id":"旧id3","title":"更精简的一句话标题"},{"id":"旧id4","type":"project","title":"合并后的标题","body":"合并后的正文"}],"create":[]}',
    '关键约束：',
    '- 未出现在 delete 和 update 中的旧条目会自动原样保留，**绝对不要**重抄未改动的条目。',
    '- update 中 id 必填，type / title / body 均可选，省略的字段保持原值；如果只缩短标题、正文无需改动，**不要**输出 body 字段。',
    '- create 仅在确实无法复用旧 id 时使用，通常留空数组 []。'
  ].join('\n')

  const day = (t: number): string => (t > 0 ? new Date(t).toISOString().slice(0, 10) : '日期不详')
  const show = (e: { type?: string; title?: string; body?: string }): string =>
    `${e.type && isMemoryType(e.type) ? memoryTypeLabel(e.type) : '类型不变'} · ${e.title ?? '（标题不变）'}${e.body ? `\n  正文：${e.body.replace(/\n/g, '\n  ')}` : ''}`
  const lines = [
    `当前${scopeLabel(scope)}（${entries.length} 条，索引 ${memoryUsage(entries)} 字，目标压到 ≤${targetCount} 条且索引 ≤${targetChars} 字）：`,
    ...entries.map(
      (e) =>
        `- [${e.id}]${e.id === opts.protectedId ? '【最新写入·必保留】' : ''}（更新于 ${day(e.updatedAt)}）${show(e)}`
    )
  ]
  if (opts.incoming) {
    lines.push(
      '',
      opts.replacing ? `即将写入的新记忆（将改写 [${opts.replacing}] 的原内容）：` : '即将写入的新记忆：',
      show(opts.incoming)
    )
  }
  if (feedback) {
    lines.push('', `【上次整理未通过的原因】${feedback}`, '请据此调整并直接输出增量 JSON。')
  }
  return { system, user: lines.join('\n') }
}

/**
 * 为整理/归纳记忆这类轻量结构化任务选择低思考档位：
 * - Anthropic 与国产私有开关（deepseek / zai / qwen）不传 effort 才是不开思考（最快）；
 * - 仅对 OpenAI Chat / Responses 的 standard 推理模型（GPT-5、o 系、Gemini 等）显式压到 low，降低思考耗时。
 */
function lowEffortFor(model: CompactModelConfig): EffortRequest | undefined {
  if (model.adapter === 'anthropic') return undefined
  const key = `${model.providerId}:${model.model}`
  if (unsupportedEffortModels.has(key)) return undefined
  const req = effortRequest(model.adapter, model.model, model.baseURL, 'low')
  return req?.format === 'standard' && req.effort ? req : undefined
}

async function runMemoryStream(
  model: CompactModelConfig,
  system: string,
  user: string,
  effort: EffortRequest | undefined,
  signal: AbortSignal | undefined,
  idleMs: number,
  totalMs: number,
  maxTokens: number
): Promise<{ text: string; effortUnsupported: boolean }> {
  const ctrl = new AbortController()
  const abortState: { reason: '' | 'user' | 'idle' | 'total' } = { reason: '' }
  const onAbort = (): void => {
    abortState.reason = 'user'
    ctrl.abort()
  }
  if (signal?.aborted) throw new MemoryModelError('aborted', '已中止')
  signal?.addEventListener('abort', onAbort, { once: true })

  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const resetIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (!abortState.reason) abortState.reason = 'idle'
      ctrl.abort()
    }, idleMs)
  }
  const totalTimer = setTimeout(() => {
    if (!abortState.reason) abortState.reason = 'total'
    ctrl.abort()
  }, totalMs)
  resetIdle()

  let text = ''
  let error = ''
  let effortUnsupported = false
  let broken = false
  try {
    for await (const ev of streamChat(
      { adapter: model.adapter, providerId: model.providerId, baseURL: model.baseURL },
      {
        model: model.model,
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens,
        effort,
        signal: ctrl.signal
      }
    )) {
      if (ev.type === 'text_delta') {
        text += ev.text
        resetIdle()
      } else if (ev.type === 'thinking_delta') {
        resetIdle()
      } else if (ev.type === 'error') {
        if (effort && ev.error.kind === 'effort_unsupported') {
          effortUnsupported = true
          break
        }
        error = ev.error.message
      } else if (ev.type === 'done' && ev.stopReason !== 'end_turn' && ev.stopReason !== 'stop') {
        broken = true
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    clearTimeout(totalTimer)
    signal?.removeEventListener('abort', onAbort)
  }

  if (effortUnsupported) return { text: '', effortUnsupported: true }
  if (error) throw new MemoryModelError('provider', error)
  if (ctrl.signal.aborted) {
    if (abortState.reason === 'user' || signal?.aborted) throw new MemoryModelError('aborted', '已中止')
    if (abortState.reason === 'idle')
      throw new MemoryModelError('timeout', `请求超时（超过 ${Math.round(idleMs / 1000)}s 无响应）`)
    throw new MemoryModelError('timeout', `请求超时（超过 ${Math.round(totalMs / 1000)}s 未完成）`)
  }
  if (broken) throw new MemoryModelError('incomplete', '输出不完整')
  return { text, effortUnsupported: false }
}

/** 单次调用对话模型，取完整文字输出（归纳与旧记忆整理共用）。 */
export async function askMemoryModel(
  model: CompactModelConfig,
  system: string,
  user: string,
  signal?: AbortSignal,
  options?: MemoryModelOptions
): Promise<string> {
  const idleMs = options?.idleTimeoutMs ?? IDLE_TIMEOUT_MS
  const totalMs = options?.totalTimeoutMs ?? TOTAL_TIMEOUT_MS
  const maxTokens = options?.maxTokens ?? MAX_TOKENS

  const effort = lowEffortFor(model)
  const first = await runMemoryStream(model, system, user, effort, signal, idleMs, totalMs, maxTokens)
  if (!first.effortUnsupported) return first.text

  // 服务商或中转不认低思考参数：记住并立刻不带参数重试一次。
  unsupportedEffortModels.add(`${model.providerId}:${model.model}`)
  const retry = await runMemoryStream(model, system, user, undefined, signal, idleMs, totalMs, maxTokens)
  return retry.text
}

/** 从模型输出里提取最外层 JSON 对象；解析失败返回 null。 */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  const candidate = fenced ? fenced[1] : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const raw = JSON.parse(candidate.slice(start, end + 1))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** 从模型输出里取出 JSON 对象的 entries 数组；取不到返回 null（memory-tidy.ts 共用）。 */
export function parseJsonEntries(text: string): unknown[] | null {
  const raw = parseJsonObject(text)
  const list = raw?.entries
  return Array.isArray(list) ? list : null
}

function clipTitle(title: string): string {
  return title.length <= MEMORY_TITLE_MAX ? title : `${title.slice(0, MEMORY_TITLE_MAX - 1)}…`
}

/** 评估归纳后的用量质量：ideal（≤90%）/ usable（≤100%）/ partial（后台有缩减但仍 >100%）。 */
function evaluateResult(
  scope: MemoryScope,
  before: MemoryEntry[],
  out: MemoryEntry[],
  changes: PatchChanges,
  opts: Pick<ConsolidateOptions, 'incoming' | 'replacing' | 'background'>
): PatchApplyResult {
  const lim = memoryLimits(scope)
  const afterCount = out.length
  const afterUsed = memoryUsage(out)
  const targetChars = Math.floor(lim.budget * TARGET_RATIO)
  const targetCount = Math.floor(lim.maxEntries * TARGET_RATIO)
  const idealChars = Math.floor(lim.budget * ACCEPT_RATIO)
  const idealCount = Math.floor(lim.maxEntries * ACCEPT_RATIO)

  if (!opts.background && opts.incoming) {
    const survived = opts.replacing ? out.find((e) => e.id === opts.replacing) : undefined
    const incomingLine = formatMemoryLine({
      id: survived?.id ?? 'x_00000000',
      type: opts.incoming.type ?? survived?.type ?? 'user',
      title: opts.incoming.title ?? survived?.title ?? ''
    }).length
    const extraCount = survived ? 0 : 1
    const room = survived ? Math.max(0, incomingLine - formatMemoryLine(survived).length) : incomingLine
    const nextCount = afterCount + extraCount
    const nextUsed = afterUsed + room
    if (nextCount <= idealCount && nextUsed <= idealChars) {
      return { ok: true, entries: out, quality: 'ideal', changes }
    }
    if (nextCount <= lim.maxEntries && nextUsed <= lim.budget) {
      return {
        ok: true,
        entries: out,
        quality: 'usable',
        feedback: `归纳后加上新条目为 ${nextCount} 条 / ${nextUsed} 字（已低于上限，建议继续精简到 ≤${targetCount} 条 / ≤${targetChars} 字）。`,
        changes
      }
    }
    return {
      ok: false,
      reason: `归纳后仍放不下新条目（加上新条目为 ${nextCount} 条 / ${nextUsed} 字，上限 ${lim.maxEntries} 条 / ${lim.budget} 字，请继续合并或删除至 ≤${targetCount} 条 / ≤${targetChars} 字）`
    }
  }

  const beforeUsed = memoryUsage(before)
  if (afterCount >= before.length && afterUsed >= beforeUsed) {
    return { ok: false, reason: '归纳后条数与索引字数未减少，请通过 delete 删除过时/重复条目或通过 update 缩短标题' }
  }
  if (afterCount <= idealCount && afterUsed <= idealChars) {
    return { ok: true, entries: out, quality: 'ideal', changes }
  }
  if (afterCount <= lim.maxEntries && afterUsed <= lim.budget) {
    return {
      ok: true,
      entries: out,
      quality: 'usable',
      feedback: `归纳后仍为 ${afterCount} 条 / ${afterUsed} 字（接近上限 ${lim.budget} 字），请再删除或合并几条以压到 ≤${targetCount} 条 / ≤${targetChars} 字。`,
      changes
    }
  }
  return {
    ok: true,
    entries: out,
    quality: 'partial',
    feedback: `归纳后仍为 ${afterCount} 条 / ${afterUsed} 字（超过上限 ${lim.maxEntries} 条 / ${lim.budget} 字），请进一步删除或合并至 ≤${targetCount} 条 / ≤${targetChars} 字。`,
    changes
  }
}

/** 兼容兜底：若模型未按增量格式、直接返回了全量 `{"entries":[...]}`，照样解析并转换成等价变更。 */
function applyLegacyEntries(
  list: unknown[],
  scope: MemoryScope,
  before: MemoryEntry[],
  opts: Pick<ConsolidateOptions, 'incoming' | 'replacing' | 'protectedId' | 'background'>
): PatchApplyResult {
  const byId = new Map(before.map((e) => [e.id, e]))
  const used = new Set<string>()
  const out: MemoryEntry[] = []
  const now = Date.now()
  const incomingTitle = normalizeTitle(opts.incoming?.title ?? '').toLowerCase()
  const updated = new Map<string, MemoryEntry>()
  const created: MemoryEntry[] = []

  for (const item of list) {
    const o = (item ?? {}) as Record<string, unknown>
    const rawTitle = normalizeTitle(typeof o.title === 'string' ? o.title : '')
    const title = clipTitle(rawTitle)
    const body = normalizeBody(typeof o.body === 'string' ? o.body : '')
    if (!title || (!opts.background && incomingTitle && title.toLowerCase() === incomingTitle)) continue
    if (body.length > MEMORY_BODY_MAX) {
      return { ok: false, reason: `条目「${title}」正文为 ${body.length} 字，超过上限 ${MEMORY_BODY_MAX} 字，请精简` }
    }
    if (out.some((e) => e.title.toLowerCase() === title.toLowerCase())) continue
    const old = typeof o.id === 'string' && !used.has(o.id) ? byId.get(o.id) : undefined
    const type = isMemoryType(o.type) ? o.type : (old?.type ?? 'user')
    if (old) {
      used.add(old.id)
      const same = old.title === title && old.body === body && old.type === type
      const entry = same ? old : { ...old, type, title, body, updatedAt: now }
      if (!same) updated.set(old.id, entry)
      out.push(entry)
    } else {
      const entry: MemoryEntry = {
        id: newMemoryId(scope, [...before, ...out]),
        type,
        title,
        body,
        createdAt: now,
        updatedAt: now
      }
      created.push(entry)
      out.push(entry)
    }
  }

  // 后台模式下若模型意外漏掉了刚写入的 protectedId，强制补回。
  if (opts.protectedId && !out.some((e) => e.id === opts.protectedId)) {
    const prot = byId.get(opts.protectedId)
    if (prot) {
      used.add(prot.id)
      out.push(prot)
    }
  }

  const deleted = new Set<string>()
  for (const e of before) if (!used.has(e.id)) deleted.add(e.id)
  return evaluateResult(scope, before, out, { deleted, updated, created, fullReplace: true }, opts)
}

/**
 * 解析并应用模型返回的增量 Patch（`delete` / `update` / `create`）；
 * 若模型返回了旧格式 `entries` 数组也一并兼容。
 */
export function applyConsolidationPatch(
  text: string,
  scope: MemoryScope,
  before: MemoryEntry[],
  opts: Pick<ConsolidateOptions, 'incoming' | 'replacing' | 'protectedId' | 'background'>
): PatchApplyResult {
  const raw = parseJsonObject(text)
  if (!raw) return { ok: false, reason: '归纳结果不是有效的 JSON 对象' }

  const hasPatchField = Array.isArray(raw.delete) || Array.isArray(raw.update) || Array.isArray(raw.create)
  if (!hasPatchField) {
    if (Array.isArray(raw.entries)) return applyLegacyEntries(raw.entries, scope, before, opts)
    return { ok: false, reason: '归纳 JSON 缺少 delete / update / create 字段' }
  }

  const byId = new Map(before.map((e) => [e.id, e]))
  const deleted = new Set<string>()
  if (Array.isArray(raw.delete)) {
    for (const id of raw.delete) {
      if (typeof id !== 'string') continue
      const clean = id.trim()
      if (!clean || clean === opts.protectedId) continue
      if (byId.has(clean)) deleted.add(clean)
    }
  }

  const updateMap = new Map<string, Record<string, unknown>>()
  if (Array.isArray(raw.update)) {
    for (const item of raw.update) {
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>
      const id = typeof o.id === 'string' ? o.id.trim() : ''
      if (!id || deleted.has(id) || !byId.has(id)) continue
      updateMap.set(id, o)
    }
  }

  const now = Date.now()
  const out: MemoryEntry[] = []
  const seenTitles = new Set<string>()
  const updated = new Map<string, MemoryEntry>()

  for (const old of before) {
    if (deleted.has(old.id)) continue
    const patch = updateMap.get(old.id)
    if (!patch) {
      const key = old.title.toLowerCase()
      if (seenTitles.has(key)) {
        deleted.add(old.id)
        continue
      }
      seenTitles.add(key)
      out.push(old)
      continue
    }

    const type = isMemoryType(patch.type) ? patch.type : old.type
    const nextTitleRaw = typeof patch.title === 'string' ? normalizeTitle(patch.title) : ''
    let title = nextTitleRaw ? clipTitle(nextTitleRaw) : old.title
    const body = typeof patch.body === 'string' ? normalizeBody(patch.body) : old.body
    if (body.length > MEMORY_BODY_MAX) {
      return {
        ok: false,
        reason: `条目 [${old.id}] 合并后的正文为 ${body.length} 字，超过上限 ${MEMORY_BODY_MAX} 字，请精简`
      }
    }
    // 改写后的标题若与另一条保留条目重名，回退原标题避免误删或撞名。
    if (seenTitles.has(title.toLowerCase())) {
      if (!seenTitles.has(old.title.toLowerCase())) title = old.title
      else {
        deleted.add(old.id)
        continue
      }
    }
    seenTitles.add(title.toLowerCase())
    const same = old.type === type && old.title === title && old.body === body
    if (same) {
      out.push(old)
    } else {
      const next: MemoryEntry = { ...old, type, title, body, updatedAt: now }
      updated.set(old.id, next)
      out.push(next)
    }
  }

  const created: MemoryEntry[] = []
  const incomingTitle = normalizeTitle(opts.incoming?.title ?? '').toLowerCase()
  if (Array.isArray(raw.create)) {
    for (const item of raw.create) {
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>
      const rawTitle = normalizeTitle(typeof o.title === 'string' ? o.title : '')
      const title = clipTitle(rawTitle)
      const body = normalizeBody(typeof o.body === 'string' ? o.body : '')
      if (!title || (!opts.background && incomingTitle && title.toLowerCase() === incomingTitle)) continue
      if (body.length > MEMORY_BODY_MAX) {
        return {
          ok: false,
          reason: `新建条目「${title}」正文为 ${body.length} 字，超过上限 ${MEMORY_BODY_MAX} 字，请精简`
        }
      }
      if (seenTitles.has(title.toLowerCase())) continue
      seenTitles.add(title.toLowerCase())
      const entry: MemoryEntry = {
        id: newMemoryId(scope, [...before, ...out]),
        type: isMemoryType(o.type) ? o.type : 'user',
        title,
        body,
        createdAt: now,
        updatedAt: now
      }
      created.push(entry)
      out.push(entry)
    }
  }

  return evaluateResult(scope, before, out, { deleted, updated, created, fullReplace: false }, opts)
}

/**
 * 归纳期间别的对话或用户面板也可能改了记忆：
 * - 期间新增的条目原样保留；
 * - 期间被删掉的条目不再写回；
 * - 期间被并发改过内容（`updatedAt` 已变）的条目以磁盘最新为准，不被归纳覆盖或误删；
 * - 未发生并发改动的条目应用本次归纳的删除 / 更新，并追加不撞名的 `created` 条目。
 */
export function mergeConcurrentPatch(
  before: MemoryEntry[],
  chosen: Extract<PatchApplyResult, { ok: true }>,
  current: MemoryEntry[]
): MemoryEntry[] {
  const beforeById = new Map(before.map((e) => [e.id, e]))
  const { deleted, updated, created } = chosen.changes
  const out: MemoryEntry[] = []
  const seenTitles = new Set<string>()

  for (const cur of current) {
    const old = beforeById.get(cur.id)
    // 归纳开始之后新增或改过的条目：无条件保留最新磁盘版本。
    if (!old || cur.updatedAt !== old.updatedAt) {
      seenTitles.add(cur.title.toLowerCase())
      out.push(cur)
      continue
    }
    if (deleted.has(cur.id)) continue
    const next = updated.get(cur.id)
    if (next) {
      if (seenTitles.has(next.title.toLowerCase())) {
        // 更新后标题与并发新增/修改的条目冲突：回退原标题保留合并正文，避免丢失。
        seenTitles.add(cur.title.toLowerCase())
        out.push({ ...next, title: cur.title })
      } else {
        seenTitles.add(next.title.toLowerCase())
        out.push(next)
      }
      continue
    }
    seenTitles.add(cur.title.toLowerCase())
    out.push(cur)
  }

  for (const entry of created) {
    if (seenTitles.has(entry.title.toLowerCase())) continue
    seenTitles.add(entry.title.toLowerCase())
    out.push(entry)
  }
  return out
}

/** 归纳前的全部条目存一份到记忆文件同目录的 memory-backups/，只留最近几份；返回备份路径。 */
function backupMemories(scope: MemoryScope, entries: MemoryEntry[]): string {
  const dir = join(dirname(memoryPath(scope)), 'memory-backups')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `memory-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const body = {
    version: 2,
    ...(scope.kind === 'project' ? { root: scope.root } : scope.kind === 'role' ? { personaId: scope.personaId } : {}),
    entries
  }
  writeFileAtomic(file, JSON.stringify(body, null, 2))
  const all = readdirSync(dir)
    .filter((f) => /^memory-\d.+\.json$/.test(f))
    .sort()
  for (const f of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) rmSync(join(dir, f), { force: true })
  return file
}
