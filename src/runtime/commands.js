/**
 * 用户可见命令（05 §4.5、06 §10）：/记忆、/成本、/线程、/状态。
 *
 * 设计约束：
 * - 只读写注入的 Store，不直接持有全局单例，便于测试与后续多会话接线；
 * - 所有 SQL 都走 store.db 的参数绑定（store.js 未提供按 kind 计数等聚合方法，
 *   因此这里只做只读聚合；显式遗忘统一走 memory/forget.js 的 forgetMemory，
 *   命令层不再直接调用 forgetFact/deleteFact）；
 * - 未知命令返回 { handled: false }，由调用方决定是否交给模型；
 * - 命令回复是给人看的短文本，不塞 JSON。
 *
 * V3-L3：平台命令名必须是 ASCII（`dsh-commands/lib/index.js:78` 的
 * `^[a-z][a-z0-9_-]*$`），用户直接输入 `/记忆` 不会进入命令分发，而会当普通
 * 文本发给模型。`chineseCommandHint()` / `commandHintMessage()` 供 pre-step
 * 识别这种误输入并用一句提示把用户导到 ASCII 命令名。
 */

import { randomUUID } from 'node:crypto';
import { describeAssembly, displaySectionName } from '../persona/assembly-record.js';

import { forgetMemory } from '../memory/forget.js';
import { describe } from '../persona/emotion.js';
import { readCompactionFailures, readCompactionLastError } from '../state/compaction-failures.js';
import { DAILY_TOKEN_LIMIT } from './budget.js';
import { TOKEN_SOURCE_LABELS } from './token-ledger.js';
import { formatTimingLines } from './timing.js';
import {
  DEFAULT_TIMEZONE,
  isValidTimeZone,
  zonedDayKey,
  zonedParts,
  zonedStartOfDay,
  zonedStartOfMonth,
} from '../time.js';

const MEMORY_COMMANDS = new Set(['记忆', '成本', '线程', '状态']);
const MAX_FORGET = 5;
const RSS_LEVEL_NAMES = Object.freeze(['ok', 'warn', 'stop_dispatch', 'main_only']);

/** C5-L1：/线程 与 /状态 共用的「宿主没有线程能力」提示（V7-H1：工具仍注册）。 */
const THREADS_UNSUPPORTED_TEXT = '线程：宿主不支持（无 sessionController，线程工具调用返回 capability_missing）';

/** C5-M1：/状态 的压缩开关文案；undefined 表示调用方未提供能力位（不显示）。 */
const COMPACTION_DISABLED_TEXT = '压缩：宿主未开启（compaction-basic 未启用）';
const COMPACTION_ENABLED_TEXT = '压缩：宿主已开启（compaction-basic 已启用）';

/** V3-L3：宿主只注册 ASCII 命令名，给误输入中文命令的用户一句固定提示。 */
export const CHINESE_COMMAND_HINT = '请用 /memory、/status、/cost、/threads（停止任务用 /停止任务）';

/** V3-L3：会被 pre-step 识别为「中文命令误输入」的前缀。 */
const CHINESE_COMMAND_PREFIXES = Object.freeze(['/记忆', '/状态', '/成本', '/线程']);

/** V3-L3：提示注入消息的 source.kind，便于转录/巩固与普通用户发言区分。 */
export const COMMAND_HINT_SOURCE_KIND = 'companion-command-hint';

/**
 * 识别用户误输入的中文命令。
 *
 * 只按前缀判断（`/记忆`、`/状态`、`/成本`、`/线程`），不解析参数；返回的是
 * 给用户看的 ASCII 命令提示，不是该命令的执行结果。识别不到返回 null。
 *
 * @param {unknown} text 用户输入
 * @returns {string|null}
 */
export function chineseCommandHint(text) {
  if (typeof text !== 'string') return null;
  const raw = text.trimStart();
  return CHINESE_COMMAND_PREFIXES.some((prefix) => raw.startsWith(prefix))
    ? CHINESE_COMMAND_HINT
    : null;
}

/**
 * 为误输入的中文命令构造 pre-step 注入消息（完整平台消息，V3-H1 形状）。
 *
 * 平台把 pre-step 的 `decision.messages` 逐条当 user/message 追加
 * （`dsh-agent-loop/lib/index.js:1067`），因此必须是 `{id, role, content,
 * source}` 而不是裸内容块。消息本身是给模型的一句指令：用固定提示回复用户。
 * 接线层只在本轮（turn）第一次 pre-step 时调用一次，避免每 step 重复注入。
 *
 * @param {unknown} text 用户输入
 * @returns {{id: string, role: 'user', content: object[], source: object}|null}
 */
export function commandHintMessage(text) {
  const hint = chineseCommandHint(text);
  if (hint === null) return null;
  const raw = String(text).trimStart();
  const prefix = CHINESE_COMMAND_PREFIXES.find((item) => raw.startsWith(item));
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `宿主只注册 ASCII 命令名，${prefix} 不会被执行。请直接回复用户一句：${hint}`,
    }],
    source: { kind: COMMAND_HINT_SOURCE_KIND },
  };
}

/**
 * 解析并执行一条用户命令。
 *
 * @param {object} options
 * @param {string} options.text 原始输入
 * @param {import('../memory/store.js').Store} options.store
 * @param {number|Date} options.now 毫秒时间戳或 Date（由接线层注入）
 * @param {string} [options.scope='main'] 作用域
 * @param {object} [options.metrics] createMetrics() 句柄；/状态 用它显示本轮 token
 * @param {string} [options.timeZone=DEFAULT_TIMEZONE] 日期/日界线所用 IANA 时区
 * @param {{dailyTokens?: number, dailyLimit?: number, tripped?: boolean,
 *   rssLevel?: string, rssLevelCode?: number, rssMB?: number,
 *   rssLimits?: {warnGiB?: number, stopGiB?: number, mainOnlyGiB?: number}}} [options.budget] M4 预算/RSS 快照
 * @param {boolean} [options.threadsSupported] H3②：宿主是否提供 sessionController
 *   （V7-H1：由接线层在每次命令调用时读取，不用 apply 时快照）；false 时
 *   /状态 明确显示「线程：宿主不支持」
 * @param {{id?: string|null, binding?: string}} [options.mainSession] V3-M2：
 *   当前主会话 id 与绑定模式（latest-user / first），/状态 展示用
 * @param {string|null} [options.pluginVersion] v0.7.21 L5：插件版本（接线层从
 *   package.json 读取）；null/空串时 /状态 整行省略「插件：」行
 * @param {boolean} [options.compactionSupported] C5-M1：宿主是否提供
 *   compaction.compactRegion（compaction-basic）；false 时 /状态 明确提示
 * @param {number} [options.pendingCompactions] C5-M1：待压缩区间数（仅展示用）
 * @param {string|null} [options.threadAgentPreset] V10-H1：thread.agentPreset
 *   配置值；null/空串时 /状态 显示「宿主默认」
 * @param {{lastCompactMs?: number|null, lastConsolidateMs?: number|null,
 *   compactWarnMs?: number, consolidateWarnMs?: number}} [options.timing]
 *   G0-9：最近一次压缩/巩固耗时与阈值；传入时 /状态 追加两行耗时
 * @param {{mode?: string}} [options.shadow] P2：部署人设遮蔽状态；不传时
 *   /状态 不输出「部署人设」行（旧调用方格式不变）
 * @returns {{handled: boolean, reply: string}}
 */
export function handleCommand({
  text,
  store,
  now,
  scope = 'main',
  metrics,
  timeZone = DEFAULT_TIMEZONE,
  budget,
  threadsSupported,
  mainSession,
  // v0.7.21 L5（可选）：插件版本行；null/空串时不输出，保持旧调用方格式。
  pluginVersion,
  compactionSupported,
  pendingCompactions,
  threadAgentPreset,
  timing,
  // A6（v0.4.13）：压缩底与迟滞参数（没有样本时整行省略）。
  compact,
  // A2（v0.4.13）：额度闸门（source=none 时为 null，整行省略）。
  quota,
  persona,
  shadow,
  emotion,
  assembly,
  appraiser,
  // A1（v0.4.13）：今日按来源的 token 账本（没有样本时整行省略）。
  tokenUsage,
  // D21-H4（v0.7.10）：后台任务 systemd 模式与自检结果（只由接线层传入）。
  // R22-H1（v0.7.13）：回执出站通道（dsh-im）状态（只由接线层传入）。
  receipt,
  // v0.7.17 H1-A：回填只读状态（未配置该节时 undefined → 省行）。
  backfill,
  // v0.7.17 M2：FTS 投影自检（只读；undefined/全零时省行）。
  fts,
  // L5（v0.7.18）：今日查重裁决次数（计数为 0 或未接线时省行）。
  dedupe,
  // T1（v0.7.19）：工具输出裁剪累计（计数为 0 或未接线时省行）。
  prune,
  bg,
  // H1（v0.7.22）：配平索引健康度（未接线时省行，保持旧 golden）。
  surfaceHealth,
  // V710-L1（v0.7.11）：取消在跑 task_run；null = 全部。
} = {}) {
  if (typeof text !== 'string') return { handled: false, reply: '' };
  const raw = text.trim();
  if (!raw.startsWith('/')) return { handled: false, reply: '' };

  const body = raw.slice(1).trim();
  const parts = body.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { handled: false, reply: '' };

  const command = parts[0];
  if (!MEMORY_COMMANDS.has(command)) return { handled: false, reply: '' };
  if (store === null || store === undefined) {
    throw new TypeError('[commands] store is required');
  }
  if (!isValidTimeZone(timeZone)) {
    throw new TypeError(`[commands] unknown IANA time zone "${String(timeZone)}"`);
  }

  if (command === '记忆') {
    return handleMemoryCommand(parts.slice(1), { store, now, scope });
  }
  if (command === '成本') {
    const summary = summarizeCost(store, now, timeZone);
    return { handled: true, reply: formatCost(summary, budget) };
  }
  if (command === '线程') {
    // C5-L1：宿主没有线程能力时与 /状态 用同一句提示，不返回空目录、不抛错。
    if (threadsSupported === false) return { handled: true, reply: THREADS_UNSUPPORTED_TEXT };
    return { handled: true, reply: formatThreads(store.listThreads({ limit: 100 }), timeZone) };
  }
  return {
    handled: true,
    reply: formatStatus(store, scope, metrics, timeZone, budget, {
      backfill,
      fts,
      dedupe,
      prune,
      threadsSupported,
      mainSession,
      pluginVersion,
      compactionSupported,
      pendingCompactions,
      threadAgentPreset,
      timing,
      compact,
      quota,
      persona,
      shadow,
      emotion,
      // V50-L3：最近一次装配（只含字数与短哈希，见 persona/assembly-record.js）。
      assembly,
      // v0.6-E4：判定器模式与近 24h 统计（只含元数据）。
      appraiser,
      // A1：今日用量与来源占比。
      tokenUsage,
      // D21-H4：后台任务可用性 / systemd 模式 / cgroup 控制器缺失。
      // R22-H1：回执通道可用性与最近投递（只由接线层传入）。
      receipt,
      bg,
      surfaceHealth,
      now: toMillis(now),
    }),
  };
}

/**
 * 今日/本月 token 汇总。
 *
 * 数据源按 t11 卡：memory_events.detail_json 里的 tokensIn/tokensOut
 * （也兼容 tokens_in/tokens_in 与 input/output 命名）。没有 token 字段的
 * 事件不计入。返回结构固定为 {today, month}，各自 {tokensIn, tokensOut, total}。
 *
 * @param {object} store
 * @param {number|Date} now 毫秒时间戳或 Date（由接线层注入）
 * @param {string} [timeZone=DEFAULT_TIMEZONE] 日界线所用 IANA 时区
 * @returns {{today: {tokensIn:number,tokensOut:number,total:number},
 *            month: {tokensIn:number,tokensOut:number,total:number}}}
 */
export function summarizeCost(store, now, timeZone = DEFAULT_TIMEZONE) {
  if (!isValidTimeZone(timeZone)) {
    throw new TypeError(`[commands] unknown IANA time zone "${String(timeZone)}"`);
  }
  const at = toMillis(now);
  const dayStart = zonedStartOfDay(at, timeZone);
  const monthStart = zonedStartOfMonth(at, timeZone);
  const rows = listTokenEvents(store, Math.floor(monthStart / 1000));

  const today = emptyCost();
  const month = emptyCost();
  for (const row of rows) {
    const parts = tokenParts(parseDetail(row.detail_json));
    addCost(month, parts);
    if (toMillis(row.at) >= dayStart) addCost(today, parts);
  }
  return { today, month };
}

/**
 * `/停止任务` 的回复文案（v0.7.11 V710-L1；v0.7.16 N4 扩展 bg 任务）。
 *
 * 三种调用形态：无参给用法 + 在跑清单（task_run 与后台任务并列）；带 taskId 给
 * 「已请求停止」；取消失败给原因。`active` 允许字符串或 `{id, label, kind}`。
 * @param {{usage?: boolean, active?: Array<string|{id: string, label?: string|null, kind?: string, state?: string}>,
 *   taskId?: string|null, kind?: string,
 *   candidates?: Array<{id: string, label?: string|null, command?: string|null}>,
 *   result?: {ok: boolean, cancelled: number, taskId: string|null, reason?: string}}} input
 * @returns {string}
 */
export function formatStopTaskReply(input = {}) {
  const active = Array.isArray(input.active) ? input.active.map(formatStopTaskEntry).filter((entry) => entry !== '') : [];
  if (input.usage === true) {
    const lines = [
      '用法：/停止任务 [taskId]（内部命令名 /stop-task）',
      '不带参数：查看用法与在跑清单；带 taskId：只中止该任务（task_run 或后台任务）。',
    ];
    lines.push(active.length === 0
      ? '当前没有在跑的任务。'
      : `在跑的任务：${active.join('、')}`);
    return lines.join('\n');
  }
  // L4（v0.7.17）：一个 task 派出多个后台任务时只列候选，不替用户猜。
  if (Array.isArray(input.candidates) && input.candidates.length > 0) {
    const target = typeof input.taskId === 'string' && input.taskId !== '' ? input.taskId : '该任务';
    const items = input.candidates.map((candidate) => {
      const id = typeof candidate?.id === 'string' ? candidate.id : '';
      const label = typeof candidate?.label === 'string' && candidate.label !== '' ? `（${candidate.label}）` : '';
      const command = typeof candidate?.command === 'string' && candidate.command !== '' ? `：${candidate.command}` : '';
      return `- ${id}${label}${command}`;
    });
    return [
      `停止任务：${target} 派出了 ${input.candidates.length} 个在跑的后台任务，请用具体 id 再取消：`,
      ...items,
    ].join('\n');
  }
  const info = input.result !== null && typeof input.result === 'object'
    ? input.result
    : { ok: false, cancelled: 0, taskId: null };
  const target = typeof input.taskId === 'string' && input.taskId !== '' ? input.taskId : null;
  const isBg = input.kind === 'bg';
  if (info.ok === true) {
    if (info.cancelled === 0) {
      return `停止任务：${target ?? '该任务'} 不在运行（可能已结束）`;
    }
    if (isBg === true) {
      return `停止任务：已请求中止后台任务 ${target ?? '该任务'}，取消中，收尾后回执送达`;
    }
    return `停止任务：已请求中止 ${target ?? '该任务'}，取消中，收尾后回执送达`;
  }
  if (info.reason === 'not-found') {
    return `停止任务：没有在跑的任务：${target ?? ''}（可能已结束，可用 /status 查看）`;
  }
  if (info.reason === 'already-cancelling') {
    return `停止任务：${target ?? '该任务'} 已在取消中（进程退出后会收到「已取消」回执）`;
  }
  return `停止任务：取消失败（${info.reason ?? 'unknown'}）`;
}

/**
 * 在跑清单里的一项：task_run 只给 id；后台任务带 label，标注来源（N4）。
 * @param {string|{id?: string, label?: string|null, kind?: string}} entry
 * @returns {string}
 */
function formatStopTaskEntry(entry) {
  if (typeof entry === 'string') return entry;
  if (entry === null || typeof entry !== 'object') return '';
  const id = typeof entry.id === 'string' ? entry.id : '';
  if (id === '') return '';
  const label = typeof entry.label === 'string' && entry.label !== '' ? entry.label : null;
  if (entry.kind === 'bg') {
    const base = label === null ? `${id}（后台任务）` : `${id}（${label}，后台任务）`;
    // L1（v0.7.17）：cancelling 的行仍在清单里，但要标明已受理取消。
    return entry.state === 'cancelling' ? `${base}（取消中）` : base;
  }
  return id;
}

// ------------------------------------------------------------- 记忆

/**
 * @param {string[]} args `/记忆` 之后的词
 * @param {{store: object, now: number|Date, scope: string}} ctx
 * @returns {{handled: boolean, reply: string}}
 */
function handleMemoryCommand(args, ctx) {
  if (args.length === 0) {
    return { handled: true, reply: formatMemorySummary(ctx.store, ctx.scope) };
  }

  const sub = args[0];
  if (sub === '忘掉' || sub === '彻底忘掉') {
    const immediate = sub === '彻底忘掉';
    const rest = args.slice(1);
    const confirmed = rest.length > 0 && rest[rest.length - 1] === '确认';
    const target = (confirmed ? rest.slice(0, -1) : rest).join(' ').trim();
    if (target === '') {
      return { handled: true, reply: `用法：/记忆 ${sub} <id|关键词>${immediate ? ' [确认]' : ''}` };
    }
    return {
      handled: true,
      reply: forgetReply(ctx, target, { immediate, confirm: confirmed }),
    };
  }

  if (sub === '置顶' || sub === '取消置顶') {
    const id = args[1];
    if (!id) {
      return {
        handled: true,
        reply: `用法：/记忆 ${sub} <id>`,
      };
    }
    return { handled: true, reply: setPinned(ctx.store, id, sub === '置顶') };
  }

  // 未知子命令按未知输入处理，避免把模型该处理的话吞掉。
  return { handled: false, reply: '' };
}

/**
 * 按 kind 统计事实并给出置顶数。
 * @param {object} store
 * @param {string} scope
 * @returns {string}
 */
function formatMemorySummary(store, scope) {
  const counts = factCounts(store, scope);
  if (counts.total === 0) return '记忆：暂无事实（置顶 0 条）。';

  const kinds = Object.entries(counts.byKind)
    .map(([kind, n]) => `${kind} ${n}`)
    .join(' / ');
  return `记忆：${counts.total} 条事实（${kinds}），置顶 ${counts.pinned} 条。`;
}

/**
 * @param {object} store
 * @param {string} scope
 * @returns {{total:number, pinned:number, byKind:Record<string, number>}}
 */
function factCounts(store, scope) {
  if (hasDb(store)) {
    const rows = store.db
      .prepare(
        `SELECT kind, COUNT(*) AS n FROM facts
          WHERE scope = ? AND deleted_at IS NULL AND status <> 'tombstoned'
          GROUP BY kind ORDER BY kind ASC`,
      )
      .all(scope);
    const pinnedRow = store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM facts
          WHERE scope = ? AND deleted_at IS NULL AND status <> 'tombstoned'
            AND salience = 'pinned'`,
      )
      .get(scope);
    const byKind = {};
    let total = 0;
    for (const row of rows) {
      const n = Number(row.n);
      byKind[row.kind] = n;
      total += n;
    }
    return { total, pinned: Number(pinnedRow?.n ?? 0), byKind };
  }

  // 兼容只有 Store 公共 API 的假实现（测试/外部调用）。
  const facts = store.listFacts({ scope, limit: 1000 });
  const byKind = {};
  let pinned = 0;
  for (const fact of facts) {
    byKind[fact.kind] = (byKind[fact.kind] ?? 0) + 1;
    if (fact.salience === 'pinned') pinned += 1;
  }
  return { total: facts.length, pinned, byKind };
}

/**
 * 命令层遗忘入口：id 直接走 forgetMemory；否则按关键词找 active 事实。
 * 显式遗忘的 S1 / 状态板清洗 / 物删（可选）全部在 memory/forget.js 内完成；
 * 命令层不传 llm，因此定向巩固在命令路径上是 skipped（不阻塞 S1）。
 * @param {{store: object, now: number|Date, scope: string}} ctx
 * @param {string} target
 * @param {{immediate: boolean, confirm: boolean}} options
 * @returns {string}
 */
function forgetReply(ctx, target, options) {
  const exact = typeof ctx.store.getFact === 'function' ? ctx.store.getFact(target) : null;
  if (exact) {
    const result = forgetMemory({
      store: ctx.store,
      kind: 'fact',
      id: exact.id,
      at: ctx.now,
      scope: ctx.scope,
      immediate: options.immediate,
      confirm: options.confirm,
    });
    return formatForgetReply(result, exact.id, options);
  }
  return forgetByKeyword(ctx, target, options);
}

/**
 * 关键词遗忘：最多标记 MAX_FORGET 条 active 事实，避免一条命令清空整库。
 * @param {{store: object, now: number|Date, scope: string}} ctx
 * @param {string} target
 * @param {{immediate: boolean, confirm: boolean}} options
 * @returns {string}
 */
function forgetByKeyword(ctx, target, options) {
  const hits = ctx.store.searchBigram(target, { scope: ctx.scope, limit: 10 });
  const ids = [];
  for (const hit of hits) {
    if (hit.type !== 'fact') continue;
    if (ids.length >= MAX_FORGET) break;
    const row = ctx.store.getFact(hit.id);
    if (!row || row.status === 'tombstoned' || row.deleted_at) continue;
    const result = forgetMemory({
      store: ctx.store,
      kind: 'fact',
      id: row.id,
      at: ctx.now,
      scope: ctx.scope,
      immediate: options.immediate,
      confirm: options.confirm,
    });
    if (result.reason === 'needs_confirm') {
      // 彻底忘掉未带「确认」：只提示第一个目标，命中集合保持不变。
      return `回复 /记忆 彻底忘掉 ${row.id} 确认 立即删除`;
    }
    if (result.ok) ids.push(row.id);
  }
  if (ids.length === 0) return `没有找到可遗忘的事实：${target}`;
  if (options.immediate) return `已彻底遗忘：${ids.join('、')}（已物理删除）`;
  return `已标记为遗忘：${ids.join('、')}（7 天后物理删除）`;
}

/**
 * @param {object} result forgetMemory 的结构化结果
 * @param {string} id
 * @param {{immediate: boolean}} options
 * @returns {string}
 */
function formatForgetReply(result, id, options) {
  switch (result.reason) {
    case 'needs_confirm':
      return `回复 /记忆 彻底忘掉 ${id} 确认 立即删除`;
    case 'not_found':
    case 'not_active':
      return `未找到事实：${id}`;
    case 'already_deleted':
      return options.immediate
        ? `已彻底遗忘：${id}（此前已删除）`
        : `已标记为遗忘：${id}（7 天后物理删除）`;
    default:
      if (result.ok && result.purged) return `已彻底遗忘：${id}（已物理删除）`;
      if (result.ok) return `已标记为遗忘：${id}（7 天后物理删除）`;
      return `未找到事实：${id}`;
  }
}

/**
 * 置顶/取消置顶：一次 updateFact 同时写 salience 与 strength_days，
 * 保证 pinned↔NULL、explicit↔365 的 CHECK 约束始终成立。
 * @param {object} store
 * @param {string} id
 * @param {boolean} pinned
 * @returns {string}
 */
function setPinned(store, id, pinned) {
  const fact = store.getFact(id);
  if (!fact || fact.deleted_at) return `未找到事实：${id}`;
  if (pinned) {
    store.updateFact(id, { salience: 'pinned', strength_days: null });
    return `已置顶：${id}`;
  }
  store.updateFact(id, { salience: 'explicit', strength_days: 365 });
  return `已取消置顶：${id}`;
}

// ------------------------------------------------------------- 成本

/** @returns {{tokensIn:number,tokensOut:number,total:number}} */
function emptyCost() {
  return { tokensIn: 0, tokensOut: 0, total: 0 };
}

/** @param {object} cost @param {{in:number,out:number}} parts */
function addCost(cost, parts) {
  cost.tokensIn += parts.tokensIn;
  cost.tokensOut += parts.tokensOut;
  cost.total += parts.tokensIn + parts.tokensOut;
}

/** @param {string} detail */
function parseDetail(detail) {
  if (detail === null || detail === undefined || detail === '') return {};
  if (typeof detail === 'object') return detail;
  try {
    const value = JSON.parse(detail);
    return value !== null && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/** @param {object} detail @returns {{tokensIn:number,tokensOut:number}} */
function tokenParts(detail) {
  return {
    tokensIn: firstNumber(detail, ['tokensIn', 'tokens_in', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens']),
    tokensOut: firstNumber(detail, ['tokensOut', 'tokens_out', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens']),
  };
}

/** @param {object} detail @param {string[]} keys */
function firstNumber(detail, keys) {
  for (const key of keys) {
    const n = Number(detail[key]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/**
 * @param {object} store
 * @param {number} sinceSec
 * @returns {Array<{at:number, detail_json:unknown}>}
 */
function listTokenEvents(store, sinceSec) {
  if (hasDb(store)) {
    return store.db
      .prepare('SELECT at, detail_json FROM memory_events WHERE at >= ? ORDER BY at ASC')
      .all(sinceSec);
  }
  return store
    .listEvents({ limit: 1000 })
    .filter((row) => toMillis(row.at) / 1000 >= sinceSec);
}

/**
 * 成本文案；budget 存在时追加今日配额/熔断状态（M4）。
 * @param {{today:object, month:object}} summary
 * @param {{dailyTokens?: number, dailyLimit?: number, tripped?: boolean}} [budget]
 */
function formatCost(summary, budget) {
  let text = `成本：今日 ${summary.today.total} tokens（入 ${summary.today.tokensIn} / 出 ${summary.today.tokensOut}）`
    + `｜本月 ${summary.month.total} tokens（入 ${summary.month.tokensIn} / 出 ${summary.month.tokensOut}）`;
  if (budget !== null && typeof budget === 'object') {
    const daily = Number(budget.dailyTokens) || 0;
    const limit = Number(budget.dailyLimit) || DAILY_TOKEN_LIMIT;
    text += `｜今日配额 ${daily} / ${limit}`;
    if (budget.tripped === true) text += '（已熔断）';
  }
  return text;
}

// ------------------------------------------------------------- 线程/状态

/** @param {object[]} rows @param {string} timeZone */
function formatThreads(rows, timeZone) {
  if (rows.length === 0) return '线程目录：暂无。';
  const lines = ['线程目录（' + rows.length + '）：', 'key | 状态 | 名称 | 最后活跃'];
  for (const row of rows) {
    lines.push(`${row.key} | ${row.status} | ${row.name} | ${formatDate(row.last_active_at, timeZone)}`);
  }
  return lines.join('\n');
}

/**
 * RSS 三档阈值行（N-M3/W4-10）。接线层未传 rssLimits 时返回 null，
 * 保持旧快照格式不变（命令层可被单测直接调用）。
 * @param {object} [budget]
 * @returns {string|null}
 */
function formatRssLimits(budget) {
  const limits = budget?.rssLimits;
  if (limits === null || limits === undefined || typeof limits !== 'object') return null;
  const warn = formatGiB(limits.warnGiB);
  const stop = formatGiB(limits.stopGiB);
  const mainOnly = formatGiB(limits.mainOnlyGiB);
  if (warn === null || stop === null || mainOnly === null) return null;
  return `RSS 阈值：warn ${warn}GiB / stop ${stop}GiB / main_only ${mainOnly}GiB`;
}

/** @param {unknown} value @returns {string|null} */
function formatGiB(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return String(Math.round(n * 100) / 100);
}

/** @param {object} store @param {string} scope @param {object|undefined} metrics @param {string} timeZone @param {object} [budget] @param {{threadsSupported?: boolean, mainSession?: {id?: string|null, binding?: string}, threadAgentPreset?: string|null, persona?: {name?: string, version?: number, status?: string, path?: string|null, reason?: string|null}, shadow?: {mode?: string}, emotion?: object}} [options] */
/**
 * A1：今日用量按来源占比；没有样本（total=0）时整行省略。
 * @param {{total?: number, cacheHit?: number, bySource?: {source:string,label?:string,total:number,share:number}[]}} [usage]
 * @returns {string|null}
 */
function formatTokenUsageLine(usage) {
  if (usage === null || usage === undefined || typeof usage !== 'object') return null;
  const total = Number(usage.total);
  if (!Number.isFinite(total) || total <= 0) return null;
  const rows = Array.isArray(usage.bySource) ? usage.bySource : [];
  const parts = rows
    .filter((row) => Number(row?.total) > 0)
    .slice(0, 5)
    .map((row) => {
      const label = row.label ?? TOKEN_SOURCE_LABELS[row.source] ?? String(row.source);
      const share = Math.round((Number(row.share) || 0) * 100);
      return `${label} ${share}%`;
    });
  const cacheHit = Number(usage.cacheHit);
  const cacheText = Number.isFinite(cacheHit) && cacheHit > 0 ? `｜缓存命中 ${cacheHit} tokens` : '';
  return `今日用量：${total} tokens（${parts.join(' / ')}）${cacheText}`;
}

function formatStatus(store, scope, metrics, timeZone, budget, options = {}) {
  const stats = store.stats();
  const tables = [
    'entities', 'episodes', 'facts', 'reminders', 'state_board', 'state_board_rev',
    'threads', 'consolidations', 'memory_events',
  ];
  const counts = tables.map((table) => `${table} ${stats[table] ?? 0}`).join(' / ');
  const watermark = store.getWatermark(scope);
  const job = latestConsolidation(store, scope);
  const jobText = job
    ? `${job.kind} ${job.status} upto_seq=${job.upto_seq}（${formatDateTime(job.started_at, timeZone)}）`
    : '无';
  const fts = `fts ${stats.fts_facts ?? 0}/${stats.fts_episodes ?? 0}`;
  const tokenText = formatTokenSnapshot(metrics, budget);
  const failureText = formatFailureStatus(store, timeZone);
  const limitsText = formatRssLimits(budget);
  const usageLine = formatTokenUsageLine(options.tokenUsage);
  const lines = [`状态：${counts} / ${fts}${tokenText}`];
  if (limitsText !== null) lines.push(limitsText);
  // A1：今日按来源的 token 账本（只在接线层传入时输出）。
  if (usageLine !== null) lines.push(usageLine);
  // H3②：宿主没有 sessionController 时线程/任务工具虽已注册但调用会返回
  // capability_missing，状态里说清楚，免得用户以为 /线程 为空是数据问题。
  if (options.threadsSupported === false) {
    lines.push(THREADS_UNSUPPORTED_TEXT);
  }
  // C5-M1：web-app 默认不启用 compaction-basic（disabled:true），插件只能靠
  // 宿主 compactRegion 压缩；能力位为 false 时说明原因与开关，避免「占内存」误判。
  if (options.compactionSupported === false) {
    lines.push(COMPACTION_DISABLED_TEXT);
  } else if (options.compactionSupported === true) {
    const pending = Number(options.pendingCompactions);
    const suffix = Number.isFinite(pending) && pending > 0 ? `，待压缩 ${pending} 个区间` : '';
    lines.push(`${COMPACTION_ENABLED_TEXT}${suffix}`);
  }
  // D21-H4：后台任务 systemd 模式与可用性；只在接线层传入 bg 时输出（旧调用方格式不变）。
  const bgLine = formatBgLine(options.bg);
  if (bgLine !== null) lines.push(bgLine);
  // R22-H1（v0.7.13）：回执出站通道（dsh-im）状态；只在接线层传入 receipt 时输出。
  const receiptLine = formatReceiptLine(options.receipt);
  if (receiptLine !== null) lines.push(receiptLine);
  // v0.7.17 H1-A：历史回填只读状态（未传 options 时整行省略，保持旧 golden）。
  const backfillLine = formatBackfillLine(options.backfill);
  if (backfillLine !== null) lines.push(backfillLine);
  // v0.7.17 M2：FTS 投影自检（异常或非零才输出；全零/未接线时整行省略）。
  const ftsLine = formatFtsLine(options.fts);
  if (ftsLine !== null) lines.push(ftsLine);
  // L5（v0.7.18）：今日查重裁决次数（0 或未接线时整行省略，旧 golden 不变）。
  const dedupeLine = formatDedupeLine(options.dedupe);
  if (dedupeLine !== null) lines.push(dedupeLine);
  // T1（v0.7.19）：工具输出裁剪累计（0 或未接线时整行省略，旧 golden 不变）。
  const pruneLine = formatPruneLine(options.prune);
  if (pruneLine !== null) lines.push(pruneLine);
  // G0-9：最近一次压缩/巩固实际耗时（只观测，不设超时）；无样本显示 —。
  // timing 只在接线层传入时输出，保持旧调用方（单测）的 /状态 格式不变。
  if (options.timing !== null && options.timing !== undefined && typeof options.timing === 'object') {
    lines.push(...formatTimingLines(options.timing));
  }
  // H1（v0.7.22）：连续 unbalanced-boundary / 最近一次强制重建 / 当前 missing。
  const surfaceHealthLine = formatSurfaceHealthLine(options.surfaceHealth, timeZone);
  if (surfaceHealthLine !== null) lines.push(surfaceHealthLine);
  // C120-M3/L1：巩固记录按状态分档——empty（区间里没有用户/助手正文）不算失败，
  // 与 failed 分开显示；有未恢复的压缩失败时给出连续次数与最后一条错误原文（不截断）。
  lines.push(...formatConsolidationHealthLines(store, scope));
  // A6：压缩底只在压过至少一次（有实测样本）时输出；仍超目标时给出 calibrate 提示。
  if (
    options.compact !== null &&
    options.compact !== undefined &&
    typeof options.compact === 'object' &&
    Number.isFinite(options.compact.floor)
  ) {
    const bits = [`目标 ${options.compact.target}`];
    if (Number.isFinite(options.compact.minIncrementTokens)) {
      bits.push(`增量门槛 ${options.compact.minIncrementTokens}`);
    }
    if (Number.isFinite(options.compact.cooldownTurns)) {
      bits.push(`冷却 ${options.compact.cooldownTurns} 轮`);
    }
    let line = `压缩底：${options.compact.floor} tokens（${bits.join('，')}）`;
    if (options.compact.over) line += '；压后仍超目标，建议 calibrate';
    lines.push(line);
  }
  // A2：额度闸门行（紧张时给暂停截止；充裕时给各窗口余量）。不传则整行省略。
  const quotaLine = formatQuotaStatusLine(options.quota, timeZone);
  if (quotaLine !== null) lines.push(quotaLine);
  // V3-M2：主会话绑定对排障关键（提醒投错会话时先看这里）。
  const mainSession = options.mainSession;
  if (mainSession !== null && mainSession !== undefined && typeof mainSession === 'object') {
    const binding = typeof mainSession.binding === 'string' && mainSession.binding !== ''
      ? mainSession.binding
      : 'latest-user';
    const id = typeof mainSession.id === 'string' && mainSession.id !== '' ? mainSession.id : '未绑定';
    lines.push(`主会话：${id}（绑定 ${binding}）`);
  }
  // v0.7.21 L5（可选）：插件版本行紧跟在主会话之后；取不到包元数据时整行省略。
  if (typeof options.pluginVersion === 'string' && options.pluginVersion.trim() !== '') {
    lines.push(`插件：dsh-companion v${options.pluginVersion.trim()}`);
  }
  // V10-H1：线程 preset 是否来自配置；排障 preset_unknown 时先看这一行。
  const threadPreset = typeof options.threadAgentPreset === 'string'
    && options.threadAgentPreset.trim() !== ''
    ? options.threadAgentPreset.trim()
    : null;
  lines.push(threadPreset === null
    ? '线程 preset：宿主默认'
    : `线程 preset：${threadPreset}（配置：thread.agentPreset）`);
  // v0.4.12：人格卡来源（内置默认 / 文件路径 / 加载失败原因）；只在接线层传入时输出，
  // 旧调用方（单测/其它宿主）不传则整行省略，输出格式不变。
  const personaLine = formatPersonaLine(options.persona);
  if (personaLine !== null) lines.push(personaLine);
  // P2（v0.5.0）：部署人设遮蔽状态；只在接线层传入 options.shadow 时输出。
  const shadowLine = formatShadowLine(options.shadow);
  if (shadowLine !== null) lines.push(shadowLine);
  // P3-c：情绪状态行。只在接线层传入 options.emotion 时输出，旧调用方格式不变。
  const emotionLine = formatEmotionLine(store, scope, options.emotion, options.now, timeZone);
  if (emotionLine !== null) lines.push(emotionLine);
  // V50-L3：最近一次装配（时间/遮蔽/段字数与短哈希/本轮情绪句）；不传则整行省略。
  const assemblyLine = formatAssemblyLine(options.assembly, options.now, timeZone);
  if (assemblyLine !== null) lines.push(assemblyLine);
  // v0.6-E4：判定器（规则 / 模型）、近 24h 来源占比、平均与 p95 延迟、最近一次失败。
  const appraiserLine = formatAppraiserLine(options.appraiser);
  if (appraiserLine !== null) lines.push(appraiserLine);
  lines.push(`水位 ${scope}：${watermark}`, `最近 job：${jobText}`, failureText);
  return lines.join('\n');
}

/**
 * H1（v0.7.22）：`/状态` 的配平索引健康行。
 * @param {{unbalancedBoundaryStreak?: number, lastForceRebuildAt?: number|null,
 *          missing?: number, incomplete?: number}|null|undefined} health
 * @param {string} timeZone
 * @returns {string|null} 未接线（undefined/null）时省行
 */
function formatSurfaceHealthLine(health, timeZone) {
  if (health === null || health === undefined || typeof health !== 'object') return null;
  const streak = Number.isFinite(Number(health.unbalancedBoundaryStreak))
    ? Math.max(0, Math.trunc(Number(health.unbalancedBoundaryStreak)))
    : 0;
  const missing = Number.isFinite(Number(health.missing))
    ? Math.max(0, Math.trunc(Number(health.missing)))
    : 0;
  const incomplete = Number.isFinite(Number(health.incomplete))
    ? Math.max(0, Math.trunc(Number(health.incomplete)))
    : 0;
  const last = Number(health.lastForceRebuildAt);
  const when = Number.isFinite(last) && last > 0
    ? formatDateTime(Math.floor(last / 1000), timeZone)
    : '未执行';
  const extra = incomplete > 0 ? `（incomplete ${incomplete}）` : '';
  return `配平索引：连续 unbalanced-boundary ${streak} 次；最近 forceRebuild ${when}；missing ${missing}${extra}`;
}

/**
 * D21-H4（v0.7.10）：后台任务行。
 *
 * 输出：`后台任务：user 模式` / `后台任务：system 模式` /
 * `后台任务：不可用（<原因>）`；cgroup 控制器缺失时追加
 * `；MemoryMax/CPUQuota 不生效（缺 <控制器>）`——只告警，不阻止使用。
 *
 * @param {{available?: unknown, mode?: unknown, reason?: unknown, message?: unknown,
 *          missingControllers?: unknown}} [bg]
 * @returns {string|null} 未传 bg 时返回 null（不输出该行）
 */
function formatBgLine(bg) {
  if (bg === null || bg === undefined || typeof bg !== 'object') return null;
  // 自检还在跑：给一行状态，不至于让用户以为行丢了。
  if (bg.pending === true) return '后台任务：检测中…';
  const mode = bg.mode === 'user' ? 'user' : (bg.mode === 'system' ? 'system' : null);
  if (bg.available === false) {
    const reasonText = typeof bg.message === 'string' && bg.message.trim() !== ''
      ? bg.message.trim()
      : (typeof bg.reason === 'string' && bg.reason.trim() !== '' ? bg.reason.trim() : '未知原因');
    const modeText = mode === null ? '' : `（${mode} 模式）`;
    return `后台任务：不可用（${reasonText}）${modeText}`;
  }
  if (mode === null) return null;
  let line = `后台任务：${mode} 模式`;
  const missing = Array.isArray(bg.missingControllers)
    ? bg.missingControllers.filter((entry) => typeof entry === 'string' && entry !== '')
    : [];
  if (missing.length > 0) {
    line += `；MemoryMax/CPUQuota 不生效（缺 ${missing.join('/')}）`;
  }
  return line;
}

/**
 * `/状态` 的历史回填只读行（v0.7.17 H1-A）。
 *
 * 未传 `backfill` 时返回 null —— 命令层必须整行省略，避免破坏既有 golden。
 * 只读：数据来自 `compact_backfill:*` meta（H1-B 才写），缺失时显示明确默认值。
 *
 * @param {{enabled?: boolean, cursorSeq?: number|null, todayCount?: number,
 *          maxPerDay?: number, chunkTokens?: number, lastFloor?: number|null}|null|undefined} backfill
 * @returns {string|null}
 */
function formatBackfillLine(backfill) {
  if (backfill === null || backfill === undefined || typeof backfill !== 'object') return null;
  if (backfill.enabled !== true) return '回填：关（compact.backfill.enabled=false）';
  const bits = ['回填：开'];
  bits.push(backfill.cursorSeq === null || backfill.cursorSeq === undefined
    ? '游标 无（从水位后第一段起）'
    : `游标 seq ${backfill.cursorSeq}`);
  const maxPerDay = Number.isFinite(Number(backfill.maxPerDay)) ? Math.trunc(Number(backfill.maxPerDay)) : 0;
  const todayCount = Number.isFinite(Number(backfill.todayCount)) ? Math.trunc(Number(backfill.todayCount)) : 0;
  bits.push(`今日 ${todayCount}/${maxPerDay} 批`);
  bits.push(backfill.lastFloor !== null && backfill.lastFloor !== undefined && Number.isFinite(Number(backfill.lastFloor))
    ? `最近压后底 ${Math.trunc(Number(backfill.lastFloor))} tokens`
    : '最近压后底 无记录');
  return bits.join(' · ');
}

/**
 * `/状态` 的 FTS 自检行（v0.7.17 M2）。
 *
 * 口径（07 §7.8，方案 B：S1 软删保留 FTS 到 S2 purge）：
 * - `orphans`（FTS 行主表已无）= 异常，可清理；
 * - `missing`（active 主表行没有 FTS 投影）= 异常，检索会漏召回；
 * - `inactiveWithFts`（tombstoned/deleted 行仍带 FTS）= **正常**，只作信息展示。
 * 未接线（undefined）或全零时返回 null —— `/状态` 保持最短，旧 golden 不变。
 *
 * @param {{orphans?: number, missing?: number, inactiveWithFts?: number,
 *          factOrphans?: number, episodeOrphans?: number}|null|undefined} fts
 * @returns {string|null}
 */
function formatFtsLine(fts) {
  if (fts === null || fts === undefined || typeof fts !== 'object') return null;
  const count = (value) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0);
  const orphans = count(fts.orphans);
  const missing = count(fts.missing);
  const inactive = count(fts.inactiveWithFts);
  if (orphans === 0 && missing === 0 && inactive === 0) return null;
  const bits = [];
  if (orphans > 0) bits.push(`FTS 孤儿 ${orphans}`);
  if (missing > 0) bits.push(`缺投影 ${missing}`);
  if (inactive > 0) bits.push(`已遗忘仍留索引 ${inactive}（S2 清理）`);
  return `FTS 自检：${bits.join(' · ')}`;
}

/**
 * L5（v0.7.18）：`/状态` 的「今日查重裁决」一行。
 *
 * 参照 {@link formatFtsLine} / {@link formatBackfillLine} 的 null-省行先例：
 * 未接线（undefined）或计数为 0 时返回 null，整行省略——旧 golden 零波及；
 * 只有当日确实发生过 ask 档裁决才多一行。
 *
 * @param {{count?: number, date?: string}|null|undefined} dedupe
 * @returns {string|null}
 */
function formatDedupeLine(dedupe) {
  if (dedupe === null || dedupe === undefined || typeof dedupe !== 'object') return null;
  const count = Number.isFinite(Number(dedupe.count)) ? Math.max(0, Math.trunc(Number(dedupe.count))) : 0;
  if (count === 0) return null;
  return `查重裁决（今日）：${count} 次`;
}

/**
 * T1（v0.7.19）：`/状态` 的「工具输出裁剪」一行。
 *
 * 照 {@link formatDedupeLine} 的 null-省行先例：未接线（undefined）、计数为 0 或
 * 坏数据时返回 null，整行省略——旧 golden 零波及；只有真的裁过工具输出才多一行。
 * 口径是**累计**（`prune_stats:<scope>` 跨日/跨重启累加），与「今日查重裁决」不同。
 *
 * @param {{count?: number, charsRemoved?: number}|null|undefined} prune
 * @returns {string|null}
 */
function formatPruneLine(prune) {
  if (prune === null || prune === undefined || typeof prune !== 'object') return null;
  const count = Number.isFinite(Number(prune.count)) ? Math.max(0, Math.trunc(Number(prune.count))) : 0;
  if (count === 0) return null;
  const charsRemoved = Number.isFinite(Number(prune.charsRemoved))
    ? Math.max(0, Math.trunc(Number(prune.charsRemoved)))
    : 0;
  return `工具输出裁剪：累计 ${count} 条 / ${charsRemoved} 字符`;
}

/**
 * `/记忆 回填` 的只读预演文本（v0.7.17 H1-A）。
 *
 * 纯渲染：选区与估算由 `session/backfill.js` 算好传入；这里不查库、不调模型。
 * 模型调用次数按「每批巩固 1 + 压缩摘要 1」分项给出，去重裁决明确标注未计入。
 *
 * @param {{scope: string, enabled: boolean, chunkTokens: number, maxPerDay: number,
 *          watermarkSeq: number|null, status: object, plan: object, estimate: object}} input
 * @returns {string}
 */
export function formatBackfillPreview(input = {}) {
  const scope = typeof input.scope === 'string' ? input.scope : 'main';
  const plan = input.plan ?? {};
  const estimate = input.estimate ?? {};
  const status = input.status ?? {};
  const chunks = Array.isArray(plan.chunks) ? plan.chunks : [];
  const lines = [
    `回填预演（只读；不写库、不推进游标、不调模型）`,
    `作用域：${scope} · 开关：${input.enabled === true ? '开' : '关（compact.backfill.enabled=false）'}`,
  ];
  const rawWatermark = input.watermarkSeq;
  const watermarkSeq = rawWatermark === null || rawWatermark === undefined
    ? null
    : (Number.isFinite(Number(rawWatermark)) ? Number(rawWatermark) : null);
  lines.push(`水位：${watermarkSeq === null ? '无（尚无压缩水位）' : `seq ${watermarkSeq}`} · 游标：${plan.cursorSeq === null || plan.cursorSeq === undefined ? '无' : `seq ${plan.cursorSeq}`}`);
  if (chunks.length === 0) {
    lines.push(`可回填：0 批（${backfillReasonText(plan.reason)}）`);
  } else {
    const total = chunks.reduce((sum, chunk) => sum + (Number(chunk.tokens) || 0), 0);
    lines.push(`可回填：${chunks.length} 批 / ${total} tokens（单批上限 ${input.chunkTokens ?? 0} tokens）`);
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      lines.push(`  #${index + 1} seq ${chunk.startSeq}–${chunk.endSeq} · ${chunk.tokens} tokens · ${chunk.count} 节点`);
    }
  }
  lines.push(`水位后不可回填：${estimate.unreclaimableTokens ?? 0} tokens（本轮回填碰不到）`);
  lines.push(`理论压后底上限：${estimate.floorUpperBound ?? 0} tokens（= 剩余 ${Math.max(0, (estimate.totalTokens ?? 0) - (estimate.reclaimableTokens ?? 0))} + 摘要上限 ${estimate.summaryTokensUpper ?? 0}，每批按 2048 估）`);
  const calls = estimate.modelCalls ?? {};
  lines.push(`预计模型调用：${calls.total ?? 0} 次（巩固 ${calls.consolidate ?? 0} + 压缩摘要 ${calls.compact ?? 0}；去重裁决未计入，至多 1 次/批，视候选而定）`);
  const todayCount = Number.isFinite(Number(status.todayCount)) ? Math.trunc(Number(status.todayCount)) : 0;
  const maxPerDay = Number.isFinite(Number(input.maxPerDay)) ? Math.trunc(Number(input.maxPerDay)) : 0;
  lines.push(`今日批数：${todayCount}/${maxPerDay}`);
  return lines.join('\n');
}

/**
 * 选区停止原因的中文短句（预演用）。
 * @param {string} reason
 * @returns {string}
 */
function backfillReasonText(reason) {
  switch (reason) {
    case 'no-watermark': return '尚无正常压缩水位，暂无可回填区间';
    case 'stale-watermark': return '水位不在当前 surface（可能刚被压缩替换）';
    case 'stale-cursor': return '游标不在当前 surface，需先重置游标';
    case 'watermark-before-cursor': return '游标已到水位之前，没有剩余区间';
    case 'system-boundary': return '下一段遇到系统节点，已收尾';
    case 'summary-boundary': return '下一段是压缩摘要节点，已跳过';
    case 'unbalanced-boundary': return '工具配对不平衡，本批作废';
    case 'empty-surface': return '当前会话没有 surface';
    case 'no-replaceable-range': return '起点之后没有可替换节点';
    case 'no-chunk': return '没有满足预算的连续原文区间';
    case 'budget': return '已按单批预算切分到水位';
    default: return '没有可回填区间';
  }
}

/**
 * /状态 里的「回执通道」行。
 *
 * v0.7.15（P1）：回执只投主会话（空闲唤醒、忙时 steer），dsh-im 直发已停用。
 * 格式：
 * - `回执通道：主会话（session-notice）`；配了旧 `receipt.im` 时追加
 *   `；receipt.im 已停用`；有投递记录时追加 `；最近投递：成功` 或
 *   `；最近投递：失败（<code>）`。
 * - `回执通道：不可用（<原因>）`：主会话取不到等异常态（保留展示）。
 *
 * @param {{available?: unknown, channel?: unknown, mode?: unknown, imConfigured?: unknown,
 *          reason?: unknown, message?: unknown, lastDelivery?: unknown}} [receipt]
 * @returns {string|null} 未传 receipt（旧调用方）时返回 null
 */
function formatReceiptLine(receipt) {
  if (receipt === null || receipt === undefined || typeof receipt !== 'object') return null;
  if (receipt.available === false) {
    const reasonText = typeof receipt.message === 'string' && receipt.message.trim() !== ''
      ? receipt.message.trim()
      : (typeof receipt.reason === 'string' && receipt.reason.trim() !== '' ? receipt.reason.trim() : '未知原因');
    return `回执通道：不可用（${reasonText}）`;
  }
  let line = '回执通道：主会话（session-notice）';
  if (receipt.imConfigured === true) line += '；receipt.im 已停用';
  const last = receipt.lastDelivery;
  if (last !== null && last !== undefined && typeof last === 'object') {
    if (last.ok === true) {
      line += '；最近投递：成功';
    } else {
      const code = typeof last.code === 'string' && last.code !== '' ? `（${last.code}）` : '';
      line += `；最近投递：失败${code}`;
    }
  }
  return line;
}

/**
 * v0.4.12：人格卡来源行。
 *
 * 格式：`人格卡：<name> v<version>（<路径> | 内置默认 | 加载失败，已用内置：<原因>）`
 * 加载失败的原因已含解析后路径与错误码，这里不再重复；卡正文永不进 /状态。
 *
 * @param {{name?: unknown, version?: unknown, status?: unknown, path?: unknown, reason?: unknown}} [persona]
 * @returns {string|null} 未传 persona 时返回 null（不输出该行）
 */
function formatPersonaLine(persona) {
  if (persona === null || persona === undefined || typeof persona !== 'object') return null;
  const name = typeof persona.name === 'string' && persona.name.trim() !== ''
    ? persona.name.trim()
    : '未知';
  const version = Number.isInteger(persona.version) && persona.version > 0 ? ` v${persona.version}` : '';
  let source;
  if (persona.status === 'fallback') {
    const reason = typeof persona.reason === 'string' && persona.reason.trim() !== ''
      ? persona.reason.trim()
      : '原因未知';
    source = `加载失败，已用内置：${reason}`;
  } else if (persona.status === 'file') {
    source = typeof persona.path === 'string' && persona.path.trim() !== ''
      ? persona.path.trim()
      : '路径未知';
  } else {
    source = '内置默认';
  }
  return `人格卡：${name}${version}（${source}）`;
}

/**
 * P2（v0.5.0）：部署人设遮蔽状态行。
 *
 * 只反映实际注册结果（接线层注册失败按 'off' 传），不读配置原文。
 *
 * @param {{mode?: unknown}} [shadow]
 * @returns {string|null} 未传 shadow 时返回 null（不输出该行）
 */
function formatShadowLine(shadow) {
  if (shadow === null || shadow === undefined || typeof shadow !== 'object') return null;
  if (shadow.mode === 'off') return '部署人设：宿主默认';
  if (shadow.mode === 'rewrite') return '部署人设：已替换（人格卡身份）';
  if (shadow.mode === 'takeover') return '部署人设：已接管';
  return null;
}

/**
 * V50-L3：最近一次装配。
 *
 * 只展示可验证的元数据：时间、遮蔽模式、prefix 是否真的被改写、各段字数与短哈希、
 * 本轮情绪句。卡正文、段正文一律不进这一行——记录层也从不保存它们。
 *
 * @param {object|undefined} assembly 装配记录（createAssemblyRecord 产出的对象）
 * @param {number} now
 * @param {string} timeZone
 * @returns {string|null} 未传或尚无记录时返回 null
 */
function formatAssemblyLine(assembly, now, timeZone) {
  const snapshot = describeAssembly(assembly);
  if (snapshot === null) return null;
  // 取三者里最新的一次：装配（静态段）发生在 apply，遮蔽与情绪句每轮都可能更新，
  // 只按顺序短路会让刚发生的改写显示成「1 小时前」。
  const stamps = [snapshot.sectionsAt, snapshot.shadowAt, snapshot.emotionAt]
    .filter((value) => typeof value === 'number' && Number.isFinite(value));
  const at = stamps.length > 0 ? Math.max(...stamps) : null;
  const when = at === null ? '时间未知' : formatRelativeTimeCn(at, now, timeZone);
  const parts = [`最近一次装配：${when === '' ? '时间未知' : when}`];
  const mode = snapshot.shadowMode === 'rewrite'
    ? '已替换（rewrite）'
    : snapshot.shadowMode === 'takeover' ? '已接管（takeover）' : '宿主默认';
  parts.push(`部署人设 ${mode}`, snapshot.shadowRewritten ? 'prefix 已改写' : 'prefix 未改写');
  if (snapshot.sections.length > 0) {
    const segments = snapshot.sections.map((section) => {
      const name = displaySectionName(section?.name);
      const hash = typeof section?.hash === 'string' && section.hash !== '' ? section.hash : '—';
      return `${name} ${section?.chars ?? 0}/${hash}`;
    });
    parts.push(`段 ${segments.join('、')}`);
  }
  if (snapshot.emotionText !== '') parts.push(`情绪句「${snapshot.emotionText}」`);
  return parts.join('；');
}

/** P3-c：情绪事件类型 → /状态 里的中文标签；白名单之外（ambient）不展示。 */
/**
 * v0.6-E4：判定器状态行。只输出模式、24h 计数、延迟与失败码，不含任何文本。
 *
 * @param {{mode?: string, stats?: {llm?: number, rules?: number, fallback?: number, total?: number,
 *   avgMs?: number|null, p95Ms?: number|null, lastError?: {at: number, code: string}|null}}|null|undefined} appraiser
 * @returns {string|null}
 */
function formatAppraiserLine(appraiser) {
  if (appraiser === null || typeof appraiser !== 'object') return null;
  const mode = appraiser.mode === 'llm' ? '模型' : '规则';
  const stats = appraiser.stats;
  if (mode === '规则' || stats === null || typeof stats !== 'object' || (stats.total ?? 0) === 0) {
    return `判定器：${mode}（近 24h 无判定）`;
  }
  const llm = stats.llm ?? 0;
  const fallback = stats.fallback ?? 0;
  const total = llm + fallback;
  const share = (count) => `${Math.round((count / Math.max(total, 1)) * 100)}%`;
  const parts = [`模型 ${llm}（${share(llm)}）`, `规则兜底 ${fallback}（${share(fallback)}）`];
  if (Number.isFinite(stats.avgMs)) parts.push(`平均 ${stats.avgMs}ms`);
  if (Number.isFinite(stats.p95Ms)) parts.push(`p95 ${stats.p95Ms}ms`);
  const error = typeof stats.lastError?.code === 'string' ? stats.lastError.code : null;
  const tail = error === null ? '' : `，最近失败 ${error}`;
  return `判定器：${mode}（近 24h ${parts.join('，')}${tail}）`;
}

const EMOTION_EVENT_LABELS = Object.freeze({
  greeting: '问候',
  care: '关心',
  share: '分享',
  thanks: '谢谢',
  complain: '抱怨',
  cold: '冷淡',
  reunion: '重逢',
  goodnight: '晚安',
  conflict: '冲突',
  comfort: '安慰',
  // V50-M1：指向她的负面话 / 用户自述疲惫，分开标注。
  blame: '指责',
  vent: '倾诉',
  // v0.5.2：用户在担心「是不是惹到她了」——她收到的是被在意。
  reassure: '被在意',
});

/**
 * P3-c：情绪状态行。
 *
 * - 未传 options.emotion（旧调用方）→ null，整行省略，输出格式不变；
 * - 未启用 → `情绪：未启用`，**不读库**；
 * - 启用但还没有状态 → `情绪：未开始`；
 * - 有状态 → `情绪：<describe>（最近：问候 5 分钟前 / 分享 2 小时前）`，
 *   最近事件最多 3 条、只展示白名单类型。
 *
 * @param {object} store
 * @param {string} scope
 * @param {{enabled?: boolean}|undefined} options
 * @param {number|undefined} now 毫秒时间戳
 * @param {string} timeZone
 * @returns {string|null}
 */
function formatEmotionLine(store, scope, options, now, timeZone) {
  if (options === null || options === undefined) return null;
  if (options.enabled !== true) return '情绪：未启用';

  let state;
  let events;
  try {
    state = store.getEmotionState(scope);
    events = state === null ? [] : store.listEmotionEvents(scope, 3);
  } catch {
    // 情绪只是展示项：读库失败不拖垮 /状态。
    return '情绪：未开始';
  }
  if (state === null) return '情绪：未开始';

  let line = `情绪：${describe(state)}`;
  const recent = [];
  for (const event of Array.isArray(events) ? events : []) {
    const label = EMOTION_EVENT_LABELS[event?.type];
    if (label === undefined) continue;
    const when = formatRelativeTimeCn(event.at, now, timeZone);
    if (when === '') continue;
    recent.push(`${label} ${when}`);
    if (recent.length >= 3) break;
  }
  if (recent.length > 0) line += `（最近：${recent.join(' / ')}）`;
  return line;
}

/**
 * P3-c：中文相对时间（复用现有 zonedDayKey 做日历日判定，不新增依赖）。
 *
 * 口径：<1 分钟「刚刚」；<1 小时「N 分钟前」；<24 小时「N 小时前」；
 * 配置时区的日历日差 1 天「昨天」；再早「N 天前」。未来时间按「刚刚」；
 * 非法入参返回空串（调用方跳过）。
 *
 * @param {number|Date} value 事件时间
 * @param {number|Date} now 当前时间
 * @param {string} [timeZone=DEFAULT_TIMEZONE]
 * @returns {string}
 */
export function formatRelativeTimeCn(value, now, timeZone = DEFAULT_TIMEZONE) {
  if (!isValidTimeZone(timeZone)) return '';
  const rawAt = value instanceof Date ? value.getTime() : Number(value);
  const rawNow = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(rawAt) || !Number.isFinite(rawNow)) return '';
  const at = toMillis(rawAt);
  const current = toMillis(rawNow);
  if (!Number.isFinite(at) || !Number.isFinite(current)) return '';
  const diff = current - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;

  const days = zonedDayNumberAt(current, timeZone) - zonedDayNumberAt(at, timeZone);
  if (days === 1) return '昨天';
  if (days > 1) return `${days} 天前`;
  return `${Math.floor(diff / 3_600_000)} 小时前`;
}

/**
 * 配置时区下的「日历日序号」，用于跨时区/跨 DST 的昨天判定。
 * @param {number} ms
 * @param {string} timeZone
 * @returns {number}
 */
function zonedDayNumberAt(ms, timeZone) {
  const [year, month, day] = zonedDayKey(ms, timeZone).split('-').map(Number);
  return Math.round(Date.UTC(year, month - 1, day) / 86_400_000);
}

/**
 * t17：从审计事件里找最近一次失败/重试/job 失败，供 /状态 展示。
 * 只读、异常安全；事件不存在时显示「无」。
 * @param {object} store
 * @param {string} timeZone
 * @returns {string}
 */
function formatFailureStatus(store, timeZone) {
  let rows = [];
  try {
    rows = typeof store?.listEvents === 'function' ? store.listEvents({ limit: 200 }) : [];
  } catch {
    rows = [];
  }
  let lastError = null;
  let lastRetry = null;
  let lastJobFailed = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const detail = parseDetailJson(row?.detail_json);
    const reason = String(row?.reason ?? '');
    const kind = typeof detail?.kind === 'string' ? detail.kind : '';
    if (lastError === null && (reason === 'consolidation_failed' || reason === 'consolidation_failed_final')) {
      lastError = describeFailure(row, detail, timeZone, '巩固失败');
    }
    if (lastRetry === null && (reason === 'retry' || reason.startsWith('job_retry') || kind === 'retry' || kind === 'job_retry')) {
      lastRetry = describeRetry(row, detail, timeZone);
    }
    if (lastJobFailed === null && (reason.startsWith('job_error') || reason === 'backup_failed' || kind === 'job_error')) {
      lastJobFailed = describeFailure(row, detail, timeZone, 'job 失败');
    }
    if (lastError !== null && lastRetry !== null && lastJobFailed !== null) break;
  }
  return `最近失败：${lastError ?? '无'}\n最近重试：${lastRetry ?? '无'}\n最近 job 失败：${lastJobFailed ?? '无'}`;
}

/**
 * C120-M3 / C120-L1：巩固记录的健康度行。
 *
 * - `empty`（区间剔除注入消息后没有用户/助手正文）不是失败，必须与 `failed`
 *   分开计数，否则空区间会被误读成模型反复出错；两者的条数都来自
 *   `store.consolidationStatusCounts(scope)`（consolidations.status 聚合）。
 * - 压缩失败是另一条链路：宿主 compactRegion 抛错时 pending 会被保留重试，
 *   连续失败次数与最后一条错误由 state/compaction-failures.js 记在 meta 里。
 *   这里输出的是原文（不截断），否则最关键的括号/边界信息会被切掉。
 * @param {object} store
 * @param {string} scope
 * @returns {string[]}
 */
function formatConsolidationHealthLines(store, scope) {
  const lines = [];
  let counts = null;
  try {
    counts = typeof store?.consolidationStatusCounts === 'function'
      ? store.consolidationStatusCounts(scope)
      : null;
  } catch {
    counts = null;
  }
  if (counts !== null && typeof counts === 'object') {
    const emptyCount = Number(counts.empty) || 0;
    const failedCount = Number(counts.failed) || 0;
    if (emptyCount > 0 || failedCount > 0) {
      lines.push(`巩固记录：empty ${emptyCount} 条（区间无正文，不算失败） / failed ${failedCount} 条`);
    }
  }
  const failures = readCompactionFailures(store, scope);
  if (failures > 0) {
    lines.push(`连续压缩失败：${failures} 次`);
    const lastError = readCompactionLastError(store, scope);
    if (lastError !== null) lines.push(`最近压缩错误：${lastError}`);
  }
  // L120-M1：deep-sleep 自动去重的最近一次结果（govern_last_run meta，JSON）。
  // 没有跑过就不出这一行；解析失败也只跳过本行，不影响 /状态 其它内容。
  const governLine = formatGovernAutoLine(store);
  if (governLine !== null) lines.push(governLine);
  return lines;
}

/**
 * L120-M1：把 `govern_last_run` meta 渲染成一行。
 * @param {object} store
 * @returns {string|null}
 */
function formatGovernAutoLine(store) {
  if (typeof store?.getMeta !== 'function') return null;
  let raw = null;
  try {
    raw = store.getMeta('govern_last_run');
  } catch {
    return null;
  }
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const candidates = Number(parsed.candidates) || 0;
  const superseded = Number(parsed.superseded) || 0;
  const judgedSame = Number(parsed.judgedSame) || 0;
  const skipped = typeof parsed.skipped === 'string' && parsed.skipped !== '' ? parsed.skipped : null;
  const threshold = Number(parsed.threshold);
  const tail = skipped === null
    ? `判 same/update ${judgedSame} 条，已 supersede ${superseded} 条`
    : `跳过（${skipped}）`;
  return `自动去重（上次 deep-sleep）：候选 ${candidates} 对 · ${tail}`
    + (Number.isFinite(threshold) ? ` · 门槛 ${threshold}` : '');
}

/** @param {object} row @param {object|null} detail @param {string} timeZone @param {string} label */
function describeFailure(row, detail, timeZone, label) {
  const message = truncateText(detail?.message ?? detail?.last_error ?? '', 100);
  const at = formatDateTime(row?.at, timeZone);
  return `${label}${message === '' ? '' : `：${message}`}（${at}）`;
}

/** @param {object} row @param {object|null} detail @param {string} timeZone */
function describeRetry(row, detail, timeZone) {
  const attempt = Number(detail?.attempts);
  const prefix = Number.isFinite(attempt) && attempt > 0 ? `第 ${attempt} 次重试` : '重试';
  const next = Number(detail?.nextRetryAt);
  const when = Number.isFinite(next) && next > 0
    ? formatDateTime(toMillis(next) / 1000, timeZone)
    : formatDateTime(row?.at, timeZone);
  return `${prefix} → ${when}`;
}

/** @param {unknown} value */
function parseDetailJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {unknown} value @param {number} max */
function truncateText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/**
 * 本轮 token / 每日配额 / RSS 快照（L6、M4）：metrics 缺失时显示 0，绝不 throw。
 * RSS 的 MB 优先用接线层传入的 state.rss（metrics 的 rssMB 是进程实时读数，
 * 与可注入的 rssReader 不是同一口径）。
 * L5（v0.7.21）：正常分支的「本轮」数字是启发式估算（真实 usage 基线 + 启发式
 * delta 的混合值），标注「（估算）」；压缩底/最近压后底是实测样本，不标注。
 * 无 metrics 或 snapshot 抛错的兜底仍显示 `tokens 本轮 0`（不是估算，格式不变）。
 * @param {object} [metrics]
 * @param {object} [budget]
 * @returns {string}
 */
function formatTokenSnapshot(metrics, budget) {
  const vectorText = formatVectorText(budget);
  if (!metrics || typeof metrics.snapshot !== 'function') return ` / tokens 本轮 0${vectorText}`;
  try {
    const snapshot = metrics.snapshot();
    const tokensIn = Number(snapshot.tokensIn) || 0;
    const tokensOut = Number(snapshot.tokensOut) || 0;
    const overBudget = Number(snapshot.overBudget) || 0;
    const daily = Number(budget?.dailyTokens ?? snapshot.dailyTokens) || 0;
    const tripped = budget?.tripped === true || Number(snapshot.budgetTripped) >= 1;
    const rssCode = Number(budget?.rssLevelCode ?? snapshot.rssLevel) || 0;
    const rssName = RSS_LEVEL_NAMES[rssCode] ?? 'ok';
    const rssMB = Number(budget?.rssMB ?? snapshot.rssMB) || 0;
    const slotText = formatThreadSlotText(snapshot);
    return ` / tokens 本轮（估算） 入 ${tokensIn} 出 ${tokensOut}（超预算 ${overBudget} 次）`
      + `｜今日 ${daily}/${Number(budget?.dailyLimit) || DAILY_TOKEN_LIMIT}${tripped ? '（已熔断）' : ''}`
      + `｜RSS ${rssName} ${rssMB}MB`
      + slotText
      + vectorText;
  } catch {
    return ` / tokens 本轮 0${vectorText}`;
  }
}

/**
 * 线程执行槽的可观测片段（云端-C11-L2）：兜底释放与超时强制释放的次数。
 * 两项都为 0 时整段省略，避免占用 /状态 的行宽。
 * @param {Record<string, number>} [snapshot]
 * @returns {string}
 */
function formatThreadSlotText(snapshot) {
  const fallback = Number(snapshot?.threadSlotFallback) || 0;
  const timeout = Number(snapshot?.threadSlotTimeout) || 0;
  if (fallback === 0 && timeout === 0) return '';
  return `｜线程槽 兜底 ${fallback}·超时 ${timeout}`;
}

/**
 * 向量召回状态片段（P2-b / W4）：关闭时只显示「关」，开启时显示 dim、embedder
 * 与本进程已回填条数、最近命中；E2-M1 追加回填超时/推理占用计数。
 * 旧 budget 形状（无 embedder）保持原格式。
 * @param {object} [budget]
 * @returns {string}
 */
function formatVectorText(budget) {
  const vector = budget?.vector;
  if (vector === undefined || vector === null || vector.enabled !== true) return '｜向量：关';
  const dim = Number(vector.dim) || 0;
  const lastHits = Number(vector.lastHits) || 0;
  if (typeof vector.embedder !== 'string' || vector.embedder === '') {
    return `｜向量：开·dim ${dim}·最近命中 ${lastHits}`;
  }
  const timeouts = Number(vector.backfillTimeouts) || 0;
  const busy = Number(vector.embedBusy) || 0;
  return `｜向量：开·dim ${dim}·${vector.embedder}·已回填 ${Number(vector.backfilled) || 0}·最近命中 ${lastHits}`
    + `·回填超时 ${timeouts}·占用 ${busy}`;
}

/**
 * L2（v0.7.18）：`/状态` 的「最近 job：」只看正常巩固/深睡行；回填批
 * （kind='forget_flush' + trigger='backfill'）不占展示面——回填进度只在
 * `formatBackfillLine` 里显示。`consolidations.trigger` 是 `TEXT NOT NULL`
 * （src/memory/store.js:368），故无需 NULL 守卫。
 *
 * @param {object} store @param {string} scope
 */
function latestConsolidation(store, scope) {
  if (!hasDb(store)) return null;
  return store.db
    .prepare(
      `SELECT * FROM consolidations
        WHERE scope = ? AND trigger <> 'backfill'
        ORDER BY started_at DESC, id DESC LIMIT 1`,
    )
    .get(scope) ?? null;
}

// ------------------------------------------------------------- helpers

/** @param {object} store */
function hasDb(store) {
  return store?.db !== null && typeof store?.db?.prepare === 'function';
}

/** @param {number|string|Date} value */
function toMillis(value) {
  if (value instanceof Date) return value.getTime();
  const n = Number(value);
  // 非法时间戳不读全局时钟：交给调用方注入的 now 语义保持一致，记为 0。
  if (!Number.isFinite(n)) return 0;
  return n < 1e11 ? n * 1000 : n;
}

/**
 * A2（v0.4.13）：额度闸门行。
 *
 * 紧张时只报「暂停到几点」（后台任务能等，用户不需要看各窗口细节）；充裕时直接
 * 用接线层算好的文案（含各窗口余量与比例）。没传 quota（source=none）时不输出。
 *
 * @param {{paused?: unknown, pausedUntil?: unknown, line?: unknown}} [quota]
 * @param {string} timeZone
 * @returns {string|null}
 */
function formatQuotaStatusLine(quota, timeZone) {
  if (quota === null || quota === undefined || typeof quota !== 'object') return null;
  if (quota.paused === true) {
    const until = formatClock(quota.pausedUntil, timeZone);
    return until === null ? '额度紧张，后台暂停中' : `额度紧张，后台暂停至 ${until}`;
  }
  return typeof quota.line === 'string' && quota.line.trim() !== '' ? quota.line.trim() : null;
}

/** @param {number|null|undefined} sec @param {string} timeZone @returns {string|null} */
function formatClock(sec, timeZone) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return null;
  const parts = zonedParts(n * 1000, timeZone);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

/** @param {number|null|undefined} sec @param {string} timeZone */
function formatDate(sec, timeZone) {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return '—';
  return zonedDayKey(Number(sec) * 1000, timeZone);
}

/** @param {number|null|undefined} sec @param {string} timeZone */
function formatDateTime(sec, timeZone) {
  if (!Number.isFinite(Number(sec)) || Number(sec) <= 0) return '—';
  const ms = Number(sec) * 1000;
  const parts = zonedParts(ms, timeZone);
  const hh = String(parts.hour).padStart(2, '0');
  const mm = String(parts.minute).padStart(2, '0');
  return `${zonedDayKey(ms, timeZone)} ${hh}:${mm}`;
}
