/**
 * 插件入口：装配人格段、记忆管线、命令、工具与调度器。
 *
 * 设计约束（t12 / t23 / 07 §4）：
 * - 只做接线，不实现业务逻辑；所有能力来自已完成的模块与平台适配层；
 * - 不直接 import 任何 @deepseek-ai/* 包，平台调用统一经 createAdapter(ctx)；
 * - 宿主缺少某项服务时安静跳过（日志用 debug），不让插件装载失败；
 * - 配置非法时 fail-fast，抛 ConfigError 且不产生任何注册；
 * - 同一 ctx 二次 apply 是幂等的：返回同一个 { dispose } 句柄，不重复注册；
 * - dispose 关闭 Store、清掉 interval 与所有注册。
 *
 * 主链路（t23 H1）：
 *   每轮 agent/pre-step
 *     → 记录 token 度量（tokenMeter.measure）与转录快照
 *     → turn 头：planConsolidation 判定（hard > idle > threshold）
 *     → consolidate 先写库（成功才登记 pending_compact）
 *     → 同一 turn 头（若有上轮 pending）compactRegion(区间终点 ≤ 水位) → 成功后
 *       publishBoard('compact')
 *     → 召回经 assemble 预算裁切，同一 turn 只注入一次
 *   deep-sleep 03:00 不再空转：遗忘降级 + 状态板重渲染（staged）+ 审计。
 */
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { isQuietAt, normalizeConfig } from './config.js';
import { REMINDER_MAX_DELIVERY_ATTEMPTS, Store, reminderDueAt } from './memory/store.js';
import { hasToolActivity, looksTechnicalText, retrieve } from './memory/retrieve.js';
import { nextSeriesFire } from './scheduler/series.js';
import { createEmbedder } from './memory/embedders/index.js';
import { assemble } from './memory/assemble.js';
import {
  CONFIRM_ALPHA,
  DEFAULT_ALPHA,
  USE_OVERLAP_THRESHOLD,
  applyReinforcement,
  isConfirmation,
  overlapRatio,
} from './memory/reinforce.js';
import {
  buildConsolidationPrompt, consolidate, hasConsolidatableText, planConsolidation,
} from './memory/consolidate.js';
import {
  applyAutoDedupe,
  buildAutoDedupePrompt,
  parseAutoDedupeVerdicts,
  planAutoDedupe,
} from './memory/govern-auto.js';
import { buildWeeklyMemoryReport } from './memory/weekly-report.js';
// W-2/W-4（v0.7.7 阶段 6）：后台长任务的监视、重启恢复与唤醒文案。
import { BG_JOB_STATES, buildCancelMessage, cancelBgJob, monitorBgJobs } from './task/bg-jobs.js';
import { backoffAfter429 } from './runtime/quota.js';
import { deferBackground, isQuotaError, readQuotaFile } from './runtime/quota-gate.js';
import {
  episodeSourceInSurface,
  isSameContextSample,
  resolveObservedAt,
} from './memory/reneed.js';
import {
  appendEventWithAction,
  apply as applyGovernance,
  CREDENTIAL_HINT,
  exportMirror,
  isSensitiveText,
  scan as scanGovernance,
} from './memory/govern.js';
import { exportAll } from './memory/export.js';
import { publishBoard, renderBoard, stageBoard } from './memory/state-board.js';
import { boardSection, buildSections, buildSectionsWithDiagnostics } from './persona/sections.js';
import { CARD_STATUS, DEFAULT_CARD, loadPersonaCard, personaProactiveConflicts, renderTemplate } from './persona/card.js';
import {
  createAssemblyRecord,
  recordEmotionText,
  recordSections,
  recordShadow,
} from './persona/assembly-record.js';
import { createAssembleHandler } from './persona/shadow.js';
import {
  EMOTION_PROMPT_PREFIX,
  EMOTION_SOURCE_KIND,
  applyClassifiedEvent,
  runEmotionTurn,
} from './persona/emotion-wiring.js';
import { EXPIRED_SOURCE_KIND, injectExpiredNotices } from './reminder/expired-notice.js';
import {
  APPRAISAL_ERRORS,
  AppraisalError,
  buildAppraisalMessages,
  createAppraisalQueue,
  createAppraisalStats,
} from './persona/emotion-appraise.js';
import { classify as classifyEmotion } from './persona/emotion-classify.js';
import {
  buildChatPrompt,
  chatEligibility,
  normalizeChatText,
  renderBannedPhrases,
} from './persona/chat.js';
import {
  COMMITMENT_FOLLOWUP_REASON,
  commitmentAuditDetail,
  commitmentOverdueDays,
  followUpText,
  scanCommitmentFollowups,
} from './scheduler/commitments.js';
import { bgSelfCheck, resolveSystemdMode } from './task/bg-launcher.js';
import { createAdapter, deliverySignal } from './platform/adapter.js';
import { MAIN_SCOPE, MAIN_BINDING_LATEST, MAIN_SESSION_META_KEY, classifySession, threadScope } from './session/identity.js';
import {
  BUDGET_REASONS,
  DAILY_TOKEN_LIMIT,
  checkMemory,
  createBudgetState,
  dailyLimitFromConfig,
  levelAtLeast,
  overDailyBudget,
  recordTurnUsage,
  rssLimitsFromConfig,
} from './runtime/budget.js';
import { dayKeyOf, summarizeUsage, usageRow } from './runtime/token-ledger.js';
import {
  MAX_CONSOLIDATION_RETRIES,
  errorMessage,
  isCredentialError,
  retryDelayMs,
} from './runtime/retry.js';
import {
  COMMAND_HINT_SOURCE_KIND,
  commandHintMessage,
  formatBackfillPreview,
  formatStopTaskReply,
  handleCommand,
} from './runtime/commands.js';
import { elapsedMs, nowMs, recordTimingSample } from './runtime/timing.js';
import { createMetrics } from './runtime/metrics.js';
import { createProactive } from './runtime/proactive.js';
import { JOB_IDS, createScheduler } from './runtime/scheduler.js';
import { createTools } from './runtime/tools.js';
// SA-B1/D6（v0.7.7 阶段 4）：task_run 执行槽上限由 config.subagent.concurrency 驱动。
import { abortActiveTasks, configureTaskConcurrency, listActiveTasks, stopActiveTask } from './task/run.js';
import { resolveStopTarget } from './task/stop-target.js';
import {
  clearCompactionAttempts,
  clearCompactionFailures,
  MAX_COMPACTION_RETRIES,
  readCompactionAttempts,
  recordCompactionAttempt,
  recordCompactionFailure,
} from './state/compaction-failures.js';
import {
  createPendingCompacts,
  clearPersistedPendingCompact,
  peekPendingCompact,
  persistPendingCompact,
  recoverPendingCompacts,
  setPendingCompact,
  takePendingCompact,
} from './state/pending-compact.js';
import {
  alignRegionToToolPairing,
  createSurfaceIndex,
  firstReplaceableIndex,
  isInjectedRecord,
  pairingCutsOf,
  planRegion,
  surfaceSeqs,
  watermarkAfterCompact,
} from './session/surface.js';
import {
  BACKFILL_META_PREFIX,
  estimateBackfill,
  planBackfillChunks,
  readBackfillState,
} from './session/backfill.js';
import * as threadRegistry from './thread/registry.js';
import { zonedDayKey, zonedParts } from './time.js';

export const name = 'dsh-companion';

/**
 * cordis inject 声明（C-H1）。
 *
 * 只列目标宿主真实存在、且插件缺了就跑不起来的 service；名单以
 * `scripts/probe/probe-plugin.js` 产出的 `.data/probe.json`
 * `capabilities.services.*.present` 为准（2026-11-03 探针：四项均为 true）。
 *
 * - `ctx.interval` 是 timer 混入的访问器，内部读 `timer` service，所以声明
 *   `timer` 而不是 `interval`；`ctx.on` 来自 Context 自带的 events，不需要声明。
 * - cordis 4 没有 optional inject：一旦声明，宿主缺该 service 时整个 entry 会停在
 *   待激活状态、插件永远不 apply。因此其余能力（compaction / sessionController /
 *   workspaceRegistry / tokenMeter / sessionQuery / agents / llm / logger …）全部
 *   走 `ctx.get(name)` 探测 + adapter 的 unavailable 降级，不写进 inject。
 *
 * 历史：v0.4.2 之前没有本声明，真实宿主上 apply 的第一个属性读
 * （`ctx.rssReader`）就抛 `cannot get property "rssReader" without inject`，
 * 插件从未激活；测试用普通对象 mock，属性读不抛，所以 667 个用例没覆盖到。
 */
export const inject = ['systemPrompt', 'timer', 'commands', 'tools'];

/** 默认/主会话作用域。 */
const SCOPE = MAIN_SCOPE;

/**
 * v0.7.21 L5（可选）：/状态「插件：」行的版本号。
 *
 * 真源是包元数据 `package.json`，不在源码里硬编码（bump 只改 package.json
 * 一处即可）。读取或解析失败（打包裁剪、权限、JSON 损坏）时返回 null，
 * 命令层据此整行省略，绝不让 /状态 因版本读不到而失败。
 * @returns {string|null}
 */
function readPluginVersion() {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = JSON.parse(raw)?.version;
    return typeof version === 'string' && version.trim() !== '' ? version.trim() : null;
  } catch {
    return null;
  }
}

/** 召回预算（R-SES-07：注入 ≤2050 tokens；总量由 config.workingMemoryTokens 控制）。 */
const RECALL_BUDGET_TOKENS = 2050;

/** M2（v0.7.22）：短查询注入上限（按码点计；含 `[相关记忆]` 包装与行前缀）。 */
const SHORT_RECALL_QUERY_CHARS = 20;
const SHORT_RECALL_MAX_ITEMS = 5;
const SHORT_RECALL_MAX_CHARS = 1500;
/** M2：单次召回查询最多取 200 个 UTF-16 码元（沿用既有口径）。 */
const RECALL_QUERY_MAX_CHARS = 200;

/**
 * v0.7.7 阶段 5（T120-M2）：线程会话召回 main 事实时放行的 kind 白名单。
 *
 * 口径 = 计划原文「线程召回本线程 + main 的身份偏好」：用户怎么被称呼、
 * 喜欢什么，跨线程要可见；main 的 project / knowledge 属于别的战线，
 * 不往线程里灌（线程自己要用的工程事实一律落在本线程 scope）。
 */
const RECALL_MAIN_THREAD_FACT_KINDS = Object.freeze(['identity', 'preference']);

/**
 * v0.7.19（T2）：主会话召回线程事实时放行的 `source_kind` 白名单。
 *
 * 口径 = 「用户亲口的事实全线程可见，线程学到的留在线程」：用户在任意会话里
 * 亲口写下的事实（`memory_write` → `source_kind='user_explicit'`）主会话可见；
 * 线程自己巩固/推断出来的事实（`consolidated` / `inferred` / `turn` / `task`）
 * 留在本线程，不往主会话灌。线程会话永不设此限制（线程要读自己 scope 的全部事实）。
 */
const RECALL_THREAD_FACT_SOURCE_KINDS = Object.freeze(['user_explicit']);

/**
 * 召回注入消息的 `source.kind`（v0.4.4 / V3-H1）。
 *
 * 平台把 `decision.messages` 的每一项都当**完整消息**处理：
 * `dsh-agent-loop/lib/index.js:1067` 逐条读 `message.source.kind`，
 * 非 `runtime-context` 的消息直接 `session.append('user/message', message)`，
 * 而 `dsh-session/lib/index.js:1186-1219` 要求消息带非空 `id`、`role`、
 * `source`（对象 + 非空字符串 kind）与数组 `content`。所以召回注入必须是
 * 完整平台消息，不能是裸内容块（裸块会崩在 `reading 'kind'`）。
 *
 * 该 kind 同时是本插件识别「这条 user/message 是召回注入、不是用户发言」
 * 的标记：转录快照与巩固选区文本据此排除注入块。
 */
const RECALL_SOURCE_KIND = 'companion-recall';

/**
 * 宿主运行时上下文快照的 source.kind（`RuntimeContextProjection` 生成）。
 * 它也是 user/message，但不是用户发言：转录与 lastUserText 必须排除。
 */
const RUNTIME_CONTEXT_SOURCE_KIND = 'runtime-context';

/**
 * V7-H1：线程/任务类工具。
 *
 * 能力只能在**调用时**判断：sessionController 由宿主在 apply 之后才挂载
 * （adapter.capabilities 是 getter），apply 时读到 false 只代表「还没挂上」。
 * 若据此少注册工具，真宿主上这组工具就永远不会注册；因此一律注册，执行时
 * 再按 `capabilities.threadTools` 决定返回 capability_missing 还是真正执行。
 */
const THREAD_TOOL_NAMES = new Set(['thread_list', 'thread_run', 'task_run']);

/**
 * V7-H1：线程能力缺失时的稳定错误对象。每次新建，避免调用方改写共享常量。
 * @returns {{ok: false, reason: string, message: string}}
 */
function threadCapabilityMissing() {
  return {
    ok: false,
    reason: 'capability_missing',
    message: '宿主未提供 sessionController，线程工具暂不可用',
  };
}

/**
 * V3-L3：中文命令提示注入正文的固定前缀。
 * surface 记录只有 `{role, text, tokens}`（没有 source），排除巩固窗口时按
 * 这个前缀兜底识别；文案与 runtime/commands.js 的 commandHintMessage 一致。
 */
const COMMAND_HINT_TEXT_PREFIX = '宿主只注册 ASCII 命令名';

/**
 * V7-M3：凭据提示注入消息的 source.kind 与正文前缀。
 *
 * 用户消息命中凭据类内容（密码/key/token/验证码…）时，pre-step 注入一句给模型
 * 的指令：不要复述具体值、不要调用记忆工具保存，并在回复里带上固定提示。
 * 提示本身也带 source.kind，转录/巩固/主会话绑定都按 kind 或前缀排除。
 */
const PRIVACY_HINT_SOURCE_KIND = 'companion-privacy-hint';
const PRIVACY_HINT_TEXT_PREFIX = '用户消息里含凭据类信息';

// SA-H1（v0.7.7）：宿主子代理消息的 source.kind —— 见 dsh-subagent 的
// continuation-messages.ts:14-20（agent-message）与 :29-39（subagent-settled）。
// 安装路径：D:\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-subagent\src\continuation-messages.ts
// 这两类是「另一个 agent 说的话」与「运行时对子代理的结案通知」，既不是用户发言，
// 也不属于插件注入，所以不进 surface.js 的 INJECTED_SOURCE_KINDS。
const AGENT_MESSAGE_SOURCE_KIND = 'agent-message';
const SUBAGENT_SETTLED_SOURCE_KIND = 'subagent-settled';

/** 召回块文本标记（assemble 渲染）；surface 记录只有 role/text，没有 source。 */
const RECALL_MARKER = '[相关记忆]';

/**
 * V4-L2：召回块结束标记。注入块会随会话保留到下一次压缩，平台摘要若原样
 * 复述召回内容，单看开头标记无法确定剔除边界；成对标记让巩固前能整段剔除。
 */
const RECALL_END_MARKER = '[/相关记忆]';

/**
 * C5-H1a：本插件主动投递消息的 requestId 前缀。
 *
 * 宿主会把 `sessionController.prompt` 的消息记成 `source.kind='user'`、
 * `source.rpcId=request.requestId`。插件自己发出的提醒/主动消息因此必须能被
 * 认出来，否则会被当成用户发言参与巩固、主会话重绑与召回查询。
 */
const COMPANION_RPC_PREFIX = 'companion-';

/** C5-H1a：提醒正文前缀（surface 记录没有 source，按正文兜底识别）。 */
const REMINDER_TEXT_PREFIX = '[提醒] ';

/**
 * SA-B3（v0.7.7 阶段 4）：子代理回执的正文前缀与 source.kind。
 *
 * v0.7.15（P1）起回执**只交主会话**：dsh-im 直发已停用，回执以 source
 * {kind:'companion-task-receipt', form:'notice'} 的 notice 消息进主会话，由主会话
 * 模型决定是否告诉用户。`TASK_RECEIPT_SOURCE_KIND` 仍被三处排除集用来认「这
 * 不是用户发言」（hasRealUserInput / isInjectedMessage / lastUserText）：
 *   - 会话 notice 用同一 kind + form='notice'；
 *   - v0.7.7—v0.7.12 落库/进 surface 的旧回执仍是 `source.kind='user'`，
 *     只能靠正文前缀兜底识别。两条冗余口径都保留，不要删。
 */
const REMINDER_TASK_PREFIX = '[任务] ';
const TASK_RECEIPT_SOURCE_KIND = 'companion-task-receipt';

/** R22-H1：回执 notice 的 source.form 值（与用户发言区分）。 */
const RECEIPT_NOTICE_FORM = 'notice';
/** R22-H1：notice 摘要上限（宿主 summary 只用于提示）。 */
const RECEIPT_NOTICE_SUMMARY_MAX = 60;

/**
 * A7（U13-H1）：IM 插件的来源/引用信封。
 *
 * dsh-im 把信封作为独立 user 消息注入（source = {kind:'plugin:dsh-im', form:'notice'}），
 * 并且来源信封排在正文之后。任何「用户正文」都不得把信封当成发言，否则召回查询、
 * 情绪判定、交互日会拿到一串字段名。这里同时保留正文前缀兜底，供 source 丢失的
 * 回放/旧宿主使用。
 */
const PLUGIN_NOTICE_SOURCE_PREFIX = 'plugin:';
const PLUGIN_NOTICE_TEXT_PREFIX = '<dsh_im_';
/** V71-H1：开头的信封标签，如 `<dsh_im_source>`。 */
const IM_ENVELOPE_TAG_PATTERN = /^<([A-Za-z0-9_.-]*)>/u;

/** C5-H1a：投递失败事件 kind（memory_events.detail_json.kind）。 */
const DELIVERY_ERROR_KIND = 'delivery_error';

/** 转录快照：只保留最近 N 条 / N 字符，供巩固模型使用。 */
const TRANSCRIPT_MAX_MESSAGES = 40;
const TRANSCRIPT_MAX_CHARS = 6000;

/** H1（v0.7.22）：连续 unbalanced-boundary 达到该次数后强制全量重建配平索引。 */
const UNBALANCED_BOUNDARY_REBUILD_THRESHOLD = 3;

/** 备份保留份数（t23 L2：按日期滚动）。 */
const BACKUP_KEEP = 7;

const DAY_MS = 86_400_000;

/** P1-b：闲聊状态持久化键（schema_meta，JSON/字符串都能存活重启）。 */
const CHAT_META = Object.freeze({
  enabled: 'p1b.chat.enabled',
  lastAt: 'p1b.chat.last_at',
  sent: 'p1b.chat.sent',
  lastTryDay: 'p1b.chat.last_try_day',
  interactionDay: 'p1b.interaction.day',
});

/** P1-b：单次提醒 job 最多跟进多少条承诺，避免一次刷屏。 */
const COMMITMENT_MAX_FOLLOWUPS = 20;

/** P1-b：闲聊历史保留 7 天（与每周上限同窗口）。 */
const CHAT_HISTORY_SECONDS = 7 * 86_400;

/**
 * 平台命令名必须是小写 ASCII（`/^[a-z][a-z0-9_-]*$/`），
 * 因此中文 `/记忆` 只能通过 ASCII 命令 + 前缀映射落到 handleCommand。
 */
const COMMAND_ALIASES = Object.freeze([
  Object.freeze({
    name: 'memory',
    definitionId: 'dsh-companion/command-memory',
    description: '查看或管理长期记忆（对应 /记忆；子命令 列表|改|治理|导出|周报|回填|诊断 配平）',
    prefix: '/记忆',
    // M1（v0.7.18）：声明 input 让 Web UI 在 `/memory` 之后接受子命令参数（宿主契约：
    // D:\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-commands\src\index.ts:68-69
    // 的 `readonly input?: CommandInputDescriptor`，校验/规范化见 :192-214；
    // D:\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-ui-commands\src\client\service.ts:270/:299
    // 只在 desc.input 存在时认领带参输入）。不声明则 `/记忆 列表 关键词` 在 UI 里不可达。
    input: Object.freeze({ hint: '子命令' }),
  }),
  Object.freeze({
    name: 'cost',
    definitionId: 'dsh-companion/command-cost',
    description: '查看今日/本月 token 成本与每日 3M 熔断状态（对应 /成本）',
    prefix: '/成本',
  }),
  Object.freeze({
    name: 'threads',
    definitionId: 'dsh-companion/command-threads',
    description: '列出线程目录（对应 /线程）',
    prefix: '/线程',
  }),
  Object.freeze({
    name: 'status',
    definitionId: 'dsh-companion/command-status',
    description: '查看记忆库与调度状态（对应 /状态）',
    prefix: '/状态',
  }),
  Object.freeze({
    name: 'stop-task',
    definitionId: 'dsh-companion/command-stop-task',
    // V710-L1（v0.7.11）：task_run 结果只经回执送达后，用户需要一个「别跑了」的入口。
    description: '查看用法与在跑清单；带 taskId 时中止该任务（/停止任务 [taskId]）',
    prefix: '/停止任务',
    // M2（v0.7.15）：宿主 UI 只在命令声明 input 时才透传参数（本机 asar：
    // D:\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-commands\src\index.ts:68-69
    // 的 `readonly input?: CommandInputDescriptor`；校验/规范化见 :192-214，
    // 形状为 `{ hint: string, attachments?: boolean }`）。不声明则 /停止任务 <id>
    // 在 UI 里永远拿不到 taskId。
    input: Object.freeze({ hint: 'taskId' }),
  }),
  Object.freeze({
    name: 'chat-off',
    definitionId: 'dsh-companion/command-chat-off',
    description: '关闭主动闲聊（对应 /别闲聊）',
    prefix: '/别闲聊',
  }),
  Object.freeze({
    name: 'chat-on',
    definitionId: 'dsh-companion/command-chat-on',
    description: '恢复主动闲聊（对应 /恢复闲聊）',
    prefix: '/恢复闲聊',
  }),
]);

/** 每个 ctx 一份安装记录：二次 apply 短路，dispose 释放。 */
const INSTALLS = new WeakMap();

/**
 * 读一个宿主席位：先看 `apply()` 第三参 hooks（测试/嵌入方显式注入），
 * 再经 `ctx.get(name)` 读宿主 service。
 *
 * 绝不直接读 Context 代理属性：cordis 4 对 inject 未声明的 service 属性读会抛
 * `cannot get property "x" without inject`（C-H1 根因）。`ctx.get()` 是唯一
 * 不抛的属性读法，缺失时返回 undefined。
 *
 * @param {object} ctx 平台上下文
 * @param {Record<string, unknown>} hooks 显式注入的席位
 * @param {string} name 席位名
 * @returns {unknown}
 */
function hostValue(ctx, hooks, name) {
  if (hooks !== null && typeof hooks === 'object'
    && Object.prototype.hasOwnProperty.call(hooks, name)
    && hooks[name] !== undefined) {
    return hooks[name];
  }
  if (typeof ctx?.get !== 'function') return undefined;
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

/**
 * 组装测试席位：now / cwd / rssReader / companion。
 *
 * 宿主（或 hooks）不提供时回落进程能力，保证插件在裸 ctx（单测、headless 探针）
 * 上仍能启动：`Date.now()`、`process.cwd()`、`process.memoryUsage().rss`。
 *
 * @param {object} ctx 平台上下文
 * @param {Record<string, unknown>} hooks
 * @returns {{now: () => number, cwd: () => string, rssReader: () => number, companion: object|null}}
 */
function createSeats(ctx, hooks) {
  const nowSeat = hostValue(ctx, hooks, 'now');
  let now;
  if (typeof nowSeat === 'function') {
    now = () => Number(nowSeat());
  } else if (typeof nowSeat === 'number' && Number.isFinite(nowSeat)) {
    now = () => nowSeat;
  } else {
    now = () => Date.now();
  }

  const workspaceSeat = hostValue(ctx, hooks, 'workspace');
  const cwdSeat = hostValue(ctx, hooks, 'cwd');
  const cwd = () => {
    let value;
    if (typeof cwdSeat === 'function') value = cwdSeat();
    else if (cwdSeat !== undefined) value = cwdSeat;
    else value = workspaceSeat?.cwd;
    return typeof value === 'string' && value !== '' ? value : process.cwd();
  };

  const rssSeat = hostValue(ctx, hooks, 'rssReader');
  const rssReader = typeof rssSeat === 'function'
    ? () => Number(rssSeat())
    : () => process.memoryUsage().rss;

  const companionSeat = hostValue(ctx, hooks, 'companion');
  const companion = companionSeat !== null && typeof companionSeat === 'object'
    ? companionSeat
    : null;

  return { now, cwd, rssReader, companion };
}

/**
 * 插件入口。
 * @param {object} ctx 平台上下文
 * @param {Record<string, unknown>} [rawConfig] 用户原始配置
 * @param {Record<string, unknown>} [hooks] 显式注入的测试席位（now/cwd/rssReader/companion/personaDeps）
 * @returns {{dispose: () => void}|undefined}
 */
export function apply(ctx, rawConfig, hooks = {}) {
  const config = normalizeConfig(rawConfig);
  const host = ctx !== null && typeof ctx === 'object' ? ctx : null;
  host?.logger?.info?.('[dsh-companion] config ok', { warnings: config.warnings });
  if (host === null) return undefined;

  const installed = INSTALLS.get(host);
  if (installed) {
    host.logger?.debug?.('[dsh-companion] already installed on this context; reusing handle');
    return installed.handle;
  }

  const seats = createSeats(host, hooks);
  const platform = createAdapter(host, { now: seats.now, cwd: seats.cwd });
  const store = Store.open(config.dbPath);
  // W4：向量关闭时保持 v0.3.2 的 hash 投影路径；开启时按 embedder 配置 id/dim。
  // local/remote 没有同步向量函数，写入路径先不投影，由 idle-probe 回填。
  const embedder = config.vector.enabled ? createEmbedder(config.vector) : null;
  if (embedder === null || embedder.kind === 'hash') {
    store.setVectorDim(config.vector.dim);
  } else {
    store.configureVectors({ id: embedder.id, dim: embedder.dim || 0, embed: null });
  }
  const metrics = createMetrics({ clock: platform.now });
  const state = createWiringState({ platform, store, config, metrics, embedder, seats });
  // SA-B1/D6（阶段 4）：把配置里的并发上限交给进程级执行槽（空闲时生效；
  // 启动瞬间必然空闲，被忽略只会是重复 apply 的极端情形，下一次 apply 再试）。
  try {
    configureTaskConcurrency(config.subagent?.concurrency ?? 2);
  } catch (error) {
    platform.log('warn', '[dsh-companion] failed to configure task concurrency', {
      concurrency: config.subagent?.concurrency ?? null,
      message: errorMessage(error),
    });
  }
  // D21-H4（v0.7.10）：后台任务启动自检。只有配了 bg.workRoot 才有意义（空 =
  // bg_run 不可用，不猜路径）。失败 → bg_run 直接返回 bg-unavailable，/状态 显示
  // 原因；成功 → /状态 显示 user/system 模式。异步跑，不阻塞 apply。
  // V710-L2（v0.7.11）：配置冲突只让 bg_run 不可用，不再拖垮整个插件。
  if (typeof config.bg?.unavailableReason === 'string' && config.bg.unavailableReason !== '') {
    state.bgSelfCheck = {
      ok: false,
      mode: resolveSystemdMode(),
      reason: config.bg.unavailableReason,
      message: config.bg.unavailableMessage ?? config.bg.unavailableReason,
      missingControllers: [],
    };
  } else if (typeof config.bg?.workRoot === 'string' && config.bg.workRoot.trim() !== '') {
    state.bgSelfCheck = { pending: true };
    void bgSelfCheck({
      memoryMax: config.bg.memoryMax,
      cpuQuota: config.bg.cpuQuota,
    })
      .then((result) => {
        state.bgSelfCheck = result;
        platform.log(result.ok ? 'info' : 'warn', '[dsh-companion] bg systemd self-check', {
          ok: result.ok,
          mode: result.mode,
          reason: result.reason,
          missingControllers: result.missingControllers,
        });
      })
      .catch((error) => {
        state.bgSelfCheck = {
          ok: false,
          mode: 'unknown',
          reason: 'self-check-error',
          message: errorMessage(error),
          missingControllers: [],
        };
      });
  }
  // R22-H1（v0.7.13）：回执出站通道探测。dsh-im 是可选依赖，未安装时插件照常
  // 加载（不能写进顶层 inject：cordis 的 inject 只有必选语义）。
  initReceiptChannel(state, host);
  // v0.4.12：人格卡只在 apply 时加载一次（不做热加载）；失败回落内置卡并 warn。
  applyPersonaCard(state, hooks);
  // V3-H2：先把上次进程崩溃时残留的 delivering 提醒收回 pending，避免永久卡住。
  recoverReminderDeliveries(state);
  if (embedder !== null && embedder.kind === 'remote') {
    // W4：remote 会把原文发到第三方，启动时必须显式告警（隐私例外见 docs/embedding.md）。
    platform.log('warn', '[dsh-companion] vector.embedder=remote enabled; memory text will be sent to a third party', {
      host: embedder.host ?? '',
      timeoutMs: embedder.timeoutMs,
    });
  }
  // E-M1：local 模型异步预热（首次下载/ONNX 初始化），不阻塞首轮 turn；
  // 失败只记日志/指标，召回本轮回退 FTS，idle-probe 按退避重试。
  prewarmEmbedder(state);

  // C5-H2：llm 服务由 dsh-base 晚注册（启动时 undefined，约 30 秒后才可用）。
  // 这里只做一次非阻塞预热，让 /状态 尽早拿到真实 provider/model；能力与路由在
  // 每次使用时仍会重新解析，启动瞬间的否定结果不会被固化。
  void resolveLlmRoute(state).catch((error) => {
    platform.log('debug', '[dsh-companion] llm route prewarm failed', {
      message: errorMessage(error),
    });
  });

  const disposers = [];
  const track = (disposer) => {
    if (typeof disposer === 'function') disposers.push(disposer);
  };

  try {
    // 重启/重载发布时机（四时机之一）。
    const restarted = publishBoard(store, SCOPE, 'restart');
    if (restarted !== null) {
      platform.log('info', '[dsh-companion] state board published on restart', { revision: restarted });
    }
    state.pendingCompact = recoverPendingCompacts(store);
    state.watermarkSeq = initialWatermark(store, SCOPE);
    state.watermarkByScope.set(SCOPE, state.watermarkSeq);
    // H1：surface 索引。优先用 session/event 增量维护；宿主没有该事件时靠
    // readSurface 冷启动回填（每次 O(整段 log)，只在缺失时触发）。
    state.surface = createSurfaceIndex({ platform, tailTokens: state.config.retainTokens });
    // V7-H1 审计：session/event 是 Context 事件 API（ctx.on 存在性），不是
    // 晚挂载的 service；监听器又只能在 apply 阶段注册，故这里保留 apply 时判断
    // （capability 由 ctx.on 是否可调用决定，apply 后不会变）。
    if (platform.capabilities.sessionEvent) {
      track(platform.onSessionEvent((session, event) => {
        state.surface.record(session, event);
      }));
    } else {
      platform.log('debug', '[dsh-companion] session/event unavailable; surface index rebuilds on demand');
    }
    publishOnThreadUnarchive(platform, store);

    registerSections(platform, store, track, state.card, state.assembly);
    // V50-M3：情绪句改走宿主动态 context（order 320，避开宿主已用的 100-210）。
    // 仅在卡上启用情绪时注册；宿主缺 context() 时只 warn 一次并降级为不注入，
    // 默认（情绪关闭）路径完全不注册、不读不写库。
    if (state.card?.emotion?.enabled === true) {
      try {
        track(platform.context({
          name: 'companion-emotion',
          order: 320,
          interpolate: false,
          text: (context) => emotionContextText(state, context),
        }));
      } catch (error) {
        platform.log('warn', '[dsh-companion] emotion context unavailable; emotion line disabled', {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // v0.7.19 T4.2：重活交线程的常驻提示（只改文案，不加拦截逻辑）。
    // order 330 排在 emotion（320）之后，避开宿主已用的 100-210；静态文案也显式
    // 关闭插值——宿主的 interpolate() 遇到未注册的 {{…}} 会整轮抛错。宿主缺
    // context() 能力时直接跳过（不 warn，降级路径与 emotion 的「只 warn 一次」不叠加）。
    if (platform.capabilities.systemPromptContext) {
      try {
        track(platform.context({
          name: 'companion-thread-offload',
          order: 330,
          interpolate: false,
          text: '预计要读大文件、批量跑命令、抓网页或日志的活交 task_run / thread_run，主会话只收结论，不把原始输出贴回主会话。',
        }));
      } catch (error) {
        platform.log('warn', '[dsh-companion] thread offload context unavailable; offload hint disabled', {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // P2（v0.5.0）：遮蔽宿主默认人设。off 时连监听器都不注册，默认路径与旧版
    // 完全一致；失败只 warn，不挡装配。
    state.shadowMode = registerDeploymentShadow(platform, config, track, state.card, state.assembly, store);
    // V7-H1 审计：pre-step 是事件钩子注册（只能在 apply 阶段完成），能力位来自
    // Context 事件 API 而非晚挂载 service，故保留 apply 时判断。
    if (platform.capabilities.preStep) {
      track(platform.onPreStep((payload) => runPreStep(state, payload)));
    }
    // M4：turn 结束时结算本轮 token；没有该事件时由下一次 pre-step 的差值兜底。
    // V7-H1 审计：同上，turnStopping 是事件钩子注册，apply 时决定。
    if (platform.capabilities.turnStopping && typeof platform.onTurnStopping === 'function') {
      track(platform.onTurnStopping((payload) => {
        const usage = measureTokens(state, payload);
        if (usage !== null) recordUsage(state, usage, sessionIdOf(payload));
      }));
    }
    registerCommands(platform, store, config, metrics, track, () => state.currentScope, () => budgetInfo(state), state);
    registerTools(
      platform,
      store,
      config,
      track,
      () => state.currentScope,
      () => toolBudgetGate(state),
      metrics,
      (input) => retrieveVectors(state, input),
      vectorConfig(state),
      // A1（v0.4.13）：worker 会话的 token 估算按 task 来源入账。
      (entry) => recordModelUsage(state, entry),
      // SA-B3（v0.7.7 阶段 4）：task_run 的 ≤300 字回执投回主会话。
      (info) => deliverTaskReceipt(state, info),
      // SA-B1/D3（v0.7.7 阶段 4）：子代理模型（默认空 = 沿用主会话路由）。
      config.subagent?.model ?? '',
      // W-1..W-5（v0.7.7 阶段 6）：后台长任务配置（浅拷贝，`bg.workRoot` 决定工具是否可用）。
      config,
      // A2：唤醒失败时的兜底投递目标。
      () => currentMainSessionId(state),
      // H1（v0.7.15）：bg_run 的可用性闸门闭包。此前 registerTools 内部直接引用
      // 未声明的 state，任何 bg_run 调用都会抛 ReferenceError（v0.7.10 起）。
      () => state.bgSelfCheck,
      // M1（v0.7.17）：memory_write 的 ask 档裁决（与巩固共用同一 LLM 路由；
      // 未接线时 ask 档按 new 保守插入，绝不静默丢写入）。
      (prompt) => judgeFactDuplicates(state, prompt),
    );
    track(startScheduler(state));
  } catch (error) {
    for (const disposer of disposers.splice(0).reverse()) {
      try {
        disposer();
      } catch {
        // 卸载失败不应遮蔽原始装载错误。
      }
    }
    try {
      store.close();
    } catch {
      // Store 可能尚未成功打开。
    }
    throw error;
  }

  let disposed = false;
  const handle = Object.freeze({
    dispose() {
      if (disposed) return;
      disposed = true;
      state.disposed = true;
      for (const disposer of disposers.splice(0).reverse()) {
        try {
          disposer();
        } catch {
          // 单个 disposer 失败不影响其余资源释放。
        }
      }
      try {
        state.scheduler?.stop?.();
      } catch {
        // scheduler 可能尚未启动。
      }
      // v0.6-E2：后台判定可能还在途；apply 回调已加 dispose 守卫，这里再尽力收尾一次，
      // 避免「dispose 后还有 promise 在写库」的假象（不阻塞关闭流程）。
      try {
        const queue = state.appraiserQueue;
        state.appraiserQueue = null;
        if (queue !== null && typeof queue.drain === 'function') {
          Promise.resolve(queue.drain()).catch(() => {});
        }
      } catch {
        // 队列收尾失败不影响资源释放。
      }
      // D21-H2（v0.7.10）：插件卸载时中止仍在跑的 task_run 子代理，否则它们会
      // 一直跑到硬超时（900s）且回执没人接。传 plugin-disposed 只为日志可读。
      try {
        abortActiveTasks('plugin-disposed');
      } catch {
        // 中止失败不影响资源释放。
      }
      try {
        store.close();
      } catch {
        // 已关闭时幂等。
      }
      INSTALLS.delete(host);
      host.logger?.info?.('[dsh-companion] disposed');
    },
  });

  // V3-M1：宿主直接销毁 context（cordis `dispose` 事件）时也回收注册，
  // 不依赖调用方是否记得调用 handle.dispose()。
  platform.onDispose(() => {
    handle.dispose();
  });

  INSTALLS.set(host, { handle, store });
  return handle;
}

/**
 * @param {object} input
 * @returns {object}
 */
function createWiringState({ platform, store, config, metrics, embedder = null, seats }) {
  return {
    platform,
    store,
    config,
    metrics,
    /** v0.4.12：启动时加载一次的人格卡（applyPersonaCard 填充），人格段/跟进/闲聊共用。 */
    card: null,
    /** v0.4.12：人格卡加载来源 {card,status,path,reason}；/状态 展示用。 */
    cardSource: null,
    /** P2（v0.5.0）：实际生效的遮蔽模式；/状态 展示用。注册失败时回落 'off'。 */
    shadowMode: 'off',
    /** V50-L3：最近一次装配的只读记录（仅在内存里，只存字数与短哈希）。 */
    assembly: createAssemblyRecord(),
    /** v0.6-E4：判定器来源占比与延迟统计（24h 滑动窗口，只存元数据）。 */
    appraiserStats: createAppraisalStats(),
    /** v0.6-E2：按 scope 单飞的判定队列（llm 模式首次用到时创建）。 */
    appraiserQueue: null,
    /** W4：当前 embedder（关闭向量时为 null）；local/remote 由注入 loader/fetch 构造。 */
    embedder,
    /** W4：本进程已回填的向量条数（/状态 展示）。 */
    vectorBackfilled: 0,
    /** E-M1：local 预热状态标记（'idle' / 'ready' / 最近一次失败键），用于日志去重。 */
    embedderWarmupState: 'idle',
    scheduler: null,
    proactive: null,
    /**
     * D21-H4（v0.7.10）：后台任务自检结果。null = 未配置 bg.workRoot（不可用）；
     * {pending:true} = 自检进行中；否则为 bgSelfCheck() 的返回（ok/mode/…）。
     */
    bgSelfCheck: null,
    /**
     * P1（v0.7.15）：回执通道状态——只投主会话 notice（不再经 dsh-im 出站）。
     * null = 尚未初始化；初始化后为 {mode, channel, available, imConfigured,
     * botId, targetId, reason, message, lastDelivery}，/状态 与
     * deliverSessionNotice 都读它。
     */
    im: null,
    /** M4：每日 token 累计（按配置时区的日键复位）。 */
    budget: createBudgetState(),
    /** M4：每个会话上次测得的 totalTokens；差值即一轮新增用量。 */
    tokenBaselines: new Map(),
    /** M4：当日是否已到 3M 熔断线。 */
    budgetTripped: false,
    /** M4：最近一次 RSS 检查结果；scheduler 启动前为 ok。 */
    rss: { level: 'ok', code: 0, rssBytes: 0, rssMB: 0, totalmemBytes: 0, checkedAt: null },
    /** M4：测试/宿主可注入内存读数；缺省走 process.memoryUsage()（经 seats 回落）。 */
    rssReader: seats.rssReader,
    /** P1-b：测试/宿主可注入模型钩子；缺省 null（走 adapter 的 llm 能力）。 */
    companion: seats.companion,
    /** 上一轮 turn 标识（platform payload.turn）；按 scope 分开，避免线程共用 turn 号。 */
    lastTurn: null,
    /** H3：每个 scope 的上一轮 turn 标识。 */
    lastTurnByScope: new Map(),
    /** H1：surface seq 索引（session/event 增量 + readSurface 冷启动回填）。 */
    surface: null,
    /** 最近一次 pre-step 的 surface 快照（timer/审计复用）。 */
    surfaceSnapshot: null,
    /** H3：每个 scope 最近一次 surface 快照；deep-sleep 用 main 的。 */
    surfaceSnapshotByScope: new Map(),
    /** N-H1：每个 scope 上一版（外部压缩前）的 surface seq，用于识别替换节点。 */
    prevSurfaceSeqsByScope: new Map(),
    /** H1（v0.7.22）：每个 scope 的配平索引健康度（只读诊断/自愈触发用，不落库）。 */
    surfaceHealthByScope: new Map(),
    /** M2（v0.7.22）：已经作为召回查询使用过的真实 user 消息 id（定时轮不重查旧消息）。 */
    recallQueryMessageIds: new Set(),
    /** 巩固水位：最近一次成功巩固的 surface seq；0 = 尚未巩固任何节点。 */
    watermarkSeq: 0,
    /** H3：每个 scope 各自的水位（切换 main/thread 时恢复）。 */
    watermarkByScope: new Map(),
    /** H3：当前 pre-step 路由到的记忆作用域；null=subagent。 */
    currentScope: SCOPE,
    /** H3：最近一次身份路由结果（诊断用）。 */
    currentSession: null,
    /** V3-M2：最近一次解析出的主会话 id（schema_meta 的缓存，提醒投递用）。 */
    mainSessionId: null,
    /** 已注入召回的 turn 集合（同一 scope 的同一 turn 只注入一次）。 */
    turnSeen: new Set(),
    /** 本轮注入的 fact id（H5：下一轮判断是否被用上）。 */
    lastRecalledIds: [],
    /** H5：注入 fact 所属的 scope；跨 scope 的下一轮不误强化。 */
    lastRecallScope: SCOPE,
    /** 注入时转录里最近一条 assistant 文本 / assistant 条数，用于判断是否出现新回复。 */
    lastRecallAssistant: '',
    assistantCountAtRecall: 0,
    /**
     * v8/S-M1：本批注入样本（id → {at, tier, sameContext}）。v9 起 sameContext
     * 只描述本次注入的对照口径；「用上」时另按用上时刻重算 used_same_context。
     */
    lastRecallSamples: new Map(),
    /**
     * v0.4.2/L-4：本批注入的实际档位（id → clear/ambiguous/miss）。index 档
     * 也记（miss），只供「用上」时写 first_used_tier，不写 recall 样本。
     */
    lastRecallTiers: new Map(),
    /** 最近一段转录（用于巩固模型草稿）；当前激活 scope 的视图。 */
    transcript: [],
    /** H3：每个 scope 各自的转录，切换会话时恢复，避免跨会话串味。 */
    transcriptByScope: new Map(),
    transcriptScope: SCOPE,
    /**
     * V50-M3：每个 scope 最近一次算好的情绪句（`你此刻：…`）。由 systemPrompt.context
     * 在装配时读取，不再造 user 消息；未算过/已关闭时没有值。
     */
    emotionTextByScope: new Map(),
    /**
     * V60-M1：每个 scope 最近一次「模型判定成功」的类型，下一轮 pre-step 借给
     * describe 一次（专属句），用完即清。只存内存，重启不影响状态机。
     */
    lastAppraisalByScope: new Map(),
    lastHumanAt: null,
    tokens: 0,
    overCount: 0,
    /** A6（v0.4.13）：每个 scope 的压缩底（压后实测水位）与 threshold 冷却计数。 */
    compactFloorByScope: new Map(),
    compactFloorWarnByScope: new Map(),
    thresholdTurnsByScope: new Map(),
    /** A2（v0.4.13）：额度快照与暂停截止（Unix 秒）；source='none' 时始终为空。 */
    quota: null,
    quotaCheckedAt: 0,
    quotaPausedUntil: null,
    quotaBackoffAttempt: 0,
    /** N-M1：每个 scope 一个待压缩槽，跨 scope 不再互相覆盖。 */
    pendingCompact: createPendingCompacts(),    // H1-B（v0.7.17）：历史回填的独立 pending（与 pendingCompact 天然不相交）。    pendingBackfillByScope: new Map(),    compactedThisTurn: false,
    /** M3：待执行的巩固任务（pre-step 只登记，不 await）。 */
    pendingConsolidation: null,
    /** M3：同一时刻只跑一个巩固任务。 */
    consolidationInFlight: false,
    /** M3：已把「跑巩固」排进 setImmediate，避免重复排队。 */
    consolidationScheduled: false,
    /** M3：上一轮巩固结果，下一轮 pre-step 开头检查（只用于日志）。 */
    lastConsolidationResult: null,
    /** t17：失败巩固的重试登记（job + attempts + nextAt）。 */
    consolidationRetry: null,
    /**
     * G0-9：最近一次压缩/巩固实际执行的耗时（毫秒，失败样本也记录，只用于
     * 日志与 /状态 展示）；null 表示还没有样本。
     */
    lastCompactMs: null,
    lastConsolidateMs: null,
    /** G0-9：超阈值 warn 去重标记；同类出现一次不超过阈值的样本后重置。 */
    compactSlowWarned: false,
    consolidateSlowWarned: false,
    /**
     * T1（v0.7.19）：宿主 `toolResultPruner` 缺失只 warn 一次（不报错、不阻断压缩）。
     * 服务未安装/未启用时每次压缩都会走到这里，只留一条 warn 免得刷屏。
     */
    prunerMissingWarned: false,
    /**
     * T1（v0.7.19）：启动后首个空闲窗口的存量裁剪是否已跑过。idle-probe 与
     * pre-step 两个入口共用，保证「只跑一次」。
     */
    pruneBootstrapDone: false,
    /**
     * T1（v0.7.19）：idle-probe 的 job 回调没有 agent 句柄，缓存最近一次
     * pre-step 带来的 agent，供首个空闲窗口做存量裁剪。
     */
    lastAgent: null,
    /** P2-b：最近一次召回注入里由向量路命中并实际注入的条数。 */
    lastVectorHits: 0,
    /** dispose 后后台任务不再碰已关闭的 Store。 */
    disposed: false,
    // C5-H2：模型路由每次按需重新解析（否定结果不缓存）；成功路由带版本/时间。
    llmRoute: null,
    llmRouteProbed: false,
    llmRouteRefreshing: false,
    llmRoutePromise: null,
    llmRouteLastAttemptAt: null,
    /** V6-L3：llm 发现失败按原因去重；成功解析出路由后清空。 */
    llmDiscoveryWarnReasons: new Set(),
    lastNoModelFailureAt: null,
    /** C5-M2：同一 skip 原因只 warn 一次；巩固真正继续时清空。 */
    skipWarnReason: null,
    /** C5-M2：同一投递失败原因只 warn 一次；恢复成功后清空。 */
    deliveryWarnReason: null,
    /** P1-b：闲聊模型单独解析/缓存，不复用巩固模型（提示词与输出都不同）。 */
    chatLlm: null,
    chatLlmRoute: null,
    warnedNoChatLlm: false,
  };
}

/**
 * 启动时加载一次人格卡（v0.4.12），结果放进 state.card / state.cardSource。
 *
 * 加载失败绝不阻断 apply：回落到内置卡，写一条 warn（含解析后路径与原因，
 * 不含卡正文）；/状态 会显示「加载失败，已用内置：<原因>」。改卡需重启。
 *
 * @param {object} state
 * @param {Record<string, unknown>} [hooks] 测试席位；`hooks.personaDeps` 可注入
 *   loadPersonaCard 的 env/homedir（生产不传时读 process.env 与 os.homedir()）
 */
function applyPersonaCard(state, hooks = {}) {
  const { platform, config } = state;
  const loaded = loadPersonaCard(config.persona?.cardPath ?? null, hooks.personaDeps ?? {});
  state.card = loaded.card;
  state.cardSource = loaded;

  if (loaded.status === CARD_STATUS.FALLBACK) {
    platform.log('warn', '[dsh-companion] persona card load failed; using built-in card', {
      path: loaded.path,
      reason: loaded.reason,
    });
    // 不 return：兜底用的也是内置卡，proactive 同名字段同样会被配置覆盖，继续比较。
  }

  // 本版 proactive 行为以配置为准（不改行为），两边不一致时只 warn 提醒去重。
  // 内置卡也参与比较：内置 proactive 值等于默认配置，只有用户改了配置才会不一致，
  // 此时正需要提醒「卡里的同名字段被配置覆盖」。
  const conflicts = personaProactiveConflicts(loaded.card, config);
  if (conflicts.length > 0) logProactiveConflicts(platform, config, loaded, conflicts);

  // chatPerDay 在配置里没有对应键，只做一次 debug 说明（不告警）。
  if (loaded.status === CARD_STATUS.FILE && Object.hasOwn(loaded.card.proactive ?? {}, 'chatPerDay')) {
    platform.log('debug', '[dsh-companion] persona card proactive.chatPerDay has no config counterpart; card value kept', {
      path: loaded.path,
      chatPerDay: loaded.card.proactive.chatPerDay,
    });
  }

  // v0.5.0（P1）：段被截断不静默——每条一条 warn，只带段名与码点数，不带正文。
  for (const warning of buildSectionsWithDiagnostics(loaded.card).warnings) {
    platform.log('warn', '[dsh-companion] persona section truncated; text clipped to limit', {
      section: warning.section,
      chars: warning.chars,
      max: warning.max,
    });
  }

  // 导入期诊断（如 CCv2/v3 的 character_book 被忽略、模板占位符被降级）；
  // detail 只放名字/字段名，不含正文。
  for (const warning of loaded.warnings ?? []) {
    platform.log('warn', '[dsh-companion] persona card import warning', {
      code: warning.code,
      path: loaded.path,
      detail: warning.detail,
    });
  }
}

/**
 * proactive 冲突告警（v0.4.12）。
 *
 * 文件卡沿用既有英文事件文案（meta 带解析后路径与字段）；内置卡/兜底卡用中文
 * 说明并带上两边取值——只有用户改过配置才会触发，用于提醒卡里的 proactive
 * 同名字段会被配置覆盖（本版以配置为准，行为不变）。
 *
 * @param {object} platform
 * @param {object} config 归一化后的配置（含 proactiveDailyCap/quietStart/quietEnd）
 * @param {{card: object, status: string, path: string|null}} loaded
 * @param {Array<{cardField: string, configField: string}>} conflicts
 */
function logProactiveConflicts(platform, config, loaded, conflicts) {
  const fields = conflicts.map((item) => `proactive.${item.cardField}≠${item.configField}`);
  if (loaded.status === CARD_STATUS.FILE) {
    platform.log('warn', '[dsh-companion] persona card proactive settings conflict with config; config wins', {
      path: loaded.path,
      fields,
    });
    return;
  }
  const details = conflicts.map((item) => (
    `proactive.${item.cardField}=${String(loaded.card.proactive[item.cardField])}`
    + ` 与配置 ${item.configField}=${String(config[item.configField])} 不一致`
  ));
  platform.log('warn', `[dsh-companion] 人格卡（内置默认）的 ${details.join('；')}，以配置为准`, {
    path: loaded.path,
    fields,
    source: loaded.status,
  });
}

/**
 * /状态 用的人格卡来源快照；state 未加载过卡（旧调用方）时返回 undefined，
 * 命令层据此不输出「人格卡」行，保持旧输出格式不变。
 * @param {object} [state]
 * @returns {{name: string, version: number, status: string, path: string|null, reason: string|null}|undefined}
 */
function personaStatus(state) {
  if (state?.card === null || state?.card === undefined) return undefined;
  if (state.cardSource === null || state.cardSource === undefined) return undefined;
  return {
    name: state.card.name,
    version: state.card.version,
    status: state.cardSource.status,
    path: state.cardSource.path,
    reason: state.cardSource.reason,
  };
}

// ----------------------------------------------------------- 人格段 / 命令

/**
 * 注册人格三段与状态板段。
 * @param {object} platform
 * @param {Store} store
 * @param {(disposer: Function) => void} track
 * @param {Readonly<object>} card 启动时加载一次的人格卡（state.card）
 */
function registerSections(platform, store, track, card, record) {
  // V7-H1 审计：systemPrompt 是声明的 inject，cordis 在 apply 前就绪；段注册
  // 也只能在 apply 阶段完成，故保留 apply 时判断（不存在晚挂载后补注册的路径）。
  if (!platform.capabilities.systemPrompt) return;
  const sections = buildSections(card);
  for (const section of sections) {
    track(platform.section(section));
  }
  track(platform.section({
    name: 'persona:state_board',
    order: 160,
    // V50-M2：状态板正文来自记忆（可能被用户写入含 `{{…}}` 的文本）。宿主的
    // interpolate() 对未注册变量是**整轮抛错**，不是忽略；显式关闭插值，
    // 让状态板永远按字面量进入 system prompt。
    interpolate: false,
    text: () => {
      const published = store.getBoard(SCOPE);
      return published === null || published === undefined ? '' : boardSection(published).text;
    },
  }));
  // V50-L3：只记静态段；状态板是动态段（text 为函数），按设计跳过。
  recordSections(record, sections, typeof platform.now === 'function' ? platform.now() : null);
}

/**
 * P2（v0.5.0）：按配置遮蔽宿主默认人设。
 *
 * 只能走 `system-prompt/assemble` waterfall：宿主 0.4.x 的
 * `deployment:persona-prefix/-suffix` 在全局层注册，同名再注册必抛。
 *
 * @param {object} platform
 * @param {object} config 已归一化的配置
 * @param {(disposer: Function) => void} track
 * @param {Readonly<object>} card 启动时加载一次的人格卡（state.card）
 * @returns {'off'|'rewrite'|'takeover'} 实际生效的模式（注册失败回落 'off'）
 */
function registerDeploymentShadow(platform, config, track, card, record, store = null) {
  const mode = config.persona?.shadowDeployment ?? 'off';
  if (mode === 'off') return 'off';
  if (typeof platform.onAssemble !== 'function') {
    platform.log('warn', '[dsh-companion] system-prompt/assemble unavailable; deployment persona shadow disabled', {
      mode,
    });
    return 'off';
  }
  const source = card ?? DEFAULT_CARD;
  const personaText = renderTemplate(source.chatIdentity || DEFAULT_CARD.chatIdentity, {
    name: source.name || DEFAULT_CARD.name,
    address: source.address || DEFAULT_CARD.address,
  });
  const handler = createAssembleHandler({
    mode,
    personaText,
    // SA-L1：把 store 交给遮蔽判定，线程会话（kind='thread'）因此不遮蔽。
    store,
    warn: (message, meta) => platform.log('warn', message, meta),
    onApplied: (info) => recordShadow(record, { ...info, nowMs: platform.now() }),
  });
  const disposer = platform.onAssemble(handler);
  if (typeof disposer !== 'function') {
    platform.log('warn', '[dsh-companion] system-prompt/assemble registration failed; deployment persona shadow disabled', {
      mode,
    });
    return 'off';
  }
  track(disposer);
  platform.log('info', '[dsh-companion] deployment persona shadow enabled', { mode });
  return mode;
}

/**
 * 第三个状态板发布时机：线程恢复（unarchive）。
 * 工具层只会调用 platform.unarchiveSession，因此在这里包一层，成功后发布。
 * @param {object} platform
 * @param {Store} store
 */
function publishOnThreadUnarchive(platform, store) {
  const original = platform.unarchiveSession;
  if (typeof original !== 'function') return;
  platform.unarchiveSession = async (sessionId, ...rest) => {
    const result = await original(sessionId, ...rest);
    try {
      const thread = store.getThreadBySessionId(sessionId);
      const scope = thread === null || thread === undefined ? SCOPE : threadScope(thread.key);
      publishBoard(store, scope, 'thread-unarchive');
    } catch (error) {
      platform.log('warn', '[dsh-companion] publish on thread unarchive failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return result;
  };
}

/**
 * N4（v0.7.16）：/停止任务 无参清单里的 running bg 任务。
 * @param {object} store
 * @returns {Array<{id: string, label: string|null, kind: string}>}
 */
function listRunningBgEntries(store) {
  try {
    // L1（v0.7.17）：取消中（cancelling）的行也进清单，但打「取消中」标记，
    // 避免用户以为还能再取消一次（再调会得 already-cancelling）。
    return store.listBgJobs({ state: [BG_JOB_STATES.running, BG_JOB_STATES.cancelling], limit: 20 }).map((job) => ({
      id: job.id,
      label: typeof job.label === 'string' && job.label !== '' ? job.label : null,
      kind: 'bg',
      state: job.state,
    }));
  } catch {
    return [];
  }
}

/**
 * N4（v0.7.16）：取消一个 bg 任务。命令 handler 必须同步返回，因此这里
 * fire-and-forget：systemctl stop 成功、状态原子迁到 cancelled 之后，用
 * N3 的主会话回执通道告知（同一个 dedupeKey `task-receipt:<jobId>`）。
 * @param {object} state
 * @param {string} taskId
 * @returns {void}
 */
function requestCancelBgJob(state, taskId) {
  // L1（v0.7.17）：这里只「受理」取消（claim cancelling + TERM + 审计）。
  // 回执由 monitor 的 cancelling 分支在进程真退出后发一次——回执点与状态收敛点合一，
  // 避免窗口 A/B 里的双回执/错回执。命令 handler 必须同步返回，故 fire-and-forget。
  void cancelBgJob({ store: state.store, jobId: taskId, nowMs: state.platform.now() })
    .then((result) => {
      if (result.ok !== true) {
        if (result.reason === 'already-cancelling') {
          state.platform.log('info', '[dsh-companion] bg job already cancelling', { taskId });
          return;
        }
        state.platform.log('warn', '[dsh-companion] bg job cancel failed', {
          taskId,
          reason: result.reason ?? null,
          message: result.message ?? null,
        });
        return;
      }
      state.platform.log('info', '[dsh-companion] bg job cancel requested', { taskId });
    })
    .catch((error) => {
      state.platform.log('warn', '[dsh-companion] bg job cancel crashed', {
        taskId,
        message: errorMessage(error),
      });
    });
}

/**
 * 注册 6 个 ASCII 命令；handler 统一转给 handleCommand 或 P1-b 闲聊开关。
 * @param {object} platform
 * @param {Store} store
 * @param {Readonly<Record<string, unknown>>} config
 * @param {object} metrics
 * @param {(disposer: Function) => void} track
 * @param {() => (string|null)} [currentScope]
 * @param {() => object|undefined} [budgetInfo] 命令展示用的预算/RSS 快照
 * @param {object} [state] 闲聊开关/最近一次需要读写 state.store 的 schema_meta
 */
function registerCommands(platform, store, config, metrics, track, currentScope, budgetInfo, state) {
  // V7-H1 审计：commands 是声明的 inject，apply 前就绪；命令注册只能在 apply
  // 阶段完成，故保留 apply 时判断。命令内部的能力位则在下文按调用时读取。
  if (!platform.capabilities.commands) return;
  for (const alias of COMMAND_ALIASES) {
    track(platform.registerCommand({
      definitionId: alias.definitionId,
      name: alias.name,
      description: alias.description,
      // M2（v0.7.15）：声明了 input 的命令才把用户输入透传给 handler（宿主契约
      // 见 dsh-commands/src/index.ts:68-69 与 :192-214）。
      ...(alias.input === undefined ? {} : { input: alias.input }),
      handler: (invocation) => {
        const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput : '';
        const routedScope = currentScope ? currentScope() : undefined;
        const scope = routedScope === undefined ? SCOPE : routedScope;
        let result;
        try {
          if (alias.name === 'memory') {
            const custom = handleMemoryCommand({
              text: `${alias.prefix} ${rawInput}`,
              store,
              now: platform.now(),
              scope,
              timeZone: config.timezone,
              cwd: typeof platform.cwd === 'function' ? platform.cwd() : undefined,
              backfillPreview: () => buildBackfillPreview(state, store, config, scope),
              surfaceDiagnostics: () => formatSurfacePairingDiagnostic(state, scope, config.timezone),
            });
            if (custom !== null) return { kind: 'success', text: custom };
          }
          if (alias.name === 'stop-task') {
            // V710-L1（v0.7.11）：/停止任务 [taskId]，直接走执行器的取消入口。
            // 不进 handleCommand：MEMORY_COMMANDS 是中文四命令专用门（见 glm 终稿）。
            // N4（v0.7.16）：同一个 id 空间先查 task_run，再查 running 的 bg 任务。
            const parts = rawInput.trim().split(/\s+/u).filter((part) => part !== '');
            const target = parts.length > 0 ? parts[0] : null;
            if (target === null) {
              return {
                kind: 'success',
                text: formatStopTaskReply({ usage: true, active: listActiveTasks().concat(listRunningBgEntries(store)) }),
              };
            }
            // L4（v0.7.17）：解析统一走 resolveStopTarget——task_run → bg 直查（优先）→
            // 已结束 task 的审计 sessionId 反查 bg；唯一才取消，多个只列候选。
            const resolved = resolveStopTarget({ store, target, stopTask: stopActiveTask });
            if (resolved.ok === true && resolved.kind === 'task') {
              return {
                kind: 'success',
                text: formatStopTaskReply({
                  taskId: resolved.taskId,
                  result: { ok: true, cancelled: 1, taskId: resolved.taskId },
                }),
              };
            }
            if (resolved.ok === true && resolved.kind === 'bg') {
              if (resolved.job.state === BG_JOB_STATES.cancelling) {
                return {
                  kind: 'success',
                  text: formatStopTaskReply({
                    taskId: resolved.job.id,
                    kind: 'bg',
                    result: { ok: false, cancelled: 0, taskId: resolved.job.id, reason: 'already-cancelling' },
                  }),
                };
              }
              // 命令 handler 必须同步返回文案：取消要等 systemctl 与进程退出，回执由 monitor 发。
              requestCancelBgJob(state, resolved.job.id);
              return {
                kind: 'success',
                text: formatStopTaskReply({
                  taskId: resolved.job.id,
                  kind: 'bg',
                  result: { ok: true, cancelled: 1, taskId: resolved.job.id },
                }),
              };
            }
            if (resolved.reason === 'ambiguous') {
              return {
                kind: 'success',
                text: formatStopTaskReply({ taskId: resolved.taskId, candidates: resolved.candidates }),
              };
            }
            return {
              kind: 'success',
              text: formatStopTaskReply({
                taskId: resolved.taskId ?? target,
                result: { ok: false, cancelled: 0, taskId: resolved.taskId ?? target, reason: 'not-found' },
              }),
            };
          }
          if (alias.name === 'chat-off' || alias.name === 'chat-on') {
            return {
              kind: 'success',
              text: handleChatCommand({
                state,
                mode: alias.name === 'chat-on' ? 'on' : 'off',
                now: platform.now(),
              }),
            };
          }
          result = handleCommand({
            text: `${alias.prefix}${rawInput}`,
            store,
            now: platform.now(),
            scope,
            metrics,
            timeZone: config.timezone,
            budget: typeof budgetInfo === 'function' ? budgetInfo() : undefined,
    // A1：今日按来源的 token 账本（读库，重启后仍在）。
    tokenUsage: tokenUsageSnapshot(state),
            // D21-H4：后台任务 systemd 模式 / 可用性（命令层只在传入时输出该行）。
            bg: state.bgSelfCheck,
            // R22-H1：回执出站通道（dsh-im）与最近一次投递结果。
            receipt: state.im,
            // v0.7.17 H1-A：回填只读状态（未配置该节时 undefined → 命令层省行）。
            backfill: backfillStatusOf(state, store, config, scope),
            // v0.7.17 M2：FTS 投影自检（只读；全零时命令层省行）。
            fts: typeof store.ftsHealth === 'function' ? store.ftsHealth() : undefined,
            // L5（v0.7.18）：今日查重裁决次数（只读 schema_meta；0 或缺失 → 省行）。
            // 复核增量：传当天 key，跨日陈旧计数直接省行（bump 侧写的本就是当天）。
            dedupe: dedupeJudgeStatusOf(store, scope, zonedDayKey(platform.now(), config.timezone)),
            // T1（v0.7.19）：工具输出裁剪累计（只读 schema_meta；缺失/0 → 省行）。
            prune: pruneStatsOf(store, scope),
            // H1（v0.7.22）：配平索引健康度（只读内存状态；旧调用方不传则省行）。
            surfaceHealth: surfaceHealthView(state, scope),
            // V7-H1：每次命令调用时读能力位，不用 apply 时快照（宿主可能晚挂载）。
            threadsSupported: platform.capabilities.threadTools === true,
            // V3-M2：/状态 展示当前主会话与绑定模式。
            mainSession: {
              id: currentMainSessionId(state),
              binding: mainBindingOf(config),
            },
            // v0.7.21 L5（可选）：插件版本行；读不到包元数据时为 null（整行省略）。
            pluginVersion: readPluginVersion(),
            // V10-H1：/状态 展示线程 preset 来源（配置值或宿主默认）。
            threadAgentPreset: config.thread?.agentPreset ?? null,
            // C5-M1：web-app 默认 compaction-basic disabled:true；能力位 false 时
            // /状态 直接说明原因，并展示待压缩区间数（真开时）。
            compactionSupported: platform.capabilities.compaction,
            pendingCompactions: state.pendingCompact.size,
            // G0-9：/状态 展示最近一次压缩/巩固耗时与「（超阈值）」标注。
            timing: {
              lastCompactMs: state.lastCompactMs,
              lastConsolidateMs: state.lastConsolidateMs,
              compactWarnMs: config.timing?.compactWarnMs,
              consolidateWarnMs: config.timing?.consolidateWarnMs,
            },
            // A6：压缩底与迟滞参数；未压过（无样本）时命令层整行省略。
            // A2：额度闸门状态（source='none' 或未读到快照时命令层整行省略）。
            quota: config.quota?.source === 'file'
              ? {
                source: 'file',
                paused: quotaPaused(state),
                pausedUntil: state.quotaPausedUntil,
                line: state.quota?.line ?? null,
              }
              : null,
            compact: {
              floor: state.compactFloorByScope.get(SCOPE) ?? null,
              target: config.compactAtTokens,
              minIncrementTokens: config.compact?.minIncrementTokens ?? null,
              cooldownTurns: config.compact?.cooldownTurns ?? null,
              over: state.compactFloorWarnByScope.get(SCOPE) ?? null,
            },
            // v0.4.12：/状态 展示人格卡来源（内置默认 / 文件路径 / 加载失败原因）。
            persona: personaStatus(state),
            // P2（v0.5.0）：/状态 展示部署人设的遮蔽状态。
            shadow: { mode: state.shadowMode },
            // P3-c：/状态 展示情绪状态；未启用时命令层只输出「情绪：未启用」。
            emotion: { enabled: state.card?.emotion?.enabled === true },
      // V50-L3：最近一次装配（字数与短哈希，不含正文）。
      assembly: state.assembly,
      // v0.6-E4：判定器模式与近 24h 来源占比/延迟/最近失败；情绪未启用时不输出该行。
      ...(state.card?.emotion?.enabled === true
        ? {
          appraiser: {
            mode: state.card?.emotion?.appraiser === 'llm' ? 'llm' : 'rules',
            stats: state.appraiserStats?.snapshot?.(platform.now()) ?? null,
          },
        }
        : {}),
          });
        } catch (error) {
          return {
            kind: 'error',
            text: `命令失败：${error instanceof Error ? error.message : String(error)}`,
          };
        }
        if (!result.handled) {
          return { kind: 'error', text: `未识别的命令参数；用法：${alias.prefix} [参数]` };
        }
        const metricSnapshot = typeof metrics.snapshot === 'function' ? metrics.snapshot() : {};
        const reanchors = Number(metricSnapshot.watermarkReanchors) || 0;
        // R-M1：外部压缩吞掉未巩固节点时，把丢失量也放进 /状态，便于观测。
        const lostUnconsolidated = Number(metricSnapshot.compactionLostUnconsolidated) || 0;
        const text = alias.name === 'status'
          ? `${withDeliveryFailure(store, result.reply)}\n${formatChatStatus(state, platform.now())}`
            + `\n${formatConsolidationStatus(state, platform.now())}`
            + (reanchors > 0 ? `\n水位重锚：${reanchors} 次` : '')
            + (lostUnconsolidated > 0 ? `\n未巩固被压缩：${lostUnconsolidated} 个节点` : '')
          : result.reply;
        return { kind: 'success', text };
      },
    }));
  }
}

/**
 * 注册 10 个模型工具（9 个来自 createTools + 下方 memory_update）。工具的
 * parameters 已是 JSON Schema，直接按平台裸注册契约补齐 output（宽 schema +
 * 文本 render），不做 defineTool 依赖。线程/任务工具在 execute 里调用时判能力。
 * @param {object} platform
 * @param {Store} store
 * @param {Readonly<Record<string, unknown>>} config
 * @param {(disposer: Function) => void} track
 * @param {() => (string|null)} [currentScope]
 * @param {() => object|undefined} [budgetGate] M4：task_run/thread_run 的预算/内存闸门
 * @param {{inc:Function}} [metrics] 计数器（thread_run 槽位日志/兜底）
 * @param {(input: object) => Promise<object>} [retrieveFn] 带 embedder 的召回入口（缺省用 retrieve）
 * @param {object} [vectorCfg] 召回用的 vector 配置（embedder 不可用时 enabled=false）
 * @param {(entry: object) => void} [recordTokenUsage] worker/subagent 用量的记账入口
 * @param {(info: object) => object} [taskReceipt] SA-B3：回执投递入口
 * @param {string} [subagentModel] SA-B1/D3：子代理模型（空 = 沿用主会话路由）
 */
function registerTools(platform, store, config, track, currentScope, budgetGate, metrics, retrieveFn, vectorCfg, recordTokenUsage, taskReceipt, subagentModel, bgConfig, mainSessionId, bgAvailabilityFn, judgeFn) {
  // V7-H1 审计：tools 是声明的 inject，apply 前就绪；工具注册只能在 apply
  // 阶段完成，故保留 apply 时判断。线程能力见下方 execute 内的调用时判断。
  if (!platform.capabilities.tools) return;
  const tools = createTools({
    store,
    retrieve: typeof retrieveFn === 'function' ? retrieveFn : retrieve,
    registry: threadRegistry,
    platform,
    clock: platform.now,
    cwd: typeof platform.cwd === 'function' ? platform.cwd() : undefined,
    timeZone: config.timezone,
    // V10-H1：线程会话 preset 由配置决定；null 时 thread_run 不传（宿主默认）。
    threadAgentPreset: config.thread?.agentPreset ?? null,
    // A3：worker token 预算（60K 收尾 / 80K 结束）由配置驱动，缺省用 task/limits.js 的常量。
    taskLimits: config.task,
    currentScope,
    budgetGate,
    metrics,
    // A1：task_run 结束后把 worker 用量送回账本。
    recordTokenUsage: typeof recordTokenUsage === 'function' ? recordTokenUsage : undefined,
    // SA-B3（阶段 4）：回执投递入口（缺省 undefined → 不投递，测试可直接跳过）。
    ...(typeof taskReceipt === 'function' ? { taskReceipt } : {}),
    // SA-B1/D3（阶段 4）：子代理模型；空串由 tools 层归一成「不传 agentOptions」。
    ...(typeof subagentModel === 'string' ? { subagentModel } : {}),
    // W-1/W-5（阶段 6）：后台长任务配置与主会话兜底目标。
    ...(bgConfig !== null && typeof bgConfig === 'object' ? { bgConfig } : {}),
    ...(typeof mainSessionId === 'function' ? { mainSessionId } : {}),
    // D21-H4：自检失败时 bg_run 直接返回 {ok:false, reason:'bg-unavailable'}。
    // H1（v0.7.15）：此前这里引用未声明的 state，bg_run 一调就抛
    // ReferenceError；改由调用点传入闭包（见 activate 里的 registerTools 调用）。
    bgAvailability: typeof bgAvailabilityFn === 'function' ? bgAvailabilityFn : undefined,
    // M1（v0.7.17）：memory_write 的 ask 档裁决（与巩固共用同一 LLM 路由；
    // 未接线时该档按 new 保守插入，绝不静默丢写入）。
    judge: typeof judgeFn === 'function' ? judgeFn : undefined,
    dedupe: { dedupeSkip: config.consolidate?.dedupeSkip, dedupeAsk: config.consolidate?.dedupeAsk },
    vector: vectorCfg ?? config.vector,
  });
  for (const tool of tools) {
    track(platform.registerTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: renderToolValue(value) }],
      },
      execute: (args, exec) => {
        // V7-H1：线程/任务工具一律注册，执行时再判能力（宿主可能晚于 apply
        // 挂载 sessionController）；缺失时返回稳定错误对象，不抛未捕获异常。
        if (THREAD_TOOL_NAMES.has(tool.name) && platform.capabilities.threadTools !== true) {
          return threadCapabilityMissing();
        }
        // SA-B1/W-1（阶段 4/6）：宿主以 `execute(args, exec)` 调用，`exec.agent`
        // 是存活父代理（宿主 UNAUTHORIZED 守卫要求精确对象，见
        // dsh-subagent/src/index.ts:275-277）与 bg_run 的唤醒目标来源，必须透传。
        //
        // 契约门禁（v0.7.11 item 七）：第二参是宿主注入的 exec，`exec.signal` 必须
        // 是真 AbortSignal。v0.7.7 阶段 6 曾因包装成 `execute(args)` 丢掉整个 exec
        // （`exec.agent`/`exec.signal` 全程为 undefined），这类回归一律在这里炸出来。
        if (exec !== null && exec !== undefined && typeof exec === 'object'
          && exec.signal !== undefined && !(exec.signal instanceof AbortSignal)) {
          throw new TypeError(`registerTools(${tool.name}): exec.signal must be an AbortSignal`);
        }
        return tool.execute(args ?? {}, exec ?? {});
      },
    }));
  }
  track(platform.registerTool({
    name: 'memory_update',
    description: '修改一条已有长期记忆：旧条标记为 superseded，新内容以新 id 继续生效。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要修改的记忆 id（fact id）' },
        statement: { type: 'string', description: '修改后的完整陈述' },
      },
      required: ['id', 'statement'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderToolValue(value) }],
    },
    execute: (args) => {
      const routedScope = currentScope ? currentScope() : undefined;
      return updateMemoryTool({
        store,
        scope: routedScope === undefined ? SCOPE : routedScope,
        args: args ?? {},
        now: platform.now(),
      });
    },
  }));
}

// -------------------------------------------------------------- 主管线

/**
 * 判断本轮 payload 是否含「真实用户输入」（V3-M2）。
 *
 * latest-user 绑定只认真实输入：runtime-context 注入、召回注入（companion-recall
 * 或 [相关记忆] 前缀）都不算，探针/发布门因此不会抢占 main_session_id。
 *
 * @param {unknown} messages payload.messages
 * @returns {boolean}
 */
function hasRealUserInput(messages) {
  if (!Array.isArray(messages)) return false;
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    if (message.role !== 'user') continue;
    const sourceKind = message.source?.kind;
    if (sourceKind === 'runtime-context' || sourceKind === RECALL_SOURCE_KIND) continue;
    // P3-c：情绪注入也是插件注入，不算用户真实输入。
    if (sourceKind === EMOTION_SOURCE_KIND) continue;
    // V3-L3：中文命令提示也是插件注入，不算用户真实输入（不会抢占主会话绑定）。
    if (sourceKind === COMMAND_HINT_SOURCE_KIND) continue;
    // V7-M3：凭据提示是插件注入，不算用户真实输入。
    if (sourceKind === PRIVACY_HINT_SOURCE_KIND) continue;
    // SA-H1：子代理结案通知与 agent 间 relay 消息由宿主以 user/message 投递，
    // 同样不是用户真实输入（latest-user 重绑因此不会被子代理事件抢占）。
    if (sourceKind === SUBAGENT_SETTLED_SOURCE_KIND || sourceKind === AGENT_MESSAGE_SOURCE_KIND) continue;
    // SA-B3（阶段 4）：子代理回执也是插件投递，不算用户发言。
    if (sourceKind === TASK_RECEIPT_SOURCE_KIND) continue;
    // C5-H1a：插件主动投递（提醒/任务/线程）被宿主记成 user，不重绑主会话。
    if (isCompanionMessage(message)) continue;
    const blocks = Array.isArray(message.content)
      ? message.content
      : (message.type === 'text' ? [message] : []);
    for (const block of blocks) {
      if (block === null || typeof block !== 'object') continue;
      if (block.type !== 'text' || typeof block.text !== 'string') continue;
      const text = block.text.trim();
      if (
        text === ''
        || text.startsWith(RECALL_MARKER)
        || text.startsWith(EMOTION_PROMPT_PREFIX)
      ) continue;
      return true;
    }
  }
  return false;
}

/**
 * 当前主会话 id（M2）：以 schema_meta 的 main_session_id 为准，缺省回退内存值。
 * 提醒投递与 /状态 都用它，避免再出现字面量 'main'。
 * @param {object} state
 * @returns {string|null}
 */
function currentMainSessionId(state) {
  try {
    const persisted = state.store.getMeta(MAIN_SESSION_META_KEY);
    if (typeof persisted === 'string' && persisted !== '') return persisted;
  } catch {
    // meta 读失败时退回内存快照。
  }
  return typeof state.mainSessionId === 'string' && state.mainSessionId !== '' ? state.mainSessionId : null;
}

/** @param {object} config @returns {'latest-user'|'first'} */
function mainBindingOf(config) {
  return config?.session?.mainBinding ?? MAIN_BINDING_LATEST;
}

/**
 * 启动回收：把上次进程崩溃时残留的 delivering 提醒收回 pending（超上限的过期）。
 * 幂等；没有残留时零写入。
 * @param {object} state
 * @returns {{recovered: number, expired: number}}
 */
function recoverReminderDeliveries(state) {
  try {
    const result = state.store.recoverReminderDeliveries(REMINDER_MAX_DELIVERY_ATTEMPTS);
    if (result.recovered > 0 || result.expired > 0) {
      state.platform.log('info', '[dsh-companion] reminder deliveries recovered on startup', result);
    }
    return result;
  } catch (error) {
    state.platform.log('warn', '[dsh-companion] reminder delivery recovery failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return { recovered: 0, expired: 0 };
  }
}

/**
 * H3：把当前 pre-step 的 agent 路由到 main / thread / subagent。
 * 没有 payload.agent 的旧调用按 main 处理，保持既有测试行为。
 * @param {object} state
 * @param {object} payload
 * @returns {{kind:'main'|'thread'|'subagent', scope:string|null, sessionId:string|null}}
 */
function routeSession(state, payload) {
  if (state === null || typeof state !== 'object') {
    return { kind: 'main', scope: SCOPE, sessionId: null, legacy: true };
  }
  if (payload?.agent === null || payload?.agent === undefined) {
    state.currentSession = { kind: 'main', scope: SCOPE, sessionId: null, legacy: true };
    state.currentScope = SCOPE;
    return state.currentSession;
  }
  let identity;
  try {
    identity = classifySession(payload.agent, {
      store: state.store,
      logger: (level, message, meta) => state.platform.log(level, message, meta),
      binding: mainBindingOf(state.config),
      hasUserInput: hasRealUserInput(payload.messages),
    });
  } catch (error) {
    state.platform?.log?.('warn', '[dsh-companion] session routing failed; fallback to main', {
      message: error instanceof Error ? error.message : String(error),
    });
    identity = { kind: 'main', scope: SCOPE, sessionId: null, legacy: true };
  }
  state.currentSession = identity;
  if (typeof identity.mainSessionId === 'string' && identity.mainSessionId !== '') {
    state.mainSessionId = identity.mainSessionId;
  }
  if (identity.kind === 'subagent') {
    state.currentScope = null;
    state.metrics?.inc?.('subagentSkips');
    state.platform?.log?.('debug', '[dsh-companion] subagent session skipped', {
      sessionId: identity.sessionId,
    });
    return identity;
  }
  state.currentScope = identity.scope ?? SCOPE;
  state.platform?.log?.('debug', '[dsh-companion] session routed', {
    kind: identity.kind,
    scope: state.currentScope,
    sessionId: identity.sessionId,
    threadKey: identity.key ?? null,
    mainSessionId: identity.mainSessionId ?? null,
    mainBinding: mainBindingOf(state.config),
    rebound: identity.rebound === true,
  });
  return identity;
}


/** 水位重锚的持久化键前缀：外部压缩后旧 upto_seq 已失效，重启时要能恢复新锚点。 */
const WATERMARK_ANCHOR_PREFIX = 'watermark_anchor:';

/**
 * 读持久化的水位锚点（N-H1/R-L2）。
 *
 * 约定：正数 = 重锚到的 surface seq；-1 = 已重锚到起点（内存水位 0）。
 * 0 同时被 sleep 写路径用作「清空」的历史写法（v0.7.7 C120-L1 起 Store 有
 * deleteMeta，新清理路径优先删键，但既有的 '0' 清零口径仍兼容），所以「有效锚点 0」
 * 必须用哨兵 -1 落库，否则重启后会回退到旧 upto_seq，再次 stale、再次归零。
 *
 * @param {{getMeta: Function}} store
 * @param {string} scope
 * @returns {number|null} 正数 seq、-1，或 null（无锚点）
 */
function readWatermarkAnchor(store, scope) {
  try {
    const raw = Number(store.getMeta(`${WATERMARK_ANCHOR_PREFIX}${scope}`));
    return Number.isSafeInteger(raw) && (raw > 0 || raw === -1) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 写/清水位锚点。
 *
 * - 正数：重锚到的 surface seq；
 * - -1：已重锚到起点（内存水位 0），重启时按 0 恢复；
 * - 0/null：清空，回到「最新一条巩固行的 upto_seq」口径。
 *
 * @param {{setMeta: Function}} store
 * @param {string} scope
 * @param {number|null} seq
 */
function writeWatermarkAnchor(store, scope, seq) {
  try {
    store.setMeta(`${WATERMARK_ANCHOR_PREFIX}${scope}`, String(seq ?? 0));
  } catch {
    // 锚点只是恢复优化；写失败最多重启后重锚一次。
  }
}

/** 清掉锚点，回到「最新一条巩固行的 upto_seq」口径。 */
function clearWatermarkAnchor(store, scope) {
  writeWatermarkAnchor(store, scope, null);
}

/**
 * D21-M1（v0.7.10）：登记 pending 压缩区间并落库。
 *
 * 与 v0.7.9 的差别：太小的区间不再直接丢弃，而是以 `accumulating: true` 留在
 * pending 里（水位照推），等相邻巩固区间把它凑到 compactMinRegionTokens 再压。
 * 累积状态写进 schema_meta（key 见 state/pending-compact.js 的
 * PENDING_COMPACT_META_PREFIX），重启后由 recoverPendingCompacts 读回——
 * 不新增表，SCHEMA_VERSION 不变。
 *
 * @param {object} state
 * @param {{id: number|null, startSeq: number, endSeq: number, scope?: string,
 *          tokens?: number, accumulating?: boolean}} pending
 */
function rememberPendingCompact(state, pending) {
  const entry = { ...pending, scope: pending.scope ?? SCOPE };
  setPendingCompact(state.pendingCompact, entry);
  persistPendingCompact(state.store, entry);
}

/** 丢弃 pending 并清掉落库的累积状态（区间过期 / 压缩完成 / 确定性失败）。 */
function forgetPendingCompact(state, scope) {
  takePendingCompact(state.pendingCompact, scope);
  clearPersistedPendingCompact(state.store, scope);
}

/**
 * D21-M1（v0.7.10）：巩固写完后的 pending 决策。
 *
 * - 上一段 pending 与本段首尾相接 → 合并：startSeq 取旧起点、tokens 累加、
 *   endSeq 取本段终点（id 用最新那条，压缩成功后标它）；
 * - 累计仍不足 compactMinRegionTokens → 继续标记 accumulating（不触发压缩）；
 * - 累计达标 → 去标记，交给 maybeCompact 压整段合并区间。
 *
 * @param {object} state
 * @param {{scope: string, id: number|null, startSeq: number, endSeq: number, tokens: number}} region
 */
function rememberConsolidatedRegion(state, { scope, id, startSeq, endSeq, tokens }) {
  const min = Number(state.config?.compactMinRegionTokens) || 0;
  const previous = peekPendingCompact(state.pendingCompact, scope);
  const tokensNow = Number.isFinite(tokens) && tokens > 0 ? Math.trunc(tokens) : 0;
  // 相邻：本段起点在旧区间终点之后（巩固窗口只向前推进）。中间若发生过宿主
  // 自动压缩导致旧 seq 失效，由 maybeCompact 的既有「区间过期」路径丢弃，不必在
  // 这里查 gap——查 gap 反而会把正常衔接判成不相邻、让累积彻底失效。
  const adjacent = previous !== null
    && Number.isFinite(previous.startSeq)
    && Number.isFinite(previous.endSeq)
    && startSeq >= previous.startSeq
    && startSeq > previous.endSeq;
  const mergedStart = adjacent ? previous.startSeq : startSeq;
  const mergedTokens = (adjacent ? (Number(previous.tokens) || 0) : 0) + tokensNow;
  const mergedId = id ?? (adjacent ? (previous.id ?? null) : null);
  // 门槛为 0 视为关闭闸门（与 belowCompactMinRegion 同口径）。
  const accumulating = min > 0 && mergedTokens < min;
  rememberPendingCompact(state, {
    id: mergedId ?? null,
    startSeq: mergedStart,
    endSeq,
    scope,
    tokens: mergedTokens,
    ...(accumulating ? { accumulating: true } : {}),
  });
  if (accumulating) {
    state.platform.log('debug', '[dsh-companion] pending compaction accumulating: region merged, waiting for more tokens', {
      scope,
      startSeq: mergedStart,
      endSeq,
      tokens: mergedTokens,
      min,
    });
  }
}

/**
 * 初始化水位：优先用外部压缩后的重锚值，否则用最新巩固行的 upto_seq。
 *
 * R-L2：锚点 -1 表示「已重锚到起点」，这里还原成内存水位 0（有效锚点），
 * 不能再回退旧 upto_seq；其他值仍按无锚点处理。导出供单测与重启恢复断言。
 *
 * @param {{getWatermark: Function, getMeta: Function}} store
 * @param {string} scope
 * @returns {number}
 */
export function initialWatermark(store, scope) {
  const anchor = readWatermarkAnchor(store, scope);
  if (anchor === -1) return 0;
  if (anchor !== null) return anchor;
  return Number(store.getWatermark(scope)) || 0;
}

/**
 * R-M1/R-L1：按位置计算外部压缩后的重锚点。
 *
 * `previous` / `current` 都是按 surface 位置排列的 seq 列表（不是数值排序）：
 * 1. 旧水位在 `previous` 里的位置之后还有节点从 current 消失 → 这些节点是被外部
 *    压缩吞掉且尚未巩固的内容；此时锚点取替换节点（平台摘要）在 current 里的
 *    前一个节点，让摘要本身进入下一次巩固窗口 `(afterSeq, end]`；
 * 2. 没有丢未巩固内容 → 锚点取替换节点，保持旧语义（摘要不重复巩固）；
 * 3. 认不出替换节点（seq 被重映射）→ 从 current 第一个节点重来；
 * 4. 没有上一版快照 → 0（整段重来，宁可重抽一次，也不能静默断档）。
 *
 * 「替换节点」= current 中按位置第一个不在 previous 里的节点。不能用
 * `Math.min(fresh)`：平台把摘要追加在日志末尾（seq 最大），而重编号场景下
 * 数值最小的 fresh 节点未必在位置最前；巩固窗口只认位置。
 *
 * @param {number[]|null|undefined} previous 上一版 surface seq（按位置）
 * @param {number[]|null|undefined} current 当前 surface seq（按位置）
 * @param {number} watermark 旧水位
 * @returns {{anchor: number, mode: 'no-history'|'replacement'|'replacement-lost'|'remapped', lost: number}}
 */
export function resolveReanchor(previous, current, watermark) {
  const seqs = Array.isArray(current) ? current.filter((seq) => Number.isFinite(seq)) : [];
  const prev = Array.isArray(previous) ? previous.filter((seq) => Number.isFinite(seq)) : [];
  if (seqs.length === 0 || prev.length === 0) {
    return { anchor: 0, mode: 'no-history', lost: 0 };
  }
  const known = new Set(prev);
  const currentSeqs = new Set(seqs);
  const fresh = seqs.filter((seq) => !known.has(seq));
  if (fresh.length === 0) {
    return { anchor: seqs[0], mode: 'remapped', lost: 0 };
  }
  const replacement = fresh[0];
  const replacementIdx = seqs.indexOf(replacement);
  const oldIdx = prev.indexOf(Number(watermark));
  // oldIdx = -1（旧水位也不在上一版里）时按最保守口径：被移除节点全算丢失。
  const lost = prev.filter((seq, index) => index > oldIdx && !currentSeqs.has(seq)).length;
  if (lost > 0) {
    return {
      anchor: replacementIdx > 0 ? seqs[replacementIdx - 1] : 0,
      mode: 'replacement-lost',
      lost,
    };
  }
  return { anchor: replacement, mode: 'replacement', lost: 0 };
}

/**
 * N-H1/R-M1：水位不在当前 surface 时重锚，避免巩固永久停摆或静默丢掉未巩固内容。
 *
 * 平台压缩会把一段节点换成一个**追加在日志末尾的摘要节点**（seq 不在压缩前的
 * surface 里）；重锚位置由 {@link resolveReanchor} 按 surface 位置计算：
 * 压缩越过旧水位时把锚点前挪到替换节点之前（让摘要进入巩固窗口），否则锚在
 * 替换节点之后；无历史归零、seq 重映射时从当前第一个节点重来。
 *
 * @param {object} state
 * @param {string} scope
 * @param {{seqs?: number[]}|null|undefined} snapshot
 * @returns {number} 可用的水位
 */
function ensureWatermark(state, scope, snapshot) {
  const current = watermarkOf(state, scope);
  if (!(current > 0)) return current;
  const seqs = Array.isArray(snapshot?.seqs) ? snapshot.seqs : [];
  if (seqs.length === 0 || seqs.includes(current)) return current;

  const previous = state.prevSurfaceSeqsByScope?.get?.(scope) ?? null;
  const { anchor, mode, lost } = resolveReanchor(previous, seqs, current);

  setWatermark(state, scope, anchor);
  // R-L2：anchor 为 0 时落库写 -1（哨兵），否则重启后会被旧 upto_seq 覆盖。
  writeWatermarkAnchor(state.store, scope, anchor > 0 ? anchor : -1);
  state.metrics.inc('watermarkReanchors');
  if (lost > 0) state.metrics.inc('compactionLostUnconsolidated', lost);
  state.platform.log(
    'warn',
    lost > 0
      ? '[dsh-companion] stale watermark re-anchored after external compaction (compactionLostUnconsolidated)'
      : '[dsh-companion] stale watermark re-anchored after external compaction',
    {
      scope,
      watermark: current,
      anchor,
      mode,
      lost,
      nodes: seqs.length,
    },
  );
  return anchor;
}

/**
 * 读取/初始化某个 scope 的水位。
 * @param {object} state
 * @param {string} scope
 * @returns {number}
 */
function watermarkOf(state, scope) {
  if (!(state.watermarkByScope instanceof Map)) state.watermarkByScope = new Map();
  if (!state.watermarkByScope.has(scope)) {
    state.watermarkByScope.set(scope, initialWatermark(state.store, scope));
  }
  return Number(state.watermarkByScope.get(scope)) || 0;
}

/**
 * 写入某个 scope 的水位，并同步当前作用域的快捷字段。
 * @param {object} state
 * @param {string} scope
 * @param {number} seq
 */
function setWatermark(state, scope, seq) {
  if (!(state.watermarkByScope instanceof Map)) state.watermarkByScope = new Map();
  state.watermarkByScope.set(scope, seq);
  if (state.currentScope === scope) state.watermarkSeq = seq;
}

/**
 * agent/pre-step 主处理：度量 → 巩固/压缩 → 召回注入（每 turn 一次）。
 * @param {object} state
 * @param {object} payload {agent, messages, turn, step, signal}
 * @returns {Promise<object|null>}
 */
async function runPreStep(state, payload) {
  const { platform, config } = state;
  const identity = routeSession(state, payload);
  if (identity.kind === 'subagent') return null;
  const scope = identity.scope ?? SCOPE;
  state.currentScope = scope;
  state.watermarkSeq = watermarkOf(state, scope);
  // T1（v0.7.20）：启动存量裁剪只认主会话（scope=main）的 agent。线程会话的 pre-step
  // 不覆盖缓存，否则首个 pre-step 若是线程会话，清的就是线程的 surface（线程在各自
  // pruneBeforeCompact 里压缩前照常裁，不受影响）。
  if (scope === SCOPE && payload?.agent !== null && payload?.agent !== undefined) {
    state.lastAgent = payload.agent;
  }
  maybeBootstrapPrune(state);
  if (state.lastConsolidationResult !== null) {
    // M3：上一轮 step 结束后跑的巩固在这里收账；失败只记录，不影响当前轮。
    const previous = state.lastConsolidationResult;
    state.lastConsolidationResult = null;
    platform.log(previous.ok ? 'debug' : 'warn', '[dsh-companion] previous consolidation finished', previous);
  }

  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const turnKey = turnKeyOf(payload);
  // turn 号只保证同一会话内唯一；多个 main 会话共用 main scope 时不能互相抑制。
  const turnScope = sessionIdOf(payload) ?? scope;
  const lastTurn = state.lastTurnByScope.get(turnScope) ?? null;
  const isNewTurn = turnKey !== null && turnKey !== lastTurn;
  if (isNewTurn) state.lastTurnByScope.set(turnScope, turnKey);
  state.lastTurn = turnKey;

  activateScopeTranscript(state, scope);
  captureTranscript(state, messages);
  state.transcriptByScope.set(scope, state.transcript);
  // H5：先根据「上一轮 assistant 是否复述了上轮注入的 fact」做强化，
  // 再处理本轮注入（注入会覆盖 lastRecalledIds）。
  reinforceOnUse(state, messages, isNewTurn, scope);
  const human = lastUserText(messages);
  if (human !== '') {
    state.lastHumanAt = platform.now();
    recordInteractionDay(state, platform.now());
    // R-PRO-08：用户一句「今天不想聊」也算明确叫停，不必等命令。
    if (human.includes('今天不想聊')) setChatEnabled(state, false);
  }

  const usage = measureTokens(state, payload);
  if (usage !== null) {
    state.tokens = usage.tokensIn;
    state.overCount = usage.tokensIn >= config.compactAtTokens ? state.overCount + 1 : 0;
    // L-1：冷却按「新轮」计数（工具尾的 pre-step 不算），并把计数写回 schema_meta，
    // 重启后从库里恢复，不因重启绕过冷却。
    if (isNewTurn) {
      const next = thresholdTurnsOf(state, scope, config) + 1;
      state.thresholdTurnsByScope.set(scope, next);
      try {
        state.store.setMeta(`compact_threshold_turns:${scope}`, String(next));
      } catch {
        // 计数只用于冷却，写失败不阻断主流程。
      }
    }
    state.metrics.observe('tokensIn', usage.tokensIn);
    state.metrics.observe('tokensOut', usage.tokensOut);
    if (isNewTurn) recordTokenEvent(state, usage);
  }
  if (usage !== null) {
    // M4：turn-stopping 可用时这里通常 delta=0（已在 turn 末结算）；
    // 不可用/未触发时，本次差值就是上一轮新增用量。
    recordUsage(state, usage, sessionIdOf(payload) ?? scope);
  }

  // H1：每步刷新 surface 快照（seq 列表 + 对齐的 token/文本索引）。
  // H1（v0.7.22）：连续 unbalanced-boundary 达阈值后，在下一轮 pre-step 入口
  // 先强制全量重建一次（普通增量记录不足以纠正已失步的索引）。
  const surfaceHealth = surfaceHealthOf(state, scope);
  const forceSurfaceRebuild = surfaceHealth.forceRebuildRequested === true;
  await refreshSurface(state, payload, usage?.nodes ?? null, { forceRebuild: forceSurfaceRebuild });
  if (forceSurfaceRebuild) {
    surfaceHealth.forceRebuildRequested = false;
    surfaceHealth.lastForcedStreak = surfaceHealth.unbalancedBoundaryStreak;
  }
  // N-H1：平台自动压缩 / 用户 /compact 会让旧水位从 surface 消失；先重锚再谈巩固，
  // 否则 planRegion 永远返回 stale-watermark，该 scope 静默停摆。
  const snapshotBefore = state.surfaceSnapshotByScope.get(scope) ?? state.surfaceSnapshot;
  const watermarkBefore = watermarkOf(state, scope);
  const anchor = ensureWatermark(state, scope, snapshotBefore);
  if (anchor !== watermarkBefore) {
    // R-M1：外部压缩把旧区间换成了从日志末尾追加的替换节点，正文索引里还没有它；
    // 不回填一次，巩固窗口会因 missing>0 被跳过，平台摘要就永远进不了记忆库。
    const refreshed = await refreshSurface(state, payload, usage?.nodes ?? null, { forceRebuild: true });
    if (refreshed !== null) ensureWatermark(state, scope, refreshed);
  }

  if (isNewTurn) {
    // 先补上一轮写库后未完成的两段式压缩（平台只允许 turn 内压缩）。
    state.compactedThisTurn = false;
    await maybeCompact(state, payload, scope);
    // H1-B（v0.7.17）：上一窗口登记的回填若已巩固完，本窗口压缩它；
    // 否则只做纯函数选区 + 登记（模型调用在 turn 之外的后台任务里跑）。
    await maybeBackfill(state, payload, scope);
    // M3：只登记巩固，立即返回；模型调用在 step 之后由后台任务执行。
    scheduleConsolidation(state, payload, scope);
  }

  const hint = injectCommandHint(state, payload, messages, turnKey);
  const privacy = injectPrivacyHint(state, payload, messages, turnKey);
  // V50-M3：情绪只算不注入，结果由 systemPrompt.context 在装配时取用。
  injectEmotion(state, payload, messages, turnKey, scope);
  const injection = await injectRecall(state, payload, messages, turnKey, scope);
  // A5（V5-L1）：重试用尽而作废的提醒，在下一次真正发言时告知一次。
  const expired = await injectExpiredNotices(state, payload, turnKey, scope, lastUserText(messages));
  const hints = [hint, privacy, ...(injection?.inject ?? []), ...(expired?.inject ?? [])]
    .filter((item) => item !== null);
  if (hints.length === 0) return injection;
  return { ...(injection ?? {}), inject: hints };
}

/**
 * V7-M3：用户消息里含凭据类内容时注入一句给模型的指令。
 *
 * 不做拦截（用户仍能说出口），只要求模型：不复述具体值、不用记忆工具保存，
 * 并在回复里带固定提示。不注入的话，模型很可能把「wifi 密码是 xxx」当成普通
 * 偏好写进记忆工具，而这是用户明确不希望保存的内容。
 *
 * 同一 turn 只注入一次（platform 会把注入消息回灌到后续 step）。
 *
 * @param {object} state
 * @param {object} payload
 * @param {unknown[]} messages
 * @param {string|null} turnKey
 * @returns {{id: string, role: 'user', content: object[], source: object}|null}
 */
function injectPrivacyHint(state, payload, messages, turnKey) {
  const key = `privacy:${sessionIdOf(payload) ?? SCOPE}:${turnKey ?? `step:${String(payload?.step ?? 'unknown')}`}`;
  if (state.turnSeen.has(key)) return null;
  const message = privacyHintMessage(lastUserText(messages));
  if (message === null) return null;
  state.turnSeen.add(key);
  return message;
}

/**
 * 构造凭据提示注入消息（完整平台消息，V3-H1 形状）。
 * @param {unknown} text 用户输入
 * @returns {{id: string, role: 'user', content: object[], source: object}|null}
 */
function privacyHintMessage(text) {
  if (typeof text !== 'string' || text.trim() === '' || !isSensitiveText(text)) return null;
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `${PRIVACY_HINT_TEXT_PREFIX}，请勿复述具体值、不要调用记忆工具保存。请直接回复用户一句：${CREDENTIAL_HINT}`,
    }],
    source: { kind: PRIVACY_HINT_SOURCE_KIND },
  };
}

/**
 * V3-L3：识别用户把中文命令（`/记忆`、`/状态`…）当命令输入的情况，注入一句
 * 提示让模型改用 ASCII 命令名。宿主命令名只允许 ASCII，这类文本会当普通发言
 * 发给模型；不提示的话模型只能猜。
 *
 * 同一 turn 只注入一次（平台会把注入消息回灌到后续 step 的 messages，否则每
 * step 都会重复注入）。提示消息是完整平台消息（V3-H1 形状），source.kind 为
 * `companion-command-hint`，下游转录/巩固按 kind 或固定前缀排除。
 *
 * @param {object} state
 * @param {object} payload
 * @param {unknown[]} messages
 * @param {string|null} turnKey
 * @returns {{id: string, role: 'user', content: object[], source: object}|null}
 */
function injectCommandHint(state, payload, messages, turnKey) {
  const key = `hint:${sessionIdOf(payload) ?? SCOPE}:${turnKey ?? `step:${String(payload?.step ?? 'unknown')}`}`;
  if (state.turnSeen.has(key)) return null;
  const message = commandHintMessage(lastUserText(messages));
  if (message === null) return null;
  state.turnSeen.add(key);
  return message;
}

/**
 * 刷新当前会话的 surface 快照（无 session 时为 null，插件继续工作）。
 * @param {object} state
 * @param {object} payload
 * @param {object[]|null} [measuredNodes] 已从 tokenMeter 拿到的节点，免二次测量
 * @param {{forceRebuild?: boolean}} [options]
 * @returns {Promise<object|null>}
 */
async function refreshSurface(state, payload, measuredNodes = null, options = {}) {
  const session = payload?.agent?.session ?? null;
  if (session === null || typeof session !== 'object' || state.surface === null) return null;
  try {
    const snapshot = await state.surface.snapshot(session, {
      measured: measuredNodes,
      forceRebuild: options.forceRebuild === true,
    });
    const scope = typeof state.currentScope === 'string' && state.currentScope !== ''
      ? state.currentScope
      : SCOPE;
    rememberSurfaceSnapshotForScope(state, scope, snapshot);
    return snapshot;
  } catch (error) {
    state.platform.log('debug', '[dsh-companion] surface snapshot failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * 把新快照挂到当前 scope，并同步配平索引健康度（只读展示用）。
 *
 * @param {object} state
 * @param {string} scope
 * @param {object} snapshot
 * @returns {void}
 */
function rememberSurfaceSnapshotForScope(state, scope, snapshot) {
  if (!(state.surfaceSnapshotByScope instanceof Map)) state.surfaceSnapshotByScope = new Map();
  if (!(state.prevSurfaceSeqsByScope instanceof Map)) state.prevSurfaceSeqsByScope = new Map();
  const key = typeof scope === 'string' && scope !== '' ? scope : SCOPE;
  const previous = state.surfaceSnapshotByScope.get(key);
  if (previous !== null && previous !== undefined && Array.isArray(previous.seqs)
    && previous.seqs.length > 0) {
    state.prevSurfaceSeqsByScope.set(key, previous.seqs.slice());
  }
  state.surfaceSnapshotByScope.set(key, snapshot);
  if (state.currentScope === key || state.currentScope === null || state.currentScope === undefined) {
    state.surfaceSnapshot = snapshot;
  }
  const health = surfaceHealthOf(state, key);
  health.missing = Number(snapshot?.missing) || 0;
  health.incomplete = Number(snapshot?.incomplete) || 0;
  if (Number.isFinite(snapshot?.lastRebuildAt)) health.lastRebuildAt = snapshot.lastRebuildAt;
  if (Number.isFinite(snapshot?.lastForceRebuildAt)) {
    health.lastForceRebuildAt = snapshot.lastForceRebuildAt;
  }
}

/**
 * 取（或建）某个 scope 的配平索引健康度。只在内存，不写 schema_meta。
 * @param {object} state
 * @param {string} scope
 * @returns {{unbalancedBoundaryStreak:number, lastForceRebuildAt:number|null,
 *   lastRebuildAt:number|null, missing:number, incomplete:number, missingSkips:number,
 *   forceRebuildRequested:boolean, lastForcedStreak:number|null}}
 */
function surfaceHealthOf(state, scope) {
  if (!(state.surfaceHealthByScope instanceof Map)) state.surfaceHealthByScope = new Map();
  const key = typeof scope === 'string' && scope !== '' ? scope : SCOPE;
  let health = state.surfaceHealthByScope.get(key);
  if (health === undefined) {
    health = {
      unbalancedBoundaryStreak: 0,
      lastForceRebuildAt: null,
      lastRebuildAt: null,
      missing: 0,
      incomplete: 0,
      missingSkips: 0,
      forceRebuildRequested: false,
      lastForcedStreak: null,
    };
    state.surfaceHealthByScope.set(key, health);
  }
  return health;
}

/**
 * 用当前会话的最新日志在一次 snapshot 中显式强制重建（只重建索引，不选区）。
 * @param {object} state
 * @param {string} scope
 * @param {object|null|undefined} session
 * @returns {Promise<object|null>}
 */
async function rebuildSurfaceForScope(state, scope, session) {
  if (state.surface === null || session === null || typeof session !== 'object') return null;
  try {
    const snapshot = await state.surface.snapshot(session, { forceRebuild: true });
    rememberSurfaceSnapshotForScope(state, scope, snapshot);
    return snapshot;
  } catch (error) {
    state.platform.log('warn', '[dsh-companion] surface force rebuild failed', {
      scope,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * H1（v0.7.22）：记录一次选区结果，维护「连续 unbalanced-boundary」并决定
 * 是否需要在下一轮强制重建索引。任何非 unbalanced-boundary 的选区结果都会清零。
 *
 * @param {object} state
 * @param {string} scope
 * @param {string} reason planRegion 的 reason
 * @returns {object} health
 */
function noteSurfacePlanOutcome(state, scope, reason) {
  const health = surfaceHealthOf(state, scope);
  if (reason !== 'unbalanced-boundary') {
    // 重建本身失败不是「已恢复」：保留连续计数，下轮继续尝试自愈。
    if (reason !== 'surface-rebuild-failed') {
      health.unbalancedBoundaryStreak = 0;
      health.lastForcedStreak = null;
    }
    return health;
  }
  health.unbalancedBoundaryStreak += 1;
  if (health.unbalancedBoundaryStreak >= UNBALANCED_BOUNDARY_REBUILD_THRESHOLD) {
    state.platform.log('warn', '[dsh-companion] unbalanced-boundary repeated; surface rebuild required', {
      scope,
      count: health.unbalancedBoundaryStreak,
      threshold: UNBALANCED_BOUNDARY_REBUILD_THRESHOLD,
    });
    const lastForced = health.lastForcedStreak;
    if (lastForced === null
      || health.unbalancedBoundaryStreak - lastForced >= UNBALANCED_BOUNDARY_REBUILD_THRESHOLD) {
      health.forceRebuildRequested = true;
    }
  }
  return health;
}

/**
 * 连续 unbalanced-boundary 达阈值时立刻强制重建；每累计 N 次最多强制一次，
 * 避免索引持续损坏时每个 turn 都做 O(整段 log) 回填。
 * @param {object} state
 * @param {string} scope
 * @param {object|null|undefined} session
 * @returns {Promise<object|null>}
 */
async function forceRebuildForRepeatedUnbalanced(state, scope, session) {
  const health = surfaceHealthOf(state, scope);
  if (health.unbalancedBoundaryStreak < UNBALANCED_BOUNDARY_REBUILD_THRESHOLD) return null;
  if (health.lastForcedStreak !== null
    && health.unbalancedBoundaryStreak - health.lastForcedStreak < UNBALANCED_BOUNDARY_REBUILD_THRESHOLD) {
    return null;
  }
  if (state.surface === null || session === null || typeof session !== 'object') return null;
  health.lastForcedStreak = health.unbalancedBoundaryStreak;
  health.forceRebuildRequested = false;
  return rebuildSurfaceForScope(state, scope, session);
}

/**
 * `/状态` 的配平健康快照（只读，不触发重建）。
 * @param {object} state
 * @param {string} scope
 * @returns {{unbalancedBoundaryStreak:number,lastForceRebuildAt:number|null,missing:number,incomplete:number}}
 */
function surfaceHealthView(state, scope) {
  const health = surfaceHealthOf(state, scope);
  const snapshot = state.surfaceSnapshotByScope instanceof Map
    ? state.surfaceSnapshotByScope.get(scope)
    : null;
  return {
    unbalancedBoundaryStreak: health.unbalancedBoundaryStreak,
    lastForceRebuildAt: health.lastForceRebuildAt,
    missing: snapshot !== null && snapshot !== undefined
      ? (Number(snapshot.missing) || 0)
      : health.missing,
    incomplete: snapshot !== null && snapshot !== undefined
      ? (Number(snapshot.incomplete) || 0)
      : health.incomplete,
  };
}

/**
 * H1（v0.7.22）：`/记忆 诊断 配平` 的只读文本（QQ/命令层共用）。
 * 只读内存快照与健康度，不写库、不触发 readSurface。
 * @param {object} state
 * @param {string} scope
 * @param {string} timeZone
 * @returns {string}
 */
function formatSurfacePairingDiagnostic(state, scope, timeZone) {
  const snapshot = state.surfaceSnapshotByScope instanceof Map
    ? state.surfaceSnapshotByScope.get(scope)
    : null;
  const health = surfaceHealthOf(state, scope);
  const seqs = Array.isArray(snapshot?.seqs) ? snapshot.seqs : [];
  const records = Array.isArray(snapshot?.records) ? snapshot.records : [];
  let open = 0;
  let firstUnbalanced = null;
  for (const record of records) {
    open += Number(record?.toolDelta) || 0;
    if (open !== 0) {
      firstUnbalanced = record?.seq ?? null;
      break;
    }
  }
  const missing = snapshot !== null && snapshot !== undefined
    ? (Number(snapshot.missing) || 0)
    : health.missing;
  const incomplete = snapshot !== null && snapshot !== undefined
    ? (Number(snapshot.incomplete) || 0)
    : health.incomplete;
  const rebuiltAt = health.lastRebuildAt;
  return [
    '配平诊断（只读）',
    `surface 长度：${seqs.length}`,
    `missing：${missing}${incomplete > 0 ? `（incomplete ${incomplete}）` : ''}`,
    `首个累计 toolDelta≠0 的 seq：${firstUnbalanced === null ? '无' : firstUnbalanced}`,
    `最近一次 rebuild：${Number.isFinite(rebuiltAt) && rebuiltAt > 0 ? formatDateTime(rebuiltAt, timeZone) : '未执行'}`,
  ].join('\n');
}

/**
 * H5「被用上才强化」：检查上一轮注入的 fact 是否被最近一条 assistant 文本
 * 复述（二元组重合 ≥0.6），是则按 α 强化并写 REINFORCE 审计。
 *
 * 判定细节（卡片 t3）：
 * - 只认「注入之后出现的新 assistant」：注入时记录最近 assistant 文本/条数，
 *   同一 turn 的后续 step 若还没有新回复，则保留 pending 到下一次 pre-step；
 *   进入新 turn 仍无新回复（历史缺失）则放弃，避免陈旧注入误强化。
 * - 本轮 user 文本是短确认语（整句/独立小句，见 isConfirmation）且复述成立 → α=4，
 *   否则 α=2。不能用子串匹配：`对比一下`、`对话` 都包含「对」。
 * - 每条 fact 每批注入只强化一次；pinned/已删/非 active 跳过；失败只 warn。
 *
 * @param {object} state
 * @param {unknown[]} messages
 * @param {boolean} isNewTurn
 * @param {string} [scope] 当前会话 scope
 */
function reinforceOnUse(state, messages, isNewTurn, scope = SCOPE) {
  const ids = Array.isArray(state.lastRecalledIds) ? state.lastRecalledIds : [];
  if (ids.length === 0) return;

  const recallScope = state.lastRecallScope ?? SCOPE;
  if (recallScope !== scope) {
    // 上轮注入属于另一个会话作用域：不跨 scope 强化；换轮时丢弃。
    if (isNewTurn) {
      state.lastRecalledIds = [];
      state.lastRecallSamples = new Map();
      state.lastRecallTiers = new Map();
      state.lastRecallScope = scope;
    }
    return;
  }

  const assistantText = lastAssistantText(state.transcript);
  const assistantCount = countAssistantRows(state.transcript);
  const hasNewReply = assistantText !== ''
    && (assistantText !== state.lastRecallAssistant
      || assistantCount > state.assistantCountAtRecall);
  if (!hasNewReply) {
    if (isNewTurn) {
      state.lastRecalledIds = [];
      state.lastRecallSamples = new Map();
      state.lastRecallTiers = new Map();
      state.lastRecallScope = scope;
    }
    return;
  }

  state.lastRecalledIds = [];
  const samples = state.lastRecallSamples instanceof Map ? state.lastRecallSamples : new Map();
  state.lastRecallSamples = new Map();
  const tiers = state.lastRecallTiers instanceof Map ? state.lastRecallTiers : new Map();
  state.lastRecallTiers = new Map();
  const userText = lastUserText(messages);
  const confirmed = isConfirmation(userText);
  const alpha = confirmed ? CONFIRM_ALPHA : DEFAULT_ALPHA;
  const at = Math.floor(state.platform.now() / 1000);

  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const fact = state.store.getFact(id);
      if (!fact) continue;
      if (fact.deleted_at !== null && fact.deleted_at !== undefined) continue;
      if (fact.salience === 'pinned') continue;
      if (fact.status !== 'active') continue;
      if (overlapRatio(fact.statement, assistantText) < USE_OVERLAP_THRESHOLD) continue;

      const result = applyReinforcement(state.store, { scope: recallScope, factId: id, at, alpha });
      if (!result?.ok) {
        state.platform.log('warn', '[dsh-companion] reinforcement skipped', {
          id,
          reason: result?.reason ?? 'unknown',
        });
        continue;
      }
      state.metrics.inc('reinforcements');
      // v8/S-M1：复述命中即「用上」；v9 起按用上那一刻记录 used 样本。
      markUsedReneed(state, id, fact, at, samples.get(id), tiers.get(id));
      // A8①（v0.4.13）：复述命中即「用上」，写回库并清零连击。
      try {
        state.store?.markFactsUsed?.([id], Math.floor(Number(at) / 1000));
      } catch (error) {
        state.platform.log('debug', '[dsh-companion] markFactsUsed failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      }
      state.platform.log('debug', '[dsh-companion] reinforced recalled fact', {
        id,
        alpha,
        strengthDays: result.strengthDays,
        recallCount: result.recallCount,
      });
    } catch (error) {
      // 强化失败不阻断本轮 turn。
      state.platform.log('warn', '[dsh-companion] reinforcement failed', {
        id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * 来源 episode 是否仍在当前 surface（S-M1）。
 *
 * 巩固时 episode 记录 consolidations.upto_seq。该 seq 还在当前 surface 里，
 * 说明原文尚未被压缩替换，召回属于「来源还在上下文里」。
 *
 * @param {object} state
 * @param {string} scope
 * @param {object|null} fact
 * @returns {boolean}
 */
function sourceStillInSurface(state, scope, fact) {
  const episodeId = fact?.source_episode_id;
  if (typeof episodeId !== 'string' || episodeId === '') return false;
  try {
    const episode = state.store?.getEpisode?.(episodeId);
    if (episode === null || episode === undefined || !episode.consolidation_id) return false;
    const consolidation = state.store?.getConsolidation?.(episode.consolidation_id);
    const snapshot = state.surfaceSnapshotByScope?.get?.(scope) ?? state.surfaceSnapshot;
    return episodeSourceInSurface({
      seqs: Array.isArray(snapshot?.seqs) ? snapshot.seqs : null,
      episode,
      consolidation,
    });
  } catch {
    return false;
  }
}

/**
 * 事实的原话时间（L2-1）：same_context 判定与 Δt 统一用 observed_at。
 *
 * 先取来源 episode 兜底（旧库/导入行可能缺 observed_at），再交给
 * resolveObservedAt 按口径顺序取值。取不到时返回 null，由调用方保守处理。
 *
 * @param {object} state
 * @param {object|null} fact
 * @returns {number|null}
 */
function factOriginTime(state, fact) {
  let episode = null;
  const episodeId = fact?.source_episode_id;
  if (typeof episodeId === 'string' && episodeId !== '') {
    try {
      episode = state.store?.getEpisode?.(episodeId) ?? null;
    } catch {
      episode = null;
    }
  }
  return resolveObservedAt({ fact, episode });
}

/**
 * v9/S2-M1：把「用上」写进 used 样本。first_reneed_* 保持 recall 样本不动；
 * 时间/档位/同会话都以「用上那一刻」为准，same_context 用 observed_at 当场
 * 重算（L2-1），不再沿用首次注入时的旧值。
 *
 * @param {object} state
 * @param {string} id
 * @param {object|null} fact
 * @param {number} atSeconds 本轮强化时刻（Unix 秒）
 * @param {{at?: number, tier?: string, sameContext?: boolean}|undefined} sample
 * @param {string|undefined} injectionTier 本轮注入的实际档位（L-4，含 index 档
 *   的 miss）；取不到时退回 sample.tier，再退回库内 fact.fidelity 兜底
 */
function markUsedReneed(state, id, fact, atSeconds, sample, injectionTier) {
  const store = state.store;
  if (store === null || store === undefined || typeof store.markReneedUsed !== 'function') return;
  let tier = injectionTier;
  if (tier !== 'clear' && tier !== 'ambiguous' && tier !== 'miss') {
    tier = sample?.tier;
  }
  if (tier !== 'clear' && tier !== 'ambiguous' && tier !== 'miss') {
    // 兜底：本轮注入档位未记到（旧状态/直接调用），只能用库内 fidelity 猜。
    tier = fact?.fidelity === 'gist' ? 'ambiguous' : 'clear';
    if (fact?.fidelity === 'index') tier = 'miss';
  }
  const sameContext = isSameContextSample({
    at: atSeconds,
    createdAt: factOriginTime(state, fact),
    sourceInSurface: sourceStillInSurface(state, state.lastRecallScope ?? SCOPE, fact),
  });
  try {
    store.markReneedUsed(id, { at: atSeconds, tier, sameContext });
  } catch (error) {
    // 埋点失败不影响强化结果。
    state.platform.log('warn', '[dsh-companion] mark used reneed failed', {
      id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** @param {object} state @param {object} payload @returns {object|null} */
function measureTokens(state, payload) {
  const { platform } = state;
  if (!platform.capabilities.tokenMeter) return null;
  const session = payload?.agent?.session ?? payload?.agent;
  if (session === null || typeof session !== 'object') return null;
  try {
    const measured = platform.measure(session);
    return {
      tokensIn: Number(measured?.totalTokens) || 0,
      tokensOut: Number(measured?.surfaceDeltaTokens) || 0,
      nodes: Array.isArray(measured?.nodes) ? measured.nodes : null,
      session,
    };
  } catch (error) {
    platform.log('debug', '[dsh-companion] tokenMeter.measure failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * 每轮写一条 token 审计事件，供 /成本 与 /状态 统计（L6）。
 * @param {object} state
 * @param {{tokensIn: number, tokensOut: number}} usage
 */
function recordTokenEvent(state, usage) {
  try {
    state.store.appendEvent({
      at: Math.floor(state.platform.now() / 1000),
      action: 'USED',
      table_name: 'tokens',
      actor: 'consolidator',
      reason: 'turn_metrics',
      detail_json: { tokensIn: usage.tokensIn, tokensOut: usage.tokensOut },
    });
  } catch (error) {
    state.platform.log('debug', '[dsh-companion] token event failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * M4：按 tokenMeter 的 totalTokens 差值累计当日用量。
 *
 * 首次见到某会话只建基线（不把插件装载前的历史算进今天）；之后每次测量
 * 记增量。turn-stopping 与 pre-step 共用基线，因此不会双计。
 * @param {object} state
 * @param {{tokensIn: number}} usage measureTokens 的返回值
 * @param {string|null} sessionId
 * @returns {number} 本次记入的增量
 */
/**
 * A1（v0.4.13）：把一次模型调用的 usage 写入 token_usage 账本。
 *
 * 记账是旁路：任何失败只记 debug，绝不能影响主流程（模型调用已经发生）。
 * @param {object} state
 * @param {{source: string, scope?: string|null, usage?: object|null,
 *          at?: number, requestId?: string|null}} entry
 * @returns {object|null} 写入的行
 */
function recordModelUsage(state, entry) {
  const store = state?.store;
  if (store === undefined || store === null || typeof store.recordTokenUsage !== 'function') {
    return null;
  }
  try {
    const row = usageRow({
      at: entry.at ?? state.platform.now(),
      timeZone: state.config?.timezone,
      source: entry.source,
      scope: entry.scope ?? null,
      usage: entry.usage ?? null,
      requestId: entry.requestId ?? null,
    });
    store.recordTokenUsage(row);
    return row;
  } catch (error) {
    state.platform.log('debug', '[dsh-companion] token ledger write failed', {
      source: entry.source,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function recordUsage(state, usage, sessionId) {
  if (usage === null || typeof usage !== 'object') return 0;
  const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'unknown';
  const total = Math.max(0, Number(usage.tokensIn) || 0);
  const baselines = state.tokenBaselines;
  let delta = 0;
  if (baselines.has(id)) {
    const previous = baselines.get(id);
    delta = total > previous ? total - previous : 0;
  }
  baselines.set(id, total);
  if (delta > 0) {
    recordModelUsage(state, {
      source: 'main',
      scope: 'main',
      usage: { inputTokens: delta },
    });
    recordTurnUsage(state.budget, delta, {
      at: state.platform.now(),
      timezone: state.config.timezone,
    });
    state.platform.log('debug', '[dsh-companion] daily token usage', {
      sessionId: id,
      delta,
      dailyTokens: state.budget.dailyTokens,
    });
  }
  refreshBudget(state);
  return delta;
}

/**
 * M4：刷新当日熔断状态与 metrics；跨日自动复位并解除熔断。
 * @param {object} state
 * @param {number} [at]
 * @returns {boolean} 是否处于熔断
 */
function refreshBudget(state, at = state.platform.now()) {
  const was = state.budgetTripped === true;
  // A1（v0.4.13）：每日硬线可配置；非法/缺失时退回 3M，保护逻辑不因配置失效。
  const dailyLimit = dailyLimitFromConfig(state.config);
  const dailyTripped = overDailyBudget(state.budget, dailyLimit, {
    at,
    timezone: state.config.timezone,
  });
  // L-3（A2）：可选的 5 小时滑窗硬线，从持久化账本取近 5 小时用量。
  const windowLimit = state.config?.budget?.window5hLimit ?? null;
  let windowTripped = false;
  let windowTokens = null;
  if (Number.isFinite(windowLimit) && windowLimit > 0 && typeof state.store?.sumTokenUsageSince === 'function') {
    try {
      const sum = state.store.sumTokenUsageSince(at - 5 * 60 * 60 * 1000);
      windowTokens = Number(sum?.total ?? 0);
      windowTripped = windowTokens >= windowLimit;
    } catch (error) {
      state.platform.log('debug', '[dsh-companion] window token sum failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const tripped = dailyTripped || windowTripped;
  state.budgetTripped = tripped;
  state.metrics.observe('dailyTokens', state.budget.dailyTokens);
  state.metrics.observe('budgetTripped', tripped ? 1 : 0);
  if (tripped && !was) {
    state.platform.log('warn', '[dsh-companion] daily token budget tripped', {
      dailyTokens: state.budget.dailyTokens,
      limit: dailyLimit,
      windowTokens,
      windowLimit,
    });
  } else if (!tripped && was) {
    state.platform.log('info', '[dsh-companion] daily token budget reset', {
      dailyTokens: state.budget.dailyTokens,
      dayKey: state.budget.dailyDayKey,
    });
  }
  return tripped;
}

/**
 * E-M1：异步预热 local embedding。启动与 idle-probe 触发，绝不 await 在 turn 路径上。
 * 失败只记 metric 与日志：transient 由 idle-probe 按指数退避重试；
 * fatal（ERR_MODULE_NOT_FOUND / Cannot find module）停用 local，召回保持纯 FTS。
 * @param {object} state
 */
function prewarmEmbedder(state) {
  const { embedder, platform } = state;
  if (embedder === null || embedder === undefined || typeof embedder.warmup !== 'function') return;
  if (embedder.disabled === true) return;
  let pending;
  try {
    pending = embedder.warmup();
  } catch (error) {
    pending = Promise.reject(error);
  }
  Promise.resolve(pending).then(
    () => {
      if (state.embedderWarmupState === 'ready') return;
      state.embedderWarmupState = 'ready';
      platform.log('info', '[dsh-companion] local embedding model ready', {
        embedder: embedder.id,
        timeoutMs: embedder.timeoutMs,
      });
    },
    (error) => {
      const kind = error?.kind ?? (error?.fatal === true ? 'fatal' : 'transient');
      state.metrics.inc('vectorEmbedLoadFailures');
      if (kind === 'fatal') state.metrics.inc('vectorEmbedFatal');
      const key = `${kind}:${error?.code ?? ''}:${error?.message ?? ''}`;
      // 同一错误只记一次日志，避免 idle-probe 每 60s 刷屏；恢复由成功分支复位。
      if (state.embedderWarmupState === key) return;
      state.embedderWarmupState = key;
      platform.log(kind === 'fatal' ? 'warn' : 'info',
        '[dsh-companion] local embedding warmup failed; recall falls back to FTS', {
          embedder: embedder.id,
          kind,
          code: error?.code ?? null,
          reason: error?.message ?? String(error),
          retryAt: typeof embedder.state === 'function' ? embedder.state().nextRetryAt : 0,
        });
    },
  );
}

/**
 * W4：召回用的 vector 配置。embedder 未装配（关闭、none、remote 未启用、
 * local 未安装）时强制 enabled=false，走纯 FTS，避免拿错维度/旧向量。
 * @param {object} state
 * @returns {object}
 */
function vectorConfig(state) {
  if (state.embedder !== null && state.embedder !== undefined) return state.config.vector;
  return { ...state.config.vector, enabled: false };
}

/**
 * W4：带 embedder 的召回入口。embedding 失败（未安装/超时/网络）只记 metric
 * 并退回纯 FTS，绝不阻塞当前 turn。
 * E-M1：local 依赖未安装（fatal，已停用）时直接走纯 FTS，不再每轮尝试。
 * @param {object} state
 * 导出仅供回归测试直接验证「占用只记 busy」的指标口径；属于内部 API，
 * 不承诺对外稳定。
 *
 * @param {object} input retrieve() 参数
 * @returns {Promise<object>}
 */
export async function retrieveVectors(state, input) {
  const disabled = state.embedder !== null
    && state.embedder !== undefined
    && state.embedder.disabled === true;
  const result = disabled
    ? await retrieve({
      ...input,
      embedder: null,
      vector: { ...(input.vector ?? state.config.vector), enabled: false },
      recall: input.recall ?? state.config?.recall ?? null,
    })
    : await retrieve({
      ...input,
      embedder: state.embedder,
      recall: input.recall ?? state.config?.recall ?? null,
    });
  if (result !== null && typeof result === 'object' && result.vectorError) {
    if (result.vectorError.code === 'EMBEDDING_BUSY') {
      // L-1：占用不是失败（回填推理仍在跑，下一轮会好），只记 busy；与
      // docs/embedding.md 口径一致，回填占用期不虚增 failures、不打 warn。
      state.metrics.inc('vectorEmbedBusy');
      state.platform.log('debug', '[dsh-companion] embedding busy; falling back to FTS', result.vectorError);
    } else {
      state.metrics.inc('vectorEmbedFailures');
      state.platform.log('warn', '[dsh-companion] embedding failed; falling back to FTS', result.vectorError);
    }
  }
  return result;
}

/**
 * W4：空闲回填本批（≤backfillBatchSize）缺失/不匹配的向量。
 * E-M1：local 尚未预热完成时不占用 idle-probe，只触发/续接预热。
 * E2-M1：回填用 embedder.embedBackfill（backfillTimeoutMs），与查询超时分离；
 * 同一 embedder 已有推理在跑时跳过本 tick 并记 vectorEmbedBusy，不排队叠加。
 * 失败只记 metric 与 warn，不抛出，不阻塞 idle-probe。
 * @param {object} state
 * @returns {Promise<number>} 本批写入条数
 */
export async function backfillVectors(state) {
  const { store, embedder, config, metrics, platform } = state;
  if (config.vector.enabled !== true || embedder === null || embedder.kind === 'hash') return 0;
  if (typeof embedder.status === 'function' && embedder.status() !== 'ready') {
    prewarmEmbedder(state);
    return 0;
  }
  // E2-M1：上一次超时的推理在底层结束前仍算占用——本 tick 直接跳过。
  if (typeof embedder.busy === 'function' && embedder.busy()) {
    metrics.inc('vectorEmbedBusy');
    return 0;
  }
  let written = 0;
  try {
    const rows = store.listVectorBackfill({
      embedderId: embedder.id,
      dim: embedder.dim || 0,
      limit: config.vector.backfillBatchSize,
    });
    if (rows.length === 0) return 0;
    const embedBatch = typeof embedder.embedBackfill === 'function'
      ? embedder.embedBackfill.bind(embedder)
      : embedder.embed.bind(embedder);
    const vectors = await embedBatch(rows.map((row) => row.text));
    if (!Array.isArray(vectors) || vectors.length !== rows.length) {
      throw new Error(
        `[dsh-companion] embedder returned ${Array.isArray(vectors) ? vectors.length : 'non-array'} vectors for ${rows.length} texts`,
      );
    }
    for (let i = 0; i < rows.length; i += 1) {
      const vec = vectors[i];
      if (!(vec instanceof Float32Array) || vec.length === 0) continue;
      const saved = store.upsertFactVector({
        factId: rows[i].id,
        vec,
        embedderId: embedder.id,
      });
      if (saved !== null) written += 1;
    }
    if (written > 0) {
      state.vectorBackfilled += written;
      metrics.inc('vectorBackfilled', written);
    }
  } catch (error) {
    const code = error?.code ?? null;
    if (code === 'EMBEDDING_TIMEOUT') {
      metrics.inc('vectorBackfillTimeouts');
    } else if (code === 'EMBEDDING_BUSY') {
      // 竞态下仍可能撞上刚起的推理；本批跳过，下一 tick 再试。
      metrics.inc('vectorEmbedBusy');
      return written;
    }
    metrics.inc('vectorEmbedFailures');
    platform.log('warn', '[dsh-companion] vector backfill failed', {
      code,
      reason: error?.message ?? String(error),
    });
  }
  return written;
}

/**
 * 命令层预算快照（/成本、/状态用）。
 * @param {object} state
 * @returns {object}
 */
/**
 * A1：今日 token 账本摘要（读库聚合，重启后不丢）。
 * @param {object} state
 * @returns {object|null}
 */
function tokenUsageSnapshot(state) {
  try {
    const store = state?.store;
    if (store === undefined || store === null || typeof store.aggregateTokenUsage !== 'function') {
      return null;
    }
    const dayKey = dayKeyOf(state.platform.now(), state.config?.timezone);
    return summarizeUsage(store.aggregateTokenUsage(dayKey));
  } catch {
    // 展示用旁路：失败就不显示这一行，不影响 /状态 其它内容。
    return null;
  }
}

function budgetInfo(state) {
  refreshBudget(state);
  const rssLimits = rssLimitsFromConfig(state.config).gib;
  const metricsSnapshot = typeof state.metrics?.snapshot === 'function'
    ? state.metrics.snapshot()
    : {};
  return {
    dailyTokens: state.budget.dailyTokens,
    dailyLimit: dailyLimitFromConfig(state.config),
    tripped: state.budgetTripped,
    rssLevel: state.rss.level,
    rssLevelCode: state.rss.code,
    rssMB: state.rss.rssMB,
    rssLimits: {
      warnGiB: rssLimits.warn,
      stopGiB: rssLimits.stop_dispatch,
      mainOnlyGiB: rssLimits.main_only,
    },
    vector: {
      enabled: state.embedder !== null && state.embedder !== undefined,
      dim: state.embedder === null ? state.config.vector.dim : state.embedder.dim,
      embedder: state.embedder?.id ?? null,
      backfilled: state.vectorBackfilled,
      lastHits: state.lastVectorHits,
      backfillTimeouts: metricsSnapshot.vectorBackfillTimeouts ?? 0,
      embedBusy: metricsSnapshot.vectorEmbedBusy ?? 0,
    },
  };
}

/**
 * M4：工具层闸门。stop_dispatch 停 task_run；main_only 额外停线程创建。
 * @param {object} state
 * @returns {{allowTask: boolean, allowThread: boolean, taskReason?: string, threadReason?: string}}
 */
function toolBudgetGate(state) {
  refreshBudget(state);
  const memoryBlocked = levelAtLeast(state.rss.level, 'stop_dispatch');
  const mainOnly = levelAtLeast(state.rss.level, 'main_only');
  return {
    allowTask: !state.budgetTripped && !memoryBlocked,
    allowThread: !mainOnly,
    taskReason: state.budgetTripped ? BUDGET_REASONS.daily : BUDGET_REASONS.memory,
    threadReason: BUDGET_REASONS.mainOnly,
  };
}

/**
 * M4：读一次 RSS 并更新档位/metrics。异常安全，绝不让内存保护中断调度。
 * @param {object} state
 * @returns {{level: string, code: number, rssBytes: number, rssMB: number}}
 */
function runRssCheck(state) {
  const previous = state.rss?.level ?? 'ok';
  const limits = rssLimitsFromConfig(state.config).bytes;
  let result;
  try {
    const source = state.rssReader === null ? { limits } : { rssReader: state.rssReader, limits };
    result = checkMemory(source);
  } catch (error) {
    state.platform.log('debug', '[dsh-companion] rss check failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return state.rss;
  }
  state.rss = {
    level: result.level,
    code: result.code,
    rssBytes: result.rssBytes,
    rssMB: result.rssMB,
    totalmemBytes: result.totalmemBytes,
    checkedAt: state.platform.now(),
  };
  state.metrics.observe('rssLevel', result.code);
  state.metrics.observe('rssUsedMB', result.rssMB);
  if (result.level !== previous) {
    if (levelAtLeast(result.level, 'stop_dispatch')) {
      state.platform.log('warn', '[dsh-companion] rss pressure degraded', {
        level: result.level,
        rssMB: result.rssMB,
      });
    } else if (result.level === 'ok') {
      state.platform.log('info', '[dsh-companion] rss pressure recovered', { rssMB: result.rssMB });
    }
  }
  return state.rss;
}

/**
 * 主动消息是否应暂停：熔断或 RSS ≥ stop_dispatch 时不再 flush/投递提醒。
 * @param {object} state
 * @returns {boolean}
 */
function proactiveBlocked(state) {
  refreshBudget(state);
  return state.budgetTripped === true || levelAtLeast(state.rss.level, 'stop_dispatch') || quotaPaused(state);
}

/**
 * A2（v0.4.13）：额度是否紧张。暂停只挡后台任务（闲聊、主动消息、回填、非 hard
 * 巩固）；主会话、hard 巩固与压缩不受影响——用户当面说的话永远优先。
 * @param {object} state
 * @returns {boolean}
 */
function quotaPaused(state) {
  if (state.quotaPausedUntil === null) return false;
  if (state.quotaPausedUntil * 1000 <= state.platform.now()) {
    state.quotaPausedUntil = null;
    return false;
  }
  return true;
}

/** M-1：额度紧张但快照没有 resetAt 时，隔多久重查一次（秒）。 */
const QUOTA_PAUSE_RETRY_SECONDS = 60;

/**
 * A2：按配置读一次额度快照（最多每 60s 一次）。读不到、过期、格式非法一律
 * 退回「不紧张」——闸门是降级装置，不能因为配额文件坏了反而卡住后台任务。
 * @param {object} state
 * @param {{force?: boolean}} [options]
 * @returns {object|null}
 */
function refreshQuota(state, { force = false } = {}) {
  const { platform, config } = state;
  const quota = config.quota;
  if (quota?.source !== 'file' || typeof quota.path !== 'string') return null;
  const nowMs = platform.now();
  if (!force && nowMs - state.quotaCheckedAt < 60_000) return state.quota;
  state.quotaCheckedAt = nowMs;
  const read = readQuotaFile({
    path: quota.path,
    nowMs,
    reserve: quota.reserve,
    timeZone: config.timezone,
  });
  if (read.ok !== true) {
    // 读不到/过期/非法：退回「不紧张」，只留一条可诊断的日志（不打正文）。
    platform.log('debug', '[dsh-companion] quota snapshot unavailable', {
      path: quota.path,
      reason: read.reason,
    });
    state.quota = null;
    if (read.reason !== 'file_missing') state.quotaPausedUntil = null;
    return null;
  }
  const { evaluation, line } = read;
  state.quota = { evaluation, line, checkedAt: nowMs };
  if (evaluation.paused === true) {
    // M-1：没有 resetAt 的紧张（例如只剩 5h 窗口没有重置时间）也要暂停，
    // 用一个短重查窗口，避免永久停摆，也避免每轮读盘。
    state.quotaPausedUntil = evaluation.resumeAt !== null
      ? evaluation.resumeAt
      : Math.floor(nowMs / 1000) + QUOTA_PAUSE_RETRY_SECONDS;
  } else {
    state.quotaPausedUntil = null;
  }
  return state.quota;
}

/**
 * A2：遇到 429 / 额度不足时退避到窗口 resetAt（没有 resetAt 就指数退避），
 * 不重试刷量。返回是否识别为额度类错误。
 * @param {object} state
 * @param {unknown} error
 * @returns {boolean}
 */
function noteQuota429(state, error) {
  if (!isQuotaError(error)) return false;
  const nowMs = state.platform.now();
  const next = backoffAfter429({
    now: nowMs,
    attempt: state.quotaBackoffAttempt ?? 0,
    resetAt: state.quota?.evaluation?.resumeAt ?? null,
  });
  state.quotaBackoffAttempt = next.attempt;
  state.quotaPausedUntil = Math.ceil(next.retryAt / 1000);
  state.platform.log('warn', '[dsh-companion] quota backoff engaged', {
    retryAt: next.retryAt,
    attempt: next.attempt,
  });
  return true;
}

/**
 * 巩固阶段：水位判断 → 模型草稿 → 单事务写库，成功才登记 pending_compact。
 * @param {object} state
 * @param {object} payload
 * @param {string} [scope] 当前会话作用域
 */
/**
 * 巩固阶段（M3）：pre-step 只做同步判断，登记 pendingConsolidation 后立即返回；
 * 真正的模型调用与写库由 setImmediate 排到 step 之后，单飞执行，失败只 warn。
 * @param {object} state
 * @param {object} payload
 * @param {string} [scope] 当前会话作用域
 */
/**
 * H1-B（v0.7.17）：历史回填执行层。
 *
 * 与正常巩固/压缩完全分离：
 * - 自己的 pending（`state.pendingBackfillByScope` + `schema_meta:compact_backfill:pending:<scope>`）；
 * - 自己的游标/日计数/压后底（H1-A `readBackfillState` 读的三个键，这里是唯一写入方）；
 * - 绝不调用 `rememberConsolidatedRegion` / `setWatermark` / `resetThresholdCooldown`：
 *   回填区间在水位之前，推进主水位会把已压缩文本重新算成「待巩固」（灾难）；
 * - 用户裁决方案 E：回填巩固行用 `kind="forget_flush"` + `trigger="backfill"`，
 *   借仓储现成的「不参与水位」语义桶——`src/memory/store.js:3933-3942` `getWatermark`
 *   明确排除 `kind <> "forget_flush"`，`src/state/pending-compact.js:203`
 *   `recoverPendingCompacts` 只认 `kind="nap"`。因此回填路径零水位锚、零 `retargetConsolidation`、
 *   零 `findConsolidation`、零 `setWatermark`、零 schema 变更：低 `upto_seq` 的回填行按构造
 *   就不可能把主水位带偏，也不会在重启后复活成一个正常 pending。
 */
const BACKFILL_PENDING_PREFIX = 'compact_backfill:pending:';
const BACKFILL_DONE_PREFIX = 'compact_backfill:done:';

/**
 * 读 pending 回填（内存 → schema_meta），Map 里存 null 表示「查过、没有」。
 * @param {object} state
 * @param {string} scope
 * @returns {object|null}
 */
function pendingBackfillOf(state, scope) {
  if (!(state.pendingBackfillByScope instanceof Map)) state.pendingBackfillByScope = new Map();
  if (state.pendingBackfillByScope.has(scope)) return state.pendingBackfillByScope.get(scope);
  let pending = null;
  try {
    const raw = state.store.getMeta(`${BACKFILL_PENDING_PREFIX}${scope}`);
    if (typeof raw === 'string' && raw.trim() !== '') {
      const parsed = JSON.parse(raw);
      const chunk = parsed?.chunk ?? null;
      if (chunk !== null && Number.isFinite(Number(chunk.endSeq))) {
        pending = {
          chunk: {
            startIdx: Math.max(0, Number(chunk.startIdx) || 0),
            endIdx: Math.max(0, Number(chunk.endIdx) || 0),
            startSeq: Number(chunk.startSeq),
            endSeq: Number(chunk.endSeq),
            tokens: Number(chunk.tokens) || 0,
            count: Number(chunk.count) || 0,
          },
          stage: parsed?.stage === 'ready' ? 'ready' : 'consolidating',
          // L4（v0.7.21）：选区时刻是 `schema_meta` JSON 里的可选字段（零 DDL）。
          // `Number.isFinite` 而不是 `Number(...)`：旧 pending 没有该字段时保持 undefined，
          // 压缩日志据此整条省略 `duration_ms`；也避免 `null` 被转成 0 算出天量耗时。
          ...(Number.isFinite(parsed?.selectedAtMs) ? { selectedAtMs: parsed.selectedAtMs } : {}),
          consolidationId: Number.isInteger(parsed?.consolidationId) ? parsed.consolidationId : null,
          nextSeq: Number.isFinite(Number(parsed?.nextSeq)) ? Number(parsed.nextSeq) : null,
          atWatermark: parsed?.atWatermark === true,
          // 快照不进 meta；恢复态（stage !== "ready" 且 snapshot === null）由 `maybeBackfill`
          // 用当前 surface 重建：先校验 chunk 的位置一致性（H1-A 按 seqs.indexOf 位置选区），
          // 一致才注入并重拉巩固，漂移/取不到快照则丢本批 + 清游标重扫。
          snapshot: null,
          transcript: [],
        };
      }
    }
  } catch {
    pending = null;
  }
  state.pendingBackfillByScope.set(scope, pending);
  return pending;
}

/**
 * 登记 pending 回填（内存 + schema_meta）。
 * @param {object} state
 * @param {string} scope
 * @param {object} pending
 */
function persistPendingBackfill(state, scope, pending) {
  if (!(state.pendingBackfillByScope instanceof Map)) state.pendingBackfillByScope = new Map();
  state.pendingBackfillByScope.set(scope, pending);
  try {
    const persisted = {
      chunk: pending.chunk,
      stage: pending.stage,
      consolidationId: pending.consolidationId ?? null,
      nextSeq: Number.isFinite(pending.nextSeq) ? pending.nextSeq : null,
      atWatermark: pending.atWatermark === true,
    };
    // L4（v0.7.21）：选区时刻随 pending 一起持久化（现有 JSON 的可选字段，零 DDL）。
    // 旧 pending 没有该字段 → 不写这个键，避免伪造 0/null 冒充已知时刻。
    if (Number.isFinite(pending.selectedAtMs)) persisted.selectedAtMs = pending.selectedAtMs;
    state.store.setMeta(`${BACKFILL_PENDING_PREFIX}${scope}`, JSON.stringify(persisted));
  } catch (error) {
    state.platform.log('warn', '[dsh-companion] backfill pending persist failed', {
      scope,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 清掉 pending 回填（内存 + schema_meta）。
 * @param {object} state
 * @param {string} scope
 */
function forgetPendingBackfill(state, scope) {
  if (!(state.pendingBackfillByScope instanceof Map)) state.pendingBackfillByScope = new Map();
  state.pendingBackfillByScope.set(scope, null);
  try {
    state.store.deleteMeta(`${BACKFILL_PENDING_PREFIX}${scope}`);
  } catch {
    // meta 写失败只影响重启恢复，不阻断主流程。
  }
}

/**
 * 「已回填到水位」哨兵：值是该水位 seq；主水位前进后自然失效。
 * @param {object} state
 * @param {string} scope
 * @returns {number|null}
 */
function backfillDoneAt(state, scope) {
  try {
    const raw = state.store.getMeta(`${BACKFILL_DONE_PREFIX}${scope}`);
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 今日批数（按配置时区的自然日重置）。
 * @param {object} state
 * @param {string} scope
 * @returns {{today: string, count: number}}
 */
function backfillDayState(state, scope) {
  const today = zonedDayKey(state.platform.now(), state.config.timezone);
  const stored = readBackfillState(state.store, scope);
  return { today, count: stored.todayDate === today ? stored.todayCount : 0 };
}

/**
 * 压缩成功后 +1（失败/中止不计数）。
 * @param {object} state
 * @param {string} scope
 */
function bumpBackfillDay(state, scope) {
  const { today, count } = backfillDayState(state, scope);
  try {
    state.store.setMeta(
      `${BACKFILL_META_PREFIX}day:${scope}`,
      JSON.stringify({ date: today, count: count + 1 }),
    );
  } catch {
    // 计数失败最多多跑几批，不阻断。
  }
}

/**
 * 压缩成功后推进游标：优先用「区间后第一条未压缩记录」的 seq；到水位则写哨兵。
 * @param {object} state
 * @param {string} scope
 * @param {object} pending
 */
function advanceBackfillCursor(state, scope, pending) {
  if (pending?.atWatermark === true) {
    try {
      state.store.deleteMeta(`${BACKFILL_META_PREFIX}cursor:${scope}`);
      state.store.setMeta(`${BACKFILL_DONE_PREFIX}${scope}`, String(watermarkOf(state, scope)));
    } catch {
      // 哨兵写失败：下一窗口按 surface 重新选区（区间已成摘要节点，会被跳过）。
    }
    return;
  }
  if (!Number.isFinite(pending?.nextSeq)) return;
  try {
    state.store.setMeta(`${BACKFILL_META_PREFIX}cursor:${scope}`, String(pending.nextSeq));
  } catch {
    // 游标写失败：下一窗口从 firstReplaceableIndex 重扫，最多重复一批。
  }
}

/**
 * 记录压后实测总 tokens（/状态「最近压后底」）。
 * @param {object} state
 * @param {string} scope
 * @param {object|null} snapshot
 */
function recordBackfillFloor(state, scope, snapshot) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  let total = 0;
  for (const node of nodes) total += Number(node?.tokens) || 0;
  try {
    state.store.setMeta(`${BACKFILL_META_PREFIX}floor:${scope}`, String(total));
  } catch {
    // 统计字段，写失败不影响回填。
  }
}

/**
 * 本块是否已经巩固过（崩溃窗重放检测）。
 *
 * 成功批写入的是 `kind='forget_flush', trigger='backfill'` 的 consolidations 行；
 * `insertConsolidation` 只会就地复用 failed/empty 行，written/compacted 同键会抛 UNIQUE。
 * 模型调用发生在写库之前，所以必须在调模型前先查一次，才能真正做到「不重跑模型」。
 * @param {object} store
 * @param {string} scope
 * @param {number} endSeq
 * @returns {string|null} 已存在的巩固行 id
 */
function backfillChunkConsolidated(store, scope, endSeq) {
  try {
    const row = store.db.prepare(
      "SELECT id FROM consolidations WHERE scope = ? AND kind = 'forget_flush' AND trigger = 'backfill'" +
        " AND upto_seq = ? AND status IN ('written', 'compacted', 'empty') ORDER BY started_at DESC LIMIT 1",
    ).get(scope, Number(endSeq));
    return row?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * 外来回填行探测：同一 (scope, upto_seq, kind) 键上是否存在 trigger 非 backfill 的行。
 * 唯一索引只看 (scope, upto_seq, kind)（`src/memory/store.js:410`），不看 trigger，
 * 所以外来 `forget_flush` 行会先占用该键、自家回填行随后 INSERT 必然撞 UNIQUE（两行不可能共存），
 * 这是下面碰撞处理的判据。只查 written/compacted/empty：failed 行会被 insertConsolidation
 * 就地 UPDATE 复用并改写 trigger，无需当作碰撞、语义无害。
 * @param {object} store
 * @param {string} scope
 * @param {number} endSeq
 * @returns {object|null}
 */
function backfillKeyCollision(store, scope, endSeq) {
  try {
    const row = store.db.prepare(
      "SELECT id, kind, status, trigger, started_at FROM consolidations" +
        " WHERE scope = ? AND kind = 'forget_flush' AND trigger <> 'backfill'" +
        " AND upto_seq = ? AND status IN ('written', 'compacted', 'empty')" +
        " ORDER BY started_at DESC LIMIT 1",
    ).get(scope, Number(endSeq));
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * 键碰撞处理体（L1 v0.7.18，预检臂与 UNIQUE catch 臂共用）：
 * 该批原文永久留底（不压缩、不删任何行），只清 pending 并推游标防空转。
 * actor 必须是 `src/memory/store.js:155` EVENT_ACTORS 里的合法枚举（scheduler = 插件后台审计）。
 * @param {object} state
 * @param {string} scope
 * @param {object} pending
 * @param {object} foreign
 */
function handleBackfillCollision(state, scope, pending, foreign) {
  const { platform, store } = state;
  const startSeq = Number(pending?.chunk?.startSeq) || null;
  const endSeq = Number(pending?.chunk?.endSeq) || null;
  platform.log('warn', '[dsh-companion] backfill key collision; foreign consolidation occupies the chunk', {
    scope,
    startSeq,
    endSeq,
    foreignTrigger: foreign?.trigger ?? null,
    foreignId: foreign?.id ?? null,
  });
  try {
    store.appendEvent({
      at: Math.floor(platform.now() / 1000),
      action: 'USED',
      table_name: 'consolidations',
      row_id: null,
      actor: 'scheduler',
      reason: 'backfill_key_collision',
      detail_json: {
        kind: 'backfill_key_collision',
        scope,
        startSeq,
        endSeq,
        foreignTrigger: foreign?.trigger ?? null,
        foreignKind: foreign?.kind ?? null,
        foreignStatus: foreign?.status ?? null,
        foreignId: foreign?.id ?? null,
      },
    });
  } catch {
    // 审计失败不阻断：碰撞仍要清 pending 并推游标。
  }
  forgetPendingBackfill(state, scope);
  advanceBackfillCursor(state, scope, pending);
}

/**
 * 把一批选区拼成巩固输入（`role: text` 逐条；注入块与缺失节点跳过）。
 * @param {{records?: object[]}|null|undefined} snapshot
 * @param {{startIdx: number, endIdx: number}} chunk
 * @returns {string}
 */
function backfillRegionText(snapshot, chunk) {
  const records = Array.isArray(snapshot?.records) ? snapshot.records : [];
  const from = Math.max(0, Number(chunk?.startIdx) || 0);
  const to = Math.min(records.length - 1, Number(chunk?.endIdx) || -1);
  const out = [];
  for (let index = from; index <= to; index += 1) {
    const record = records[index] ?? null;
    if (record === null || record.missing === true || isInjectedRecord(record)) continue;
    const text = typeof record.text === 'string' ? record.text : '';
    if (text === '') continue;
    out.push(`${record?.role ?? 'unknown'}: ${text}`);
  }
  return out.join('\n');
}

/**
 * 后台回填巩固（setImmediate 里跑，绝不 await 在 turn 路径上）。
 * @param {object} state
 * @param {string} scope
 * @param {object} pending
 * @returns {Promise<void>}
 */
async function runBackfillJob(state, scope, pending) {
  const { platform, store } = state;
  if (state.disposed) return;
  const snapshot = pending.snapshot ?? null;
  const regionText = backfillRegionText(snapshot, pending.chunk);
  // 崩溃窗重放：本块已巩固过（成功批 + pending meta 丢失）→ 直接进压缩相，不调模型。
  if (backfillChunkConsolidated(store, scope, pending.chunk.endSeq) !== null) {
    platform.log('info', '[dsh-companion] backfill chunk already consolidated; skipping model', {
      scope,
      startSeq: pending.chunk.startSeq,
      endSeq: pending.chunk.endSeq,
    });
    pending.consolidationId = null;
    pending.stage = 'ready';
    pending.snapshot = null;
    persistPendingBackfill(state, scope, pending);
    return;
  }
  // L1（v0.7.18）：自家预检在前（trigger=backfill 的崩溃窗重放走上面）；命中外来行说明该键
  // 已被别的 forget_flush 行占用，本批若继续跑必撞唯一索引 => 直接碰撞收尾，不调模型。
  const foreignCollision = backfillKeyCollision(store, scope, pending.chunk.endSeq);
  if (foreignCollision !== null) {
    handleBackfillCollision(state, scope, pending, foreignCollision);
    return;
  }
  try {
    const llm = await resolveConsolidationLlm(state);
    if (typeof llm !== 'function') {
      platform.log('warn', '[dsh-companion] backfill skipped: no model available', { scope });
      forgetPendingBackfill(state, scope);
      return;
    }
    const at = Math.floor(platform.now() / 1000);
    const result = await consolidate({
      store,
      scope,
      seqFrom: pending.chunk.startSeq,
      seqTo: pending.chunk.endSeq,
      regionText,
      // 注册时固化的转录快照；后台运行时只作选区缺失的兜底。
      transcript: Array.isArray(pending.transcript) && pending.transcript.length > 0
        ? pending.transcript
        : state.transcript,
      llm,
      now: at,
      clock: platform.now,
      // 用户裁决方案 E（v0.7.17 H1-B）：回填巩固行落在现成的「不参与水位」语义桶里。
      // `src/memory/store.js:3933-3942` getWatermark 明确 `kind <> 'forget_flush'`；
      // `src/state/pending-compact.js:203` recoverPendingCompacts 只认 kind='nap'，重启零复活；
      // 因此不需要批前写锚、也不需要批后 retarget（nap 行 retarget 到主水位会撞
      // `src/memory/store.js:410` 的 (scope, upto_seq, kind) 唯一索引）。
      kind: 'forget_flush',
      trigger: 'backfill',
      sessionId: scope,
      existingFactsLimit: state.config?.consolidate?.existingFactsLimit,
      dedupeSkip: state.config?.consolidate?.dedupeSkip,
      dedupeAsk: state.config?.consolidate?.dedupeAsk,
      maxProjectFacts: state.config?.consolidate?.maxProjectFacts,
      judge: (prompt) => judgeFactDuplicates(state, prompt),
      timeZone: state.config.timezone,
      // 水位前区间必须放行（这正是回填的目的）；forget_flush 在 consolidate.js:1198-1200 本就豁免。
      guardWatermark: false,
    });
    // 同块重放（成功批后压缩失败、pending meta 又丢失的崩溃窗）：整块已巩固过，
    // 直接进压缩相，不重跑模型、不推游标。`insertConsolidation` 对同键 written 行会抛
    // `src/memory/store.js:3853-3885` 的 UNIQUE（failed/empty 行则就地复用不抛）。
    pending.consolidationId = null;
    pending.stage = 'ready';
    pending.snapshot = null;
    persistPendingBackfill(state, scope, pending);
    platform.log('info', '[dsh-companion] backfill consolidation finished', {
      scope,
      startSeq: pending.chunk.startSeq,
      endSeq: pending.chunk.endSeq,
      skipped: result?.skipped === true,
      empty: result?.empty === true,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason.includes('UNIQUE constraint failed')) {
      // L1（v0.7.18）：先甄别撞键的是外来行还是自家行——外来行绝不能当「已巩固」进压缩相。
      const catchCollision = backfillKeyCollision(store, scope, pending.chunk.endSeq);
      if (catchCollision !== null) {
        handleBackfillCollision(state, scope, pending, catchCollision);
        return;
      }
      // 崩溃窗重放：本块在上一轮已成功巩固，只是压缩没跑完。直接转压缩相。
      platform.log('info', '[dsh-companion] backfill chunk already consolidated; skipping model', {
        scope,
        startSeq: pending.chunk.startSeq,
        endSeq: pending.chunk.endSeq,
      });
      pending.consolidationId = null;
      pending.stage = 'ready';
      pending.snapshot = null;
      persistPendingBackfill(state, scope, pending);
      return;
    }
    platform.log('warn', '[dsh-companion] backfill consolidation failed', {
      scope,
      message: reason,
    });
    // 失败丢弃本批：不清游标，下一窗口重选（同一区间会再试一次）。
    forgetPendingBackfill(state, scope);
  }
}

/**
 * 窗口 N+1：把上一窗口巩固好的区间交给宿主压缩，再收尾（游标/日计数/压后底）。
 * @param {object} state
 * @param {object} payload
 * @param {string} scope
 * @param {object} pending
 * @returns {Promise<boolean>} 是否完成了一次回填压缩
 */
async function runBackfillCompaction(state, payload, scope, pending) {
  const { platform } = state;
  if (!platform.capabilities?.compaction) return false;
  // H1（v0.7.20）：同样先裁再选区（理由见 maybeCompact）。裁剪把 chunk 端点的旧 seq
  // 换掉后，remapPrunedSeqs 会就地改写内存与 meta 里 chunk 的 startSeq/endSeq/nextSeq；
  // 这里重读一次 pending，保证选区与 compactRegion 用的是裁剪后的 seq 空间。
  pruneBeforeCompact(state, payload?.agent);
  const current = pendingBackfillOf(state, scope) ?? pending;
  const snapshot = await refreshSurface(state, payload);
  const seqs = Array.isArray(snapshot?.seqs) ? snapshot.seqs : [];
  const startIdx = seqs.indexOf(current.chunk.startSeq);
  const endIdx = seqs.indexOf(current.chunk.endSeq);
  if (startIdx < 0 || endIdx < startIdx) {
    platform.log('warn', '[dsh-companion] backfill region expired; dropping pending', {
      scope,
      startSeq: current.chunk.startSeq,
      endSeq: current.chunk.endSeq,
    });
    forgetPendingBackfill(state, scope);
    return false;
  }
  // H2（v0.7.22）：持久化 chunk 可能来自上一窗口/上次进程，不能再只凭端点还在
  // surface 就送宿主。用与 pending_compact 同一把尺（系统词 + 工具配平切口）在
  // 新快照上只收缩不扩张；收缩不出合法子区间就丢弃并由 maybeBackfill 重新选区。
  const aligned = alignPendingRegion(snapshot, startIdx, endIdx);
  const localAlignment = aligned === null
    ? { balanced: false, startIdx, endIdx }
    : {
      balanced: true,
      startIdx: aligned.startIdx,
      endIdx: aligned.endIdx,
      startSeq: seqs[aligned.startIdx],
      endSeq: seqs[aligned.endIdx],
    };
  if (aligned === null) {
    platform.log('warn', '[dsh-companion] backfill pending region has no balanced boundary; dropping and reselecting', {
      scope,
      startSeq: current.chunk.startSeq,
      endSeq: current.chunk.endSeq,
      localAlignment,
    });
    forgetPendingBackfill(state, scope);
    // 同一窗口内立即重新扫描/登记，不让持久化旧块的坏切口拖到下一轮。
    await maybeBackfill(state, payload, scope);
    return false;
  }
  const compactStart = seqs[aligned.startIdx];
  const compactEnd = seqs[aligned.endIdx];
  try {
    await platform.compactRegion(compactStart, compactEnd, payload?.agent);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const boundaryFailure = BOUNDARY_COMPACTION_FAILURE.test(message);
    // H2（v0.7.22）：确定性拒绝时日志必须同时留下「持久化 chunk 首尾」与
    // 「本地在新快照上的配平判定」，方便与宿主错误原文对照。
    platform.log('warn', '[dsh-companion] backfill compactRegion failed', {
      scope,
      chunkStartSeq: current.chunk.startSeq,
      chunkEndSeq: current.chunk.endSeq,
      startSeq: compactStart,
      endSeq: compactEnd,
      deterministic: DETERMINISTIC_COMPACTION_FAILURE.test(message),
      localAlignment,
      message,
    });
    if (boundaryFailure) {
      const health = surfaceHealthOf(state, scope);
      health.forceRebuildRequested = true;
      const refreshed = await rebuildSurfaceForScope(state, scope, payload?.agent?.session);
      if (refreshed !== null) health.forceRebuildRequested = false;
    }
    forgetPendingBackfill(state, scope);
    return false;
  }
  advanceBackfillCursor(state, scope, current);
  bumpBackfillDay(state, scope);
  const next = await refreshSurface(state, payload, null, { forceRebuild: true });
  recordBackfillFloor(state, scope, next);
  forgetPendingBackfill(state, scope);
  state.metrics?.inc?.('backfills');
  const compactedLog = {
    scope,
    startSeq: current.chunk.startSeq,
    endSeq: current.chunk.endSeq,
    tokens: current.chunk.tokens,
    atWatermark: current.atWatermark === true,
  };
  // L4（v0.7.21）：用户字面要求 `duration_ms`（不是既有日志常用的 durationMs），
  // 口径是「上一窗口选区 → 本窗口压缩完成」，不是 compactRegion 自身的调用耗时。
  // 旧 pending 没有 selectedAtMs：整条省略该字段，绝不伪造 0；时钟回拨夹到 0。
  if (Number.isFinite(current?.selectedAtMs)) {
    compactedLog.duration_ms = Math.max(0, Math.round(platform.now() - current.selectedAtMs));
  }
  platform.log('info', '[dsh-companion] backfill chunk compacted', compactedLog);
  return true;
}

/**
 * H1-B 入口：每个新 turn 的 pre-step 调一次。
 *
 * 两段式：本窗口只做「纯函数选区 + 登记 pending + setImmediate 后台巩固」；
 * 下一窗口再压缩。isNewTurn 路径只 await 纯函数部分，不 await 模型调用。
 * @param {object} state
 * @param {object} payload
 * @param {string} [scope]
 * @returns {Promise<void>}
 */
async function maybeBackfill(state, payload, scope = SCOPE) {
  const cfg = state.config?.compact?.backfill;
  // enabled=false 第一行短路：零 meta、零后台任务、零模型调用。
  if (cfg?.enabled !== true) return;
  const { platform, store } = state;
  // 同一窗口 maybeCompact 已经压过一次：宿主每 pre-step 窗口至多一次压缩。
  if (state.compactedThisTurn === true) {
    platform.log('debug', '[dsh-companion] backfill skipped: compaction already ran this turn', { scope });
    return;
  }
  const pending = pendingBackfillOf(state, scope);
  if (pending !== null) {
    if (pending.stage === 'ready') {
      await runBackfillCompaction(state, payload, scope, pending);
      return;
    }
    // M1（v0.7.17 复核）：恢复态重拉。崩溃窗横跨整个巩固 LLM 调用，插件重部署/崩溃
    // 后 meta 里留下 stage="consolidating"、snapshot=null 的 pending；若不重拉，该 scope
    // 的回填会永久停摆（此前这里直接 return）。内存里已有快照（同 turn 内 job 在跑）则不动。
    if (pending.snapshot === null || pending.snapshot === undefined) {
      const snapshot = state.surfaceSnapshotByScope?.get?.(scope) ?? state.surfaceSnapshot;
      if (snapshot !== null && snapshot !== undefined) {
        // 位置一致性：H1-A 用 `seqs.indexOf` 按位置比较水位（src/session/backfill.js:137-140），
        // 重启期间宿主若压缩过 surface，旧 startIdx/endIdx 会指向别的记录——那样切出来的
        // 正文会污染巩固结果。seq 一致才注入快照重拉，否则按漂移处理。
        const seqs = Array.isArray(snapshot.seqs) ? snapshot.seqs : [];
        const sameStart = Number(seqs[pending.chunk.startIdx]) === Number(pending.chunk.startSeq);
        const sameEnd = Number(seqs[pending.chunk.endIdx]) === Number(pending.chunk.endSeq);
        if (sameStart && sameEnd) {
          pending.snapshot = snapshot;
          persistPendingBackfill(state, scope, pending);
          setImmediate(() => {
            void runBackfillJob(state, scope, pending);
          });
          return;
        }
        platform.log('warn', '[dsh-companion] backfill recovered chunk drifted; dropping pending and rescanning', {
          scope,
          startIdx: pending.chunk.startIdx,
          endIdx: pending.chunk.endIdx,
          startSeq: pending.chunk.startSeq,
          endSeq: pending.chunk.endSeq,
          seqAtStart: seqs[pending.chunk.startIdx] ?? null,
          seqAtEnd: seqs[pending.chunk.endIdx] ?? null,
        });
      } else {
        platform.log('warn', '[dsh-companion] backfill recovered pending has no snapshot; dropping and rescanning', {
          scope,
        });
      }
      // 保守：丢本批 + 清游标，下轮从 firstReplaceableIndex 重扫（零事实污染）。
      forgetPendingBackfill(state, scope);
      try {
        store.deleteMeta(`${BACKFILL_META_PREFIX}cursor:${scope}`);
      } catch {
        // 清不掉也只是下轮再报一次。
      }
      return;
    }
    return;
  }
  const watermark = watermarkOf(state, scope);
  if (!(watermark > 0)) return;
  if (backfillDoneAt(state, scope) === watermark) return;
  const { count } = backfillDayState(state, scope);
  const maxPerDay = Number(cfg.maxPerDay);
  if (Number.isFinite(maxPerDay) && maxPerDay > 0 && count >= maxPerDay) {
    platform.log('debug', '[dsh-companion] backfill skipped: daily cap', { scope, count, maxPerDay });
    return;
  }
  const snapshot = state.surfaceSnapshotByScope.get(scope) ?? state.surfaceSnapshot;
  if (snapshot === null || snapshot === undefined) return;
  const stored = readBackfillState(store, scope);
  const plan = planBackfillChunks(snapshot, {
    watermarkSeq: watermark,
    cursorSeq: stored.cursorSeq,
    chunkTokens: cfg.chunkTokens,
  });
  if (plan.reason === 'stale-cursor') {
    // 游标被宿主压缩换掉：清游标，下一轮从 firstReplaceableIndex 重扫。
    platform.log('warn', '[dsh-companion] backfill cursor is stale; resetting', {
      scope,
      cursorSeq: stored.cursorSeq,
    });
    try {
      store.deleteMeta(`${BACKFILL_META_PREFIX}cursor:${scope}`);
    } catch {
      // 清不掉也只是下轮再报一次。
    }
    return;
  }
  if (plan.chunks.length === 0) return;
  const chunk = plan.chunks[0];
  const afterIdx = chunk.endIdx + 1;
  const afterRecord = Array.isArray(snapshot.records) ? snapshot.records[afterIdx] ?? null : null;
  const nextSeq = Number.isFinite(Number(afterRecord?.seq))
    ? Number(afterRecord.seq)
    : (Array.isArray(snapshot.seqs) && Number.isFinite(Number(snapshot.seqs[afterIdx]))
      ? Number(snapshot.seqs[afterIdx])
      : null);
  const entry = {
    chunk,
    stage: 'consolidating',
    consolidationId: null,
    nextSeq,
    atWatermark: afterIdx >= plan.watermarkIdx,
    // L4（v0.7.21）：真正选区发生在这里（不是 compactRegion 前的 startIdx/endIdx），
    // 记下此刻毫秒，等下一窗口压缩成功后据它算 duration_ms。
    selectedAtMs: platform.now(),
    snapshot,
    transcript: state.transcript.map((row) => ({ role: row.role, text: row.text })),
  };
  persistPendingBackfill(state, scope, entry);
  platform.log('info', '[dsh-companion] backfill chunk scheduled', {
    scope,
    startSeq: chunk.startSeq,
    endSeq: chunk.endSeq,
    tokens: chunk.tokens,
    count: chunk.count,
    atWatermark: entry.atWatermark,
  });
  setImmediate(() => {
    void runBackfillJob(state, scope, entry);
  });
}

function scheduleConsolidation(state, payload, scope = SCOPE) {
  if (state.disposed) return;
  const { platform, config } = state;
  const plan = planConsolidation({
    tokens: state.tokens,
    lastHumanAt: state.lastHumanAt,
    now: platform.now(),
    overCount: state.overCount,
    hardTokens: config.compactHardTokens,
    atTokens: config.compactAtTokens,
    idleMs: config.idleMs,
    // A6：压后水位（不可压底）与冷却；没有样本时 floorTokens=null 表示不设门槛。
    floorTokens: compactFloorOf(state, scope),
    minIncrementTokens: config.compact?.minIncrementTokens,
    cooldownTurns: config.compact?.cooldownTurns,
    // 没记录过（该 scope 还没压过）时视为冷却已满足，否则新会话要空等 N 轮。
    turnsSinceThreshold:
      thresholdTurnsOf(state, scope, config),
  });
  if (!plan.trigger) return;
  // A2：额度紧张只挡「非 hard」巩固；hard 是安全阀，压缩也不能等。
  refreshQuota(state);
  if (deferBackground({ paused: quotaPaused(state), trigger: plan.trigger })) {
    platform.log('debug', '[dsh-companion] consolidation deferred by quota', { trigger: plan.trigger });
    return;
  }
  if (state.transcript.length === 0) return;

  // V3-H1：召回注入块也会作为 user/message 出现在 surface 上；选区文本里
  // 清掉它，避免把注入块当用户发言巩固（seqs/nodes 不动，token 口径不变）。
  const snapshot = withoutRecallRecords(state.surfaceSnapshotByScope.get(scope) ?? state.surfaceSnapshot);
  // N1：登记时就把当前选区的文本与边界固定下来，后台任务执行时仍会按
  // 最新水位重算；只有边界完全一致才复用这份文本，避免选区漂移。
  const { region } = planRegion(snapshot, {
    afterSeq: ensureWatermark(state, scope, snapshot),
    budgetTokens: config.retainTokens,
  });
  state.pendingConsolidation = {
    scope,
    trigger: plan.trigger,
    sessionId: sessionIdOf(payload) ?? scope,
    // H1：窗口按 surface seq 算；快照在 pre-step 已刷新好，这里固定下来，
    // 避免后台任务运行时被下一轮 pre-step 的新快照覆盖。
    snapshot,
    // H1（v0.7.22）：索引不可信时可在后台任务内用同一 session 强制重建。
    session: payload?.agent?.session ?? null,
    // N1：surface 选区文本（含 role 标注），执行时交给 consolidate。
    regionText: region?.text ?? '',
    regionStartSeq: region?.startSeq ?? null,
    regionEndSeq: region?.endSeq ?? null,
    // 后台执行时当前转录可能已经换轮，固定一份供选区缺失时兜底。
    transcript: state.transcript.map((row) => ({ role: row.role, text: row.text })),
  };
  if (state.consolidationScheduled || state.consolidationInFlight) return;
  state.consolidationScheduled = true;
  setImmediate(() => {
    state.consolidationScheduled = false;
    void runConsolidationJob(state);
  });
}

/**
 * 后台巩固任务：单飞；完成后若有新登记则再排一次。
 * @param {object} state
 */
async function runConsolidationJob(state) {
  if (state.disposed || state.consolidationInFlight) return;
  const job = state.pendingConsolidation;
  state.pendingConsolidation = null;
  if (job === null) return;
  state.consolidationInFlight = true;
  try {
    await executeConsolidationJob(state, job);
  } catch (error) {
    state.lastConsolidationResult = {
      ok: false,
      scope: job.scope,
      trigger: job.trigger,
      message: error instanceof Error ? error.message : String(error),
    };
    state.platform.log('warn', '[dsh-companion] consolidation job failed', {
      scope: job.scope,
      trigger: job.trigger,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    state.consolidationInFlight = false;
    if (!state.disposed && state.pendingConsolidation !== null && !state.consolidationScheduled) {
      state.consolidationScheduled = true;
      setImmediate(() => {
        state.consolidationScheduled = false;
        void runConsolidationJob(state);
      });
    }
  }
}

/** C5-M2：跳过原因只在变化时告警，避免每 tick 刷屏。 */
function warnSkipOnce(state, reason, message, meta) {
  if (state.skipWarnReason === reason) return;
  state.skipWarnReason = reason;
  state.platform.log('warn', message, { reason, ...meta });
}

/**
 * H1（v0.7.22）：按当前快照选区，并在索引不可信时做受控的强制重建重试。
 *
 * - 连续 unbalanced-boundary 达阈值：每累计 N 次强制重建一次（job 带 session 时
 *   当轮就重试，恢复不用等下一轮）；
 * - 选区含 missing/incomplete：若本快照还没有强制重建过且有 session，则重建一次
 *   再选；仍不可信就本轮跳过、计数，绝不把不可信文本交给模型或压缩。
 *
 * @param {object} state
 * @param {{scope:string, snapshot:object|null, session?:object|null}} job
 * @returns {Promise<{snapshot:object|null, watermark:number, region:object|null, reason:string}>}
 */
async function selectConsolidationRegion(state, job) {
  let snapshot = withoutRecallRecords(job.snapshot);
  if (snapshot === null || snapshot === undefined) {
    return { snapshot: null, watermark: 0, region: null, reason: 'no-surface' };
  }
  let watermark = ensureWatermark(state, job.scope, snapshot);
  let plan = planRegion(snapshot, {
    afterSeq: watermark,
    budgetTokens: state.config.retainTokens,
  });
  let rebuiltSnapshot = false;
  noteSurfacePlanOutcome(state, job.scope, plan.reason);
  const session = job.session ?? null;
  if (plan.reason === 'unbalanced-boundary') {
    const rebuilt = await forceRebuildForRepeatedUnbalanced(state, job.scope, session);
    if (rebuilt !== null) {
      rebuiltSnapshot = true;
      snapshot = withoutRecallRecords(rebuilt);
      watermark = ensureWatermark(state, job.scope, snapshot);
      plan = planRegion(snapshot, {
        afterSeq: watermark,
        budgetTokens: state.config.retainTokens,
      });
      noteSurfacePlanOutcome(state, job.scope, plan.reason);
    }
  }
  const snapshotMissing = () => (Number(snapshot?.missing) || 0)
    + (Number(snapshot?.incomplete) || 0);
  // 快照里只要有 missing/incomplete，整张配平切口表都不可信（缺节点的
  // toolDelta 会按 0 计，可能把缺失点之后的合法切口也算错），所以不只检查
  // 选区内部：整张快照缺过就跳过并计数。planRegion 因此返回 null 时同样算。
  const untrusted = () => snapshotMissing() > 0;
  if (untrusted() && session !== null && snapshot?.rebuildAttempted !== true) {
    const rebuilt = await rebuildSurfaceForScope(state, job.scope, session);
    if (rebuilt !== null) {
      rebuiltSnapshot = true;
      snapshot = withoutRecallRecords(rebuilt);
      watermark = ensureWatermark(state, job.scope, snapshot);
      plan = planRegion(snapshot, {
        afterSeq: watermark,
        budgetTokens: state.config.retainTokens,
      });
      noteSurfacePlanOutcome(state, job.scope, plan.reason);
    }
  }
  if (untrusted()) {
    const health = surfaceHealthOf(state, job.scope);
    health.missingSkips += 1;
    state.metrics?.inc?.('surfaceMissingSkips');
    const missing = plan.region === null ? snapshotMissing() : plan.region.missing;
    const incomplete = plan.region === null ? 0 : (plan.region.incomplete ?? 0);
    warnSkipOnce(state, 'surface-incomplete', '[dsh-companion] consolidation skipped: surface text incomplete', {
      scope: job.scope,
      missing,
      incomplete,
      count: plan.region?.count ?? 0,
    });
    return {
      snapshot,
      watermark,
      region: null,
      reason: 'surface-incomplete',
      untrusted: true,
      rebuilt: rebuiltSnapshot,
    };
  }
  return { snapshot, watermark, region: plan.region, reason: plan.reason, rebuilt: rebuiltSnapshot };
}

/**
 * M1（v0.7.22）：选区里是否有真实 user/assistant 文本（与 compact 选区的
 * seqs/nodes 无关；只看 records 的 role/text，插件注入块不算）。
 * @param {object|null|undefined} snapshot
 * @param {{startIdx?:number, endIdx?:number}|null|undefined} region
 * @returns {boolean}
 */
function hasConsolidatableDialogue(snapshot, region) {
  const records = Array.isArray(snapshot?.records) ? snapshot.records : [];
  const start = Number(region?.startIdx);
  const end = Number(region?.endIdx);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return false;
  for (let index = start; index <= end && index < records.length; index += 1) {
    const record = records[index];
    if (record === null || typeof record !== 'object') continue;
    const role = typeof record.role === 'string' ? record.role.toLowerCase() : '';
    if (role !== 'user' && role !== 'assistant') continue;
    if (isInjectedRecord(record)) continue;
    if (typeof record.text === 'string' && record.text.trim() !== '') {
      // 复用 consolidate 的 lineHasUserOrAssistantText 口径：纯 `[tool call …]`
      // 占位行不算正文；同一条记录里还有自然语言时仍算正文。
      for (const line of record.text.split(/\r?\n/u)) {
        if (hasConsolidatableText({
          transcript: [{ role, text: line, sourceKind: record.sourceKind }],
        })) return true;
      }
    }
  }
  return false;
}

/**
 * C120-M1：选区太小就不登记 pending_compact。
 *
 * 0（或非法值）表示关闭闸门；token 数未知时按「够大」处理——宁可多登记一次
 * pending，也不要因为拿不到度量而丢掉本该压缩的区间。
 * @param {number|null} regionTokens
 * @param {number} minTokens  config.compactMinRegionTokens
 * @returns {boolean}
 */
function belowCompactMinRegion(regionTokens, minTokens) {
  const min = Number(minTokens);
  if (!Number.isFinite(min) || min <= 0) return false;
  const tokens = Number(regionTokens);
  if (!Number.isFinite(tokens)) return false;
  return tokens < min;
}

/**
 * 真正执行一次巩固：水位判断 → 模型草稿 → 单事务写库，成功才登记 pending_compact。
 * @param {object} state
 * @param {{scope:string, trigger:string, sessionId:string, snapshot:object|null,
 *   regionText?:string, regionStartSeq?:number|null, regionEndSeq?:number|null,
 *   transcript?:object[]}} job
 */
async function executeConsolidationJob(state, job) {
  const { store, platform, metrics, config } = state;
  // G0-9：巩固耗时从任务入口计到 consolidate() 返回/抛错（含选区与模型解析）。
  // 只观测，不设超时；无窗口/无模型等早退不算一次执行，不采样。
  const consolidationStartedMs = nowMs(platform.now);
  const retrying = typeof job.consolidationId === 'string' && job.consolidationId !== '';
  let startSeq;
  let endSeq;
  let regionText;
  // C120-M1：本步选区的 token 数。首次执行由 planRegion 给出；重试分支沿用
  // 首次登记时带下来的值（见下方 catch 里的 regionTokens），保证重试成功路径
  // 的闸门与首次一致。两者都没有（旧 retry job）时保持 null → 不拦。
  let regionTokens = null;
  if (retrying) {
    // t17：重试固定使用首次登记的区间，不再按已变化的 surface 重选，
    // 否则会与 failed 行的 (scope, upto_seq, kind) 不匹配。
    startSeq = Number(job.regionStartSeq);
    endSeq = Number(job.regionEndSeq);
    if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq)) {
      platform.log('warn', '[dsh-companion] consolidation retry has no region; dropping');
      state.consolidationRetry = null;
      return;
    }
    regionText = typeof job.regionText === 'string' && job.regionText !== '' ? job.regionText : null;
    // 交付项 C120-M1（阶段 2 补）：重试分支同样要知道区间大小，否则成功后会
    // 无条件登记 pending（旧实现 regionTokens 恒 null → 闸门恒不拦）。
    if (Number.isFinite(job.regionTokens)) regionTokens = Number(job.regionTokens);
    platform.log('info', '[dsh-companion] consolidation retry attempt', {
      attempt: job.attempts ?? 1,
      startSeq,
      endSeq,
    });
  } else {
    // V3-H1：登记时已过滤；重试/旧快照再兜一次（幂等）。
    const selected = await selectConsolidationRegion(state, job);
    const { region, reason } = selected;
    if (region === null) {
      if (reason !== 'surface-incomplete') {
        platform.log('debug', '[dsh-companion] consolidation window empty', {
          reason,
          watermark: selected.watermark,
          nodes: Array.isArray(selected.snapshot?.seqs) ? selected.snapshot.seqs.length : 0,
        });
      }
      return;
    }
    // N1：优先使用登记时固定的选区文本，但只有边界与本次重算完全一致时才复用；
    // 水位/选区漂移时以当步 region.text 为准，绝不把错位文本交给模型。
    // 本任务若在选区前强制重建过索引，旧快照上的固定文本可能同边界但正文已变，
    // 必须改用新快照的 region.text，不能复用登记时的 regionText。
    const sameRegion = selected.rebuilt !== true
      && job.regionStartSeq === region.startSeq
      && job.regionEndSeq === region.endSeq;
    startSeq = region.startSeq;
    endSeq = region.endSeq;
    regionTokens = region.tokens;
    regionText = sameRegion && typeof job.regionText === 'string' && job.regionText !== ''
      ? job.regionText
      : region.text;
  }
  const transcript = Array.isArray(job.transcript) ? job.transcript : state.transcript;

  const llm = await resolveConsolidationLlm(state);
  if (typeof llm !== 'function') {
    // C5-M2：跳过原因升到 warn，并按原因去重；/状态 的「无可用模型」不受影响。
    warnSkipOnce(state, 'no-llm', '[dsh-companion] consolidation skipped: no model available', {
      scope: job.scope,
    });
    return;
  }
  // 真正继续巩固即状态变化，下一次跳过可以再告警。
  state.skipWarnReason = null;

  const at = Math.floor(platform.now() / 1000);
  try {
    const result = await consolidate({
      store,
      scope: job.scope,
      seqFrom: startSeq,
      seqTo: endSeq,
      // N1：模型输入优先用 surface 选区，transcript 只在选区缺失时兜底。
      regionText,
      transcript,
      llm,
      now: at,
      // V7-L2：duration_ms 用平台毫秒时钟（测试注入的假时钟也可控）。
      clock: platform.now,
      trigger: job.trigger,
      sessionId: job.sessionId,
      // V70-M2：偏好/生活类候选上限（config.consolidate.existingFactsLimit）。
      existingFactsLimit: state.config?.consolidate?.existingFactsLimit,
      // L120-H1/H3：近似查重两档阈值 + project/knowledge 单次上限。
      dedupeSkip: state.config?.consolidate?.dedupeSkip,
      dedupeAsk: state.config?.consolidate?.dedupeAsk,
      maxProjectFacts: state.config?.consolidate?.maxProjectFacts,
      // 0.5–0.85 档的批量模型裁决（与巩固同一 purpose，不新开通道）。
      judge: (prompt) => judgeFactDuplicates(state, prompt),
      // L120-H2：day 粒度补 next_fire_at 时需要当地时区。
      timeZone: config.timezone,
      // 窗口已在 surface 层选好；水位推进允许跨过旧值。
      guardWatermark: false,
    });
    // G0-9：成功样本（含 skipped；耗时口径见函数入口注释）。采样/告警失败不影响主流程。
    recordTimingSample(state, 'consolidate', elapsedMs(platform.now, consolidationStartedMs), {
      ok: true,
      warnMs: config.timing?.consolidateWarnMs,
    });
    if (result?.skipped) {
      state.lastConsolidationResult = {
        ok: true,
        skipped: true,
        scope: job.scope,
        trigger: job.trigger,
        upto_seq: result.upto_seq,
      };
      return;
    }

    const consolidation = findConsolidation(store, job.scope, Number(result.upto_seq));
    // D21-M1（v0.7.10）：小区间不再直接丢弃——登记为「累积中」并落库，
    // 等相邻巩固区间把它凑到 compactMinRegionTokens 再压。v0.7.9 之前这里
    // 跳过登记但水位照推，该段永远不会被插件压缩。
    rememberConsolidatedRegion(state, {
      scope: job.scope,
      id: consolidation?.id ?? null,
      startSeq,
      endSeq,
      tokens: regionTokens,
    });
    // r2 M-1：pendingCompact 不保存 trigger，所以冷却归零必须在这里按 job.trigger 做，
    // 否则 recordCompactionFloor 里的 threshold 分支永远不可达，计数只增不减。
    if (job.trigger === 'threshold') resetThresholdCooldown(state, job.scope);
    setWatermark(state, job.scope, endSeq);
    clearWatermarkAnchor(state.store, job.scope);
    state.consolidationRetry = null;
    metrics.inc('consolidations');
    const sensitive = Number(result.sensitive) || 0;
    const notice = typeof result.notice === 'string' && result.notice !== '' ? result.notice : null;
    const empty = result.empty === true;
    state.lastConsolidationResult = {
      ok: true,
      empty,
      scope: job.scope,
      trigger: job.trigger,
      upto_seq: result.upto_seq,
      sensitive,
      notice,
    };
    if (empty) {
      // C120-M3：区间里没有用户/助手正文（只有注入或工具消息）——记 status='empty'，
      // 不算失败：游标已推进、区间允许压缩，只是没有可写的内容。
      platform.log('info', '[dsh-companion] consolidation empty: no user/assistant text in region', {
        scope: job.scope,
        upto_seq: result.upto_seq,
        trigger: job.trigger,
        start_seq: startSeq,
        end_seq: endSeq,
        tokens: regionTokens,
      });
    } else {
      platform.log(sensitive > 0 ? 'warn' : 'info', '[dsh-companion] consolidation written', {
        upto_seq: result.upto_seq,
        facts: result.facts ?? 0,
        sensitive,
        notice,
        trigger: job.trigger,
        start_seq: startSeq,
        end_seq: endSeq,
        // L1（v0.7.22）：耗时超 60s 时至少能从日志直接看区间 token 量。
        tokens: regionTokens,
      });
    }
    if (notice !== null) {
      // V7-M3：凭据类内容未落库，回执里给用户同一句建议。
      platform.log('info', '[dsh-companion] credential content skipped', {
        scope: job.scope,
        sensitive,
        notice,
      });
    }
  } catch (error) {
    const message = errorMessage(error);
    // G0-9：失败样本也记录耗时（只用于日志）；不影响下面的失败登记与重试。
    recordTimingSample(state, 'consolidate', elapsedMs(platform.now, consolidationStartedMs), {
      ok: false,
      warnMs: config.timing?.consolidateWarnMs,
    });
    metrics.inc('consolidationFailures');
    state.lastConsolidationResult = {
      ok: false,
      scope: job.scope,
      trigger: job.trigger,
      message,
    };
    platform.log('warn', '[dsh-companion] consolidation failed', {
      trigger: job.trigger,
      scope: job.scope,
      start_seq: startSeq,
      end_seq: endSeq,
      tokens: regionTokens,
      message,
    });
    // A2：额度类错误退避到窗口 resetAt，避免失败重试把额度刷得更干。
    noteQuota429(state, error);
    if (state.disposed) return;

    const attempts = Number(job.attempts ?? 0) + 1;
    let failedId = typeof job.consolidationId === 'string' ? job.consolidationId : null;
    try {
      failedId = recordFailedConsolidation(state, job, { startSeq, endSeq, at, message });
    } catch (recordError) {
      // 失败行写不进去时仍要保留原始错误与重试能力。
      platform.log('warn', '[dsh-companion] failed to record consolidation failure', {
        message: errorMessage(recordError),
      });
    }
    try {
      store.appendEvent({
        at,
        action: 'UPDATE',
        table_name: 'consolidations',
        row_id: failedId,
        actor: 'consolidator',
        reason: 'consolidation_failed',
        detail_json: { kind: 'consolidation_failure', trigger: job.trigger, message, attempts },
      });
    } catch {
      // 审计失败不覆盖原始错误。
    }

    const delay = retryDelayMs(attempts);
    if (!isCredentialError(error) && delay !== null && attempts <= MAX_CONSOLIDATION_RETRIES) {
      const nextAt = platform.now() + delay;
      state.consolidationRetry = {
        job: {
          ...job,
          consolidationId: failedId,
          attempts,
          regionStartSeq: startSeq,
          regionEndSeq: endSeq,
          regionText,
          // 交付项 C120-M1（阶段 2 补）：把首次选区的 token 数带进重试 job，
          // 否则重试成功路径的闸门拿到 null（恒 false）就会无条件登记 pending。
          regionTokens,
        },
        nextAt,
        scope: job.scope,
      };
      try {
        store.appendEvent({
          at,
          action: 'UPDATE',
          table_name: 'consolidations',
          row_id: failedId,
          actor: 'consolidator',
          reason: 'retry',
          detail_json: {
            kind: 'retry',
            trigger: job.trigger,
            attempts,
            nextRetryAt: Math.floor(nextAt / 1000),
            message,
            consolidationId: failedId,
          },
        });
      } catch {
        // 重试审计失败不影响重试本身。
      }
      platform.log('warn', '[dsh-companion] consolidation retry scheduled', {
        attempt: attempts,
        nextAt,
        delay,
      });
      return;
    }

    state.consolidationRetry = null;
    platform.log('error', '[dsh-companion] consolidation failed permanently', {
      attempts,
      credential: isCredentialError(error),
      message,
    });
    try {
      store.appendEvent({
        at,
        action: 'UPDATE',
        table_name: 'consolidations',
        row_id: failedId,
        actor: 'consolidator',
        reason: 'consolidation_failed_final',
        detail_json: {
          kind: 'consolidation_final',
          trigger: job.trigger,
          attempts,
          credential: isCredentialError(error),
          message,
        },
      });
    } catch {
      // 最终失败日志已可观测；审计失败不覆盖原始错误。
    }
  }
}

/**
 * t17：把一次巩固失败落成 consolidations 的 failed 行（重试复用同一行）。
 * @param {object} state
 * @param {object} job
 * @param {{startSeq:number, endSeq:number, at:number, message:string}} info
 * @returns {string|null}
 */
function recordFailedConsolidation(state, job, { startSeq, endSeq, at, message }) {
  const { store } = state;
  if (typeof job.consolidationId === 'string' && job.consolidationId !== '') {
    const existing = store.getConsolidation(job.consolidationId);
    if (existing && existing.status !== 'written' && existing.status !== 'compacted') {
      store.markConsolidated(existing.id, { status: 'failed', finishedAt: at, error: message });
      return existing.id;
    }
  }
  try {
    const row = store.insertConsolidation({
      scope: job.scope,
      session_id: job.sessionId ?? job.scope,
      kind: 'nap',
      trigger: job.trigger,
      upto_seq: endSeq,
      turn_from: startSeq,
      turn_to: endSeq,
      compaction_start_seq: startSeq,
      status: 'failed',
      error: message,
      started_at: at,
      finished_at: at,
    });
    return row?.id ?? null;
  } catch (insertError) {
    const existing = findConsolidation(store, job.scope, endSeq);
    // 并发/重叠巩固可能已把同一区间写成 written；不得为了记录失败而回退成功行。
    if (existing !== null && existing !== undefined
      && existing.status !== 'written' && existing.status !== 'compacted') {
      store.markConsolidated(existing.id, { status: 'failed', finishedAt: at, error: message });
      return existing.id;
    }
    throw insertError;
  }
}

/**
 * t17：idle 检查是否到了巩固重试时间；到点则把 job 放回待执行槽。
 * 有新巩固在排队/执行时延后，避免重试覆盖更新的窗口。
 * @param {object} state
 * @returns {boolean} 是否已排入执行
 */
function maybeRetryConsolidation(state) {
  const retry = state.consolidationRetry;
  if (retry === null || state.disposed) return false;
  if (state.consolidationInFlight || state.consolidationScheduled) return false;
  if (state.pendingConsolidation !== null) return false;
  if (state.platform.now() < retry.nextAt) return false;
  // 后续巩固可能已经推进水位覆盖旧区间；此时重试旧区间会把水位写回退。
  const retryEnd = Number(retry.job?.regionEndSeq);
  if (Number.isFinite(retryEnd) && watermarkOf(state, retry.scope) >= retryEnd) {
    state.consolidationRetry = null;
    state.platform.log('warn', '[dsh-companion] consolidation retry superseded; dropping', {
      scope: retry.scope,
      endSeq: retryEnd,
      watermark: watermarkOf(state, retry.scope),
    });
    return false;
  }
  state.consolidationRetry = null;
  state.pendingConsolidation = retry.job;
  state.consolidationScheduled = true;
  setImmediate(() => {
    state.consolidationScheduled = false;
    void runConsolidationJob(state);
  });
  return true;
}

/**
 * 两段式压缩：只在 open turn 内调用；终点 ≤ 巩固水位，成功后发布状态板。
 * @param {object} state
 * @param {object} payload
 * @param {string} [scope] 当前会话作用域
 */
/**
 * A6（v0.4.13）：读某 scope 的压缩底（压后实测水位）。首次访问时从 schema_meta
 * 持久化值恢复；顺手做一次启动自检——compactAtTokens 低于「底 + 增量门槛」时
 * 压缩在物理上不可能把水位降下来，提示用 calibrate 推导。
 * @param {object} state
 * @param {string} scope
 * @returns {number|null}
 */
function thresholdTurnsOf(state, scope, config) {
  const map = state.thresholdTurnsByScope;
  const fallback = config?.compact?.cooldownTurns ?? 3;
  if (map.has(scope)) return map.get(scope);
  let restored = fallback;
  try {
    const raw = state.store?.getMeta?.(`compact_threshold_turns:${scope}`);
    // getMeta 未命中返回 null，Number(null) 是 0——不能当成「刚压过」
    if (raw !== null && raw !== undefined && raw !== '') {
      const value = Number(raw);
      if (Number.isFinite(value) && value >= 0) restored = value;
    }
  } catch {
    // 读不到按「已满足冷却」处理，保持旧行为。
  }
  map.set(scope, restored);
  return restored;
}

/**
 * H1-A（v0.7.17）：`/记忆 回填` 的只读预演。
 *
 * 只读约束：只用缓存里的 surface 快照与 meta（`compact_backfill:*`），不写库、
 * 不推进游标、不改水位、不调模型。snapshot 还没建立时按空 surface 预演。
 *
 * @param {object} state
 * @param {object} store
 * @param {object} config
 * @param {string} scope
 * @returns {string}
 */
function buildBackfillPreview(state, store, config, scope) {
  const cfg = config.compact?.backfill ?? {};
  const snapshot = state.surfaceSnapshot ?? { seqs: [], nodes: [], records: [] };
  const status = readBackfillState(store, scope);
  let watermarkSeq = null;
  try {
    const raw = store.getWatermark(scope);
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) watermarkSeq = value;
  } catch {
    watermarkSeq = null;
  }
  const plan = planBackfillChunks(snapshot, {
    watermarkSeq,
    cursorSeq: status.cursorSeq,
    chunkTokens: cfg.chunkTokens,
  });
  const estimate = estimateBackfill({ snapshot, plan, chunkTokens: cfg.chunkTokens });
  return formatBackfillPreview({
    scope,
    enabled: cfg.enabled === true,
    chunkTokens: cfg.chunkTokens,
    maxPerDay: cfg.maxPerDay,
    watermarkSeq,
    status,
    plan,
    estimate,
  });
}

/**
 * H1-A（v0.7.17）：`/状态` 用的回填只读快照。
 * @param {object} state
 * @param {object} store
 * @param {object} config
 * @param {string} scope
 * @returns {object|undefined} 未配置 compact.backfill 时 undefined（命令层省行）
 */
function backfillStatusOf(state, store, config, scope) {
  // H1-A：只在用户显式配置 compact.backfill 时展示该行（旧配置 /状态 golden 不变）。
  if (config.compact?.backfillConfigured !== true) return undefined;
  const cfg = config.compact?.backfill;
  if (cfg === null || cfg === undefined || typeof cfg !== 'object') return undefined;
  const status = readBackfillState(store, scope);
  return {
    enabled: cfg.enabled === true,
    cursorSeq: status.cursorSeq,
    todayCount: status.todayCount,
    maxPerDay: cfg.maxPerDay,
    chunkTokens: cfg.chunkTokens,
    lastFloor: status.lastFloor,
  };
}

/**
 * L5（v0.7.18）：读今日查重裁决计数（`dedupe_judge:<scope>`，schema_meta）。
 * 只读；解析失败/没写过一律返回 undefined（命令层省行）。
 * 复核增量：`day` 不匹配（昨日计数尚未被今日写入覆盖）时同样返回 undefined——
 * 否则新一天第一次 `/状态` 会把昨天的数字当「今日」显示。
 * 计数由 `createTools` 的 ask 档 bump（src/runtime/tools.js），此处不写。
 *
 * @returns {{count: number, date: string}|undefined}
 */
function dedupeJudgeStatusOf(store, scope, day) {
  try {
    const raw = store.getMeta('dedupe_judge:' + scope);
    if (typeof raw !== 'string' || raw === '') return undefined;
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const count = Number(parsed.count);
    if (!Number.isFinite(count) || count <= 0) return undefined;
    const date = typeof parsed.date === 'string' ? parsed.date : '';
    if (typeof day === 'string' && day !== '' && date !== day) return undefined;
    return { count: Math.trunc(count), date };
  } catch {
    return undefined;
  }
}

function compactFloorOf(state, scope) {
  if (state.compactFloorByScope.has(scope)) return state.compactFloorByScope.get(scope);
  const { store, platform, config } = state;
  let floor = null;
  try {
    const raw = store.getMeta(`compact_floor:${scope}`);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) floor = parsed;
    }
  } catch (error) {
    platform.log('debug', '[dsh-companion] compact floor read failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
  state.compactFloorByScope.set(scope, floor);
  const minIncrement = config.compact?.minIncrementTokens ?? 4096;
  if (floor !== null && floor + minIncrement >= config.compactAtTokens) {
    platform.log('warn', '[dsh-companion] compactAtTokens is below the incompressible floor', {
      scope,
      floor,
      compactAtTokens: config.compactAtTokens,
      minIncrementTokens: minIncrement,
      hint: 'run scripts/calibrate to derive compactAtTokens from the real context window',
    });
  }
  return floor;
}

/**
 * A6：threshold 压缩成功后把该 scope 的冷却计数清零（内存 + schema_meta）。
 * 只影响 threshold 分支；hard/idle 不受冷却约束。
 * @param {object} state
 * @param {string} scope
 */
function resetThresholdCooldown(state, scope) {
  state.thresholdTurnsByScope.set(scope, 0);
  try {
    state.store.setMeta(`compact_threshold_turns:${scope}`, '0');
  } catch {
    // 计数只用于冷却，写失败不阻断压缩流程。
  }
}

/**
 * A6：压缩成功后记录实测水位。
 * 水位仍高于 compactAtTokens 时写一条 warn，/状态 也会标注——这是「压不动」的
 * 直接证据，比每轮都压一次更有用。
 * @param {object} state
 * @param {object} payload
 * @param {string} scope
 */
function recordCompactionFloor(state, payload, scope) {
  const { platform, store, config } = state;
  const measured = measureTokens(state, payload);
  if (measured !== null) {
    const floor = measured.tokensIn;
    state.compactFloorByScope.set(scope, floor);
    try {
      store.setMeta(`compact_floor:${scope}`, String(floor));
    } catch (error) {
      platform.log('debug', '[dsh-companion] compact floor write failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const target = config.compactAtTokens;
    const over = floor > target;
    state.compactFloorWarnByScope.set(scope, over ? { floor, target } : null);
    if (over) {
      platform.log('warn', '[dsh-companion] compacted but still above compactAtTokens', {
        scope,
        floor,
        target,
      });
    }
  }
}

/**
 * C120-H2：宿主判定「再试也不会成功」的压缩错误。命中即丢弃 pending，
 * 不再每 turn 重试（宿主原文见 D:\dsh\resources\app.asar\dsh\node_modules\
 * @deepseek-ai\dsh-compaction\src\tool-pairing.ts:52-60 的 `tool-pairing balance:`
 * 与 `... has no matching ... (corrupt surface)`，以及压缩后「不更小」的拒绝）。
 */
const BOUNDARY_COMPACTION_FAILURE = /balanced boundary|tool-pairing balance|corrupt surface|no matching tool-call|no matching session event/i;
const DETERMINISTIC_COMPACTION_FAILURE = /balanced boundary|not smaller|tool-pairing balance|corrupt surface|no matching tool-call|no matching session event/i;

/**
 * C120-H2：pending 区间在真正调用 compactRegion 之前，用与 planRegion 相同的两条
 * 规则再校验一次（旧 pending 是上一版代码登记的，可能落在不合法切口上）：
 *
 * 1. 起点跳过系统提示词（V7-M1 的 firstReplaceableIndex）；
 * 2. 起止都收缩到工具配对平衡的切口（C120-H1 的 alignRegionToToolPairing）。
 *
 * 只收缩不扩张，因此收缩后的区间仍是原 pending 区间的子集。
 * @param {{records?: Array<{toolDelta?: number, role?: string}>, nodes?: Array<object>|null}} snapshot
 * @param {number} startIdx
 * @param {number} endIdx
 * @returns {{startIdx: number, endIdx: number}|null} null = 无法落在合法切线上，调用方丢弃
 */
function alignPendingRegion(snapshot, startIdx, endIdx) {
  const records = Array.isArray(snapshot?.records) ? snapshot.records : null;
  if (records === null) return null;
  // H1（v0.7.22）：缺记录的节点没有可信 toolDelta，无法证明受影响的切口平衡；
  // 所有经过这里的压缩路径（normal pending / backfill）都不得拿缺失快照落刀。
  if (snapshot?.rebuildFailed === true || (Number(snapshot?.missing) || 0) > 0
    || (Number(snapshot?.incomplete) || 0) > 0) return null;
  const cuts = pairingCutsOf(snapshot);
  if (cuts === null) return null;
  let from = firstReplaceableIndex(snapshot, startIdx);
  let to = endIdx;
  if (from > to) return null;
  // 每轮至少收缩一个节点，因此最多 records.length + 1 轮必收敛（防御性兜底）。
  for (let guard = 0; guard <= records.length + 1; guard += 1) {
    const aligned = alignRegionToToolPairing(records, from, to, cuts);
    if (aligned === null) return null;
    const fenced = firstReplaceableIndex(snapshot, aligned.startIdx);
    if (fenced > aligned.endIdx) return null;
    if (fenced === from && aligned.endIdx === to) return { startIdx: from, endIdx: to };
    from = fenced;
    to = aligned.endIdx;
  }
  return null;
}

/**
 * T1（v0.7.19）：压缩前先让宿主 `toolResultPruner` 裁掉过长的工具输出。
 *
 * 为什么在插件侧调：宿主只在 `compaction-basic` 自己压缩时才裁
 * （`compaction-basic/lib/index.js:926` 用 `this.ctx.get("toolResultPruner")`），
 * 而插件走的是 `ctx.compaction.compactRegion`，不经过那一段，所以必须自己先裁。
 *
 * 契约要点（宿主 `tool-result-pruner`）：
 * - `pruneSession(session)` 返回 `{ pruned, charsRemoved }`；
 * - 内容不超过阈值时 `pruneContent` 返回 null（:93）→ **幂等**，重复调用不二次裁、
 *   不重复计数；无候选时 `pruned=[]`、`charsRemoved=0`、零副作用。
 * - 阈值沿用宿主默认（8192/4096/1024），插件不传参、不自行截断，也不改宿主配置。
 *
 * 服务缺失（未装/未启用）只 warn 一次并直接返回：不报错、不阻断压缩。
 * 审计与累计只在**真的裁到东西**时写，保证幂等调用不会重复计数。
 *
 * @param {object} state
 * @param {object|null|undefined} agent pre-step 的 agent 句柄（带 session）
 * @returns {void}
 */
function pruneBeforeCompact(state, agent) {
  if (state === null || typeof state !== 'object') return;
  const { platform, store } = state;
  if (platform === null || typeof platform !== 'object') return;

  let result;
  try {
    result = typeof platform.pruneToolResults === 'function'
      ? platform.pruneToolResults(agent)
      : undefined;
  } catch (error) {
    // 适配层契约是不抛；真抛了也不能让工具输出裁剪毁掉压缩。
    platform.log('warn', '[dsh-companion] toolResultPruner failed; continuing with compaction', {
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  if (result === null || result === undefined) {
    if (state.prunerMissingWarned !== true) {
      state.prunerMissingWarned = true;
      platform.log('warn', '[dsh-companion] toolResultPruner unavailable; skipping tool output pruning');
    }
    return;
  }

  const pruned = Array.isArray(result.pruned) ? result.pruned : [];
  if (pruned.length === 0) return;
  const charsRemovedRaw = Number(result.charsRemoved);
  const charsRemoved = Number.isFinite(charsRemovedRaw) && charsRemovedRaw > 0
    ? Math.trunc(charsRemovedRaw)
    : 0;
  const scope = typeof state.currentScope === 'string' && state.currentScope !== ''
    ? state.currentScope
    : SCOPE;

  // 审计：actor/action 只能用 store 的现有枚举（EVENT_ACTORS / EVENT_ACTIONS，
  // src/memory/store.js:147-155）；table_name 是自由文本，不做 DDL。
  try {
    store.appendEvent({
      action: 'USED',
      actor: 'scheduler',
      table_name: 'tool_prune',
      row_id: scope,
      reason: 'tool_result_prune',
      detail_json: JSON.stringify({
        kind: 'tool_result_prune',
        count: pruned.length,
        charsRemoved,
      }),
    });
  } catch (error) {
    platform.log('warn', '[dsh-companion] tool output prune audit failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  // 累计计数走 schema_meta（零 DDL）：用户要的是「累计 N 条 / M 字符」，不分日。
  try {
    const key = `prune_stats:${scope}`;
    withPruneStats(store, key, (previous) => ({
      count: previous.count + pruned.length,
      charsRemoved: previous.charsRemoved + charsRemoved,
    }));
  } catch (error) {
    platform.log('warn', '[dsh-companion] tool output prune stats update failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  // H1（v0.7.20）：宿主裁完 tools 输出后，surface 里的旧 seq 已被新 seq（追加在日志
  // 末尾）替换。插件持久化的 seq 锚点必须就地跟着搬，否则 `ensureWatermark` 会把它
  // 当成「外部压缩导致水位失效」而按 `replacement-lost` 前挪，整段旧内容被重复巩固。
  // 调用点（maybeCompact / runBackfillCompaction）的 refreshSurface 与选区都在
  // pruneBeforeCompact 返回之后，所以此刻搬完锚点即可让它们看到一致的新 seq 空间。
  remapPrunedSeqs(state, scope, pruned);
}

/**
 * H1（v0.7.20）：按 `pruned[].originalSeq → replacementSeq` 就地重映射本 scope 的
 * 所有**持久化 seq 锚点**（内存与库内都改）。
 *
 * 覆盖清单（v0.7.20 spec §2 H1.2）：
 *   1. 内存水位 `state.watermarkByScope` / `state.watermarkSeq`（经 `setWatermark`）；
 *   2. `watermark_anchor:<scope>`（`-1`/`0`/无效值不动）；
 *   3. `consolidations.upto_seq`（现有列，零 DDL；含 forget_flush 行——回填去重按它判重）；
 *   4. `pending_compact:<scope>`（内存 Map + meta）；
 *   5. `compact_backfill:pending:<scope>` 的 `chunk.startSeq/endSeq/nextSeq`
 *      （`startIdx/endIdx` 是位置索引，不动）；
 *   6. `compact_backfill:cursor:<scope>` 与 `compact_backfill:done:<scope>`；
 *   7. `state.prevSurfaceSeqsByScope`（`ensureWatermark` 的重锚依据）；
 *   8. `state.surfaceSnapshotByScope` / `state.surfaceSnapshot` 的 `seqs`。
 * 非 seq 的 meta（`compact_backfill:floor` / `compact_floor` / `compact_threshold_turns`
 * / `prune_stats` / `compact_backfill:day` …）一律不动。
 *
 * 每一步独立 try/catch 只 warn：锚点没搬全也不能让压缩本身失败。
 *
 * @param {object} state
 * @param {string} scope
 * @param {object[]} pruned 平台 `pruneToolResults` 返回的 `pruned[]`
 * @returns {void}
 */
function remapPrunedSeqs(state, scope, pruned) {
  if (state === null || typeof state !== 'object') return;
  const map = new Map();
  for (const row of Array.isArray(pruned) ? pruned : []) {
    const from = Number(row?.originalSeq);
    const to = Number(row?.replacementSeq);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to) continue;
    map.set(from, to);
  }
  // 空映射：零副作用（平台可能只裁了不落在任何锚点上的节点）。
  if (map.size === 0) return;
  const { platform, store } = state;
  const warn = (action, error) => {
    try {
      platform?.log?.('warn', '[dsh-companion] tool output prune seq remap failed', {
        scope,
        action,
        reason: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // 日志通道也坏了：不阻断压缩。
    }
  };

  // 1. 内存水位（<= 0 或非整数不动）。
  try {
    const current = state.watermarkByScope instanceof Map ? Number(state.watermarkByScope.get(scope)) : NaN;
    if (Number.isSafeInteger(current) && current > 0 && map.has(current)) {
      setWatermark(state, scope, map.get(current));
    }
  } catch (error) {
    warn('watermark', error);
  }

  // 2. 持久化水位锚点（-1 = 「已重锚到起点」哨兵，0 = 无水位，都不搬）。
  try {
    const anchor = readWatermarkAnchor(store, scope);
    if (Number.isSafeInteger(anchor) && anchor > 0 && map.has(anchor)) {
      writeWatermarkAnchor(store, scope, map.get(anchor));
    }
  } catch (error) {
    warn('watermark_anchor', error);
  }

  // 3. consolidations.upto_seq：水位来源，也是回填去重的键。只 UPDATE 现有列。
  try {
    const db = store?.db;
    if (db !== null && db !== undefined && typeof db.prepare === 'function') {
      const rows = db
        .prepare('SELECT id, upto_seq AS uptoSeq FROM consolidations WHERE scope = ?')
        .all(scope) ?? [];
      for (const row of rows) {
        const seq = Number(row.uptoSeq);
        if (!Number.isSafeInteger(seq) || !map.has(seq)) continue;
        try {
          store.retargetConsolidation(row.id, { uptoSeq: map.get(seq) });
        } catch (error) {
          // (scope, upto_seq, kind) 唯一键冲突等：放弃这一行，不影响其它锚点。
          warn('consolidations.upto_seq', error);
        }
      }
    }
  } catch (error) {
    warn('consolidations', error);
  }

  // 4. pending_compact（内存 Map + meta）。setPendingCompact 会重建条目，先展开再写。
  try {
    const pending = state.pendingCompact instanceof Map
      ? peekPendingCompact(state.pendingCompact, scope)
      : null;
    if (pending !== null) {
      const startSeq = remapSeqValue(map, pending.startSeq);
      const endSeq = remapSeqValue(map, pending.endSeq);
      if (startSeq !== pending.startSeq || endSeq !== pending.endSeq) {
        const next = { ...pending, startSeq, endSeq };
        setPendingCompact(state.pendingCompact, next);
        persistPendingCompact(store, next);
      }
    }
  } catch (error) {
    warn('pending_compact', error);
  }

  // 5. 回填 pending：chunk 的两个端点 + 批内 nextSeq 游标（位置索引 startIdx/endIdx 不动）。
  try {
    const pending = pendingBackfillOf(state, scope);
    if (pending !== null && pending !== undefined && typeof pending === 'object') {
      let changed = false;
      const chunk = pending.chunk;
      if (chunk !== null && chunk !== undefined && typeof chunk === 'object') {
        const startSeq = remapSeqValue(map, chunk.startSeq);
        const endSeq = remapSeqValue(map, chunk.endSeq);
        if (startSeq !== chunk.startSeq || endSeq !== chunk.endSeq) {
          chunk.startSeq = startSeq;
          chunk.endSeq = endSeq;
          changed = true;
        }
      }
      const nextSeq = remapSeqValue(map, pending.nextSeq);
      if (nextSeq !== pending.nextSeq) {
        pending.nextSeq = nextSeq;
        changed = true;
      }
      if (changed) persistPendingBackfill(state, scope, pending);
    }
  } catch (error) {
    warn('compact_backfill:pending', error);
  }

  // 6. 回填游标与「已完成到某个水位」哨兵。
  for (const key of [`${BACKFILL_META_PREFIX}cursor:${scope}`, `${BACKFILL_META_PREFIX}done:${scope}`]) {
    try {
      const raw = store.getMeta(key);
      if (typeof raw !== 'string' || raw === '') continue;
      const seq = Number(raw);
      if (!Number.isSafeInteger(seq) || !map.has(seq)) continue;
      store.setMeta(key, String(map.get(seq)));
    } catch (error) {
      warn(key, error);
    }
  }

  // 7. 上一版 surface seq：`ensureWatermark` 的重锚依据，必须落在裁剪后的 seq 空间。
  try {
    if (state.prevSurfaceSeqsByScope instanceof Map) {
      const prev = state.prevSurfaceSeqsByScope.get(scope);
      if (Array.isArray(prev) && prev.length > 0) {
        state.prevSurfaceSeqsByScope.set(scope, remapSeqList(map, prev));
      }
    }
  } catch (error) {
    warn('prevSurfaceSeqsByScope', error);
  }

  // 8. 两个 surface 快照的 seqs。records/nodes 仍是裁剪前的内容，但两个调用点都在
  //    本函数返回后立刻 refreshSurface 重建快照（不会拿混用的快照去选区）；这里只
  //    保证「上一版 surface」这个锚点不会把旧 seq 写回 prevSurfaceSeqsByScope。
  try {
    const scoped = state.surfaceSnapshotByScope instanceof Map
      ? state.surfaceSnapshotByScope.get(scope)
      : null;
    remapSnapshotSeqs(scoped, map);
    if (state.surfaceSnapshot !== scoped) remapSnapshotSeqs(state.surfaceSnapshot, map);
  } catch (error) {
    warn('surfaceSnapshot', error);
  }
}

/** seq 映射：不在表里（或不是整数）就原样返回。 */
function remapSeqValue(map, value) {
  const seq = Number(value);
  if (!Number.isSafeInteger(seq)) return value;
  return map.has(seq) ? map.get(seq) : value;
}

/** seq 列表映射（保序、保长度）。 */
function remapSeqList(map, list) {
  if (!Array.isArray(list)) return list;
  return list.map((value) => remapSeqValue(map, value));
}

/** 就地改写一个 surface 快照的 `seqs`（没有 seqs 的快照不动）。 */
function remapSnapshotSeqs(snapshot, map) {
  if (snapshot === null || typeof snapshot !== 'object') return;
  if (Array.isArray(snapshot.seqs) && snapshot.seqs.length > 0) {
    snapshot.seqs = remapSeqList(map, snapshot.seqs);
  }
}

/**
 * T1（v0.7.19）：读-改-写 `prune_stats:<scope>`（坏数据按 0 起算，不让统计拖垮压缩）。
 * @param {object} store
 * @param {string} key
 * @param {(previous: {count: number, charsRemoved: number}) => {count: number, charsRemoved: number}} next
 * @returns {void}
 */
function withPruneStats(store, key, next) {
  const raw = store.getMeta(key);
  let previous = { count: 0, charsRemoved: 0 };
  if (typeof raw === 'string' && raw !== '') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object') {
        const count = Number(parsed.count);
        const charsRemoved = Number(parsed.charsRemoved);
        previous = {
          count: Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0,
          charsRemoved: Number.isFinite(charsRemoved) && charsRemoved > 0 ? Math.trunc(charsRemoved) : 0,
        };
      }
    } catch {
      // 坏数据：从 0 起算。
    }
  }
  const merged = next(previous);
  store.setMeta(key, JSON.stringify({ count: merged.count, charsRemoved: merged.charsRemoved }));
}

/**
 * T1（v0.7.20）：主会话首个 pre-step 清一次工具输出存量（含水位之前的旧工具输出）。
 *
 * 只认 `scope=main` 的 agent：线程会话在各自 `pruneBeforeCompact`（压缩前）照常裁，
 * 不该被启动存量裁剪提前动 surface。`state.pruneBootstrapDone` **只跑一次**；线程 scope
 * 既不动缓存也不置位，等主会话首个 pre-step 再兜底。
 *
 * 已置 done 后再调用是纯空转（工具输出裁剪本身也幂等，这里是双保险）。
 *
 * @param {object} state
 * @returns {void}
 */
function maybeBootstrapPrune(state) {
  if (state === null || typeof state !== 'object') return;
  if (state.pruneBootstrapDone === true) return;
  // 线程 scope 的 pre-step 不触发存量裁剪（T1：只在主会话做）。
  if (state.currentScope !== SCOPE) return;
  const agent = state.lastAgent;
  if (agent === null || agent === undefined) return;
  // 先置位再裁：裁剪链路里的意外不该反复重试同一批内容。
  state.pruneBootstrapDone = true;
  pruneBeforeCompact(state, agent);
}

/**
 * T1（v0.7.19）：读工具输出裁剪累计计数（`prune_stats:<scope>`，schema_meta）。
 * 只读；没写过/解析失败/计数为 0 一律返回 undefined（命令层据此省行）。
 * 写入由 {@link pruneBeforeCompact} 累加，此处不写。
 *
 * @returns {{count: number, charsRemoved: number}|undefined}
 */
function pruneStatsOf(store, scope) {
  try {
    const raw = store.getMeta('prune_stats:' + scope);
    if (typeof raw !== 'string' || raw === '') return undefined;
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const count = Number(parsed.count);
    if (!Number.isFinite(count) || count <= 0) return undefined;
    const charsRemoved = Number(parsed.charsRemoved);
    return {
      count: Math.trunc(count),
      charsRemoved: Number.isFinite(charsRemoved) && charsRemoved > 0 ? Math.trunc(charsRemoved) : 0,
    };
  } catch {
    return undefined;
  }
}

async function maybeCompact(state, payload, scope = SCOPE) {
  const { platform, store, config } = state;
  let pending = peekPendingCompact(state.pendingCompact, scope);
  if (pending === null) return;
  // D21-M1（v0.7.10）：多个小区间合并而成的 pending 还在累积——先不压，
  // 等累计到 compactMinRegionTokens（合并发生在 rememberConsolidatedRegion）。
  // 必须同时看 tokens：只判 accumulating 会被旧库里没有 tokens 字段的 pending 绕过。
  const minRegionTokens = Number(config.compactMinRegionTokens) || 0;
  if (pending.accumulating === true && (Number(pending.tokens) || 0) < minRegionTokens) {
    platform.log('debug', '[dsh-companion] pending compaction accumulating; waiting for adjacent region', {
      scope,
      startSeq: pending.startSeq,
      endSeq: pending.endSeq,
      tokens: pending.tokens,
      min: config.compactMinRegionTokens,
    });
    return;
  }
  if (!platform.capabilities.compaction) {
    platform.log('debug', '[dsh-companion] compaction unavailable; keeping pending_compact');
    return;
  }

  // H1（v0.7.20）：裁剪必须在 refreshSurface 与选区**之前**。宿主 `pruneSession` 用
  // surfaceOp replace 把超阈值 tool/result 换成新 seq，原 seq 就此离开 surface；而
  // 宿主 `validateSurfaceRegion` 要求两端点都在 surface，否则抛 not found。先选后裁
  // 时终点常落在 tool/result 上 → 压缩失败 → 下个窗口走「区间过期」丢弃，已巩固区间
  // 永不再压缩。宿主自己的顺序也是先裁再选区。
  // pruneBeforeCompact 内部会调用 remapPrunedSeqs，把本 scope 的 seq 锚点（含 pending
  // 区间端点）就地重映射；所以此处必须重读 pending：旧对象还拿着已被替换掉的旧 seq。
  pruneBeforeCompact(state, payload?.agent);
  pending = peekPendingCompact(state.pendingCompact, scope) ?? pending;

  const snapshot = await refreshSurface(state, payload);
  if (snapshot === null) return;
  const seqs = snapshot.seqs;
  let startIdx = seqs.indexOf(pending.startSeq);
  const endIdx = seqs.indexOf(pending.endSeq);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    // 区间已不在当前 surface（被别的压缩替换 / 会话切换）：丢弃，不重试旧 seq。
    platform.log('warn', '[dsh-companion] pending compaction region expired; dropping', {
      startSeq: pending.startSeq,
      endSeq: pending.endSeq,
      nodes: seqs.length,
    });
    forgetPendingCompact(state, scope);
    state.metrics.inc('compactionDrops');
    return;
  }

  // H1（v0.7.22）：配平字段/正文仍缺的快照整张不可信：本轮跳过并计数，保留
  // pending 等下一轮 forced rebuild，不丢弃也不把猜测的切口送给宿主。
  if ((Number(snapshot.missing) || 0) + (Number(snapshot.incomplete) || 0) > 0) {
    const health = surfaceHealthOf(state, scope);
    health.missingSkips += 1;
    state.metrics.inc('surfaceMissingSkips');
    warnSkipOnce(state, 'surface-incomplete', '[dsh-companion] compaction skipped: surface text incomplete', {
      scope,
      missing: Number(snapshot.missing) || 0,
      incomplete: Number(snapshot.incomplete) || 0,
      nodes: seqs.length,
    });
    return;
  }

  // V7-M1 + C120-H2：旧 pending 可能把起点记在 surface 节点 0（系统提示词）上，或
  // 落在工具调用/结果之间——宿主都会拒绝替换。所有 compactRegion 调用点都先做同一道
  // 收紧：跳过系统节点、收缩到工具配对平衡切口，区间为空就丢弃。
  const aligned = alignPendingRegion(snapshot, startIdx, endIdx);
  if (aligned === null) {
    platform.log('warn', '[dsh-companion] pending compaction region has no replaceable node or no balanced boundary; dropping', {
      startSeq: pending.startSeq,
      endSeq: pending.endSeq,
      nodes: seqs.length,
    });
    forgetPendingCompact(state, scope);
    state.metrics.inc('compactionDrops');
    return;
  }
  startIdx = aligned.startIdx;
  const stopIdx = aligned.endIdx;

  const start = seqs[startIdx];
  const end = seqs[stopIdx];
  // V7-L2：压缩耗时用平台毫秒时钟单独计时；事件时间戳仍是秒级。
  const startedMs = platform.now();
  try {
    await platform.compactRegion(start, end, payload?.agent);
    if (pending.id) {
      store.markConsolidated(pending.id, { status: 'compacted' });
    }
    state.metrics.inc('compactions');
    // H1-B（v0.7.17）：宿主每个 pre-step 窗口至多一次 compactRegion，回填让路。
    state.compactedThisTurn = true;
    // C120-H2/L1：成功后清掉连续失败与区间尝试计数（`/状态` 只显示未恢复的失败）。
    clearCompactionFailures(store, scope);
    clearCompactionAttempts(store, scope);

    // 压缩把区间替换成追加在日志末尾的节点（seq 最大），旧水位在新空间失效：
    // 重读 surface，水位记为「替换节点 / 位置水位」并在库内重写，保证自洽。
    const next = await refreshSurface(state, payload, null, { forceRebuild: true });
    const watermark = watermarkAfterCompact({
      newSeqs: next?.seqs ?? surfaceSeqs(payload?.agent?.session),
      oldSeqs: seqs,
      startIdx,
    });
    setWatermark(state, scope, watermark);
    if (pending.id) store.retargetConsolidation(pending.id, { uptoSeq: watermark });
    forgetPendingCompact(state, scope);
    clearWatermarkAnchor(state.store, scope);
    // A6：记录压后实测水位（持久化），并标注「压了还超目标」；threshold 触发后重置冷却。
    recordCompactionFloor(state, payload, scope);
    const revision = publishBoard(store, scope, 'compact');

    // V7-L2：压缩完成事件带毫秒耗时（detail.kind='compaction' 与巩固事件区分）。
    // 审计写失败不影响已成功的压缩。
    const durationMs = Math.max(0, Math.round(platform.now() - startedMs));
    // G0-9：压缩耗时口径 = compactRegion 调用 + 之后的重读 surface/写库/发布看板；
    // 只观测，不设超时（失败样本在 catch 里记录）。
    recordTimingSample(state, 'compact', durationMs, {
      ok: true,
      warnMs: config.timing?.compactWarnMs,
    });
    try {
      store.appendEvent({
        at: Math.floor(platform.now() / 1000),
        action: 'UPDATE',
        table_name: 'compactions',
        row_id: pending.id ?? null,
        actor: 'consolidator',
        reason: 'compaction',
        detail_json: {
          kind: 'compaction',
          start,
          end,
          watermark,
          duration_ms: durationMs,
        },
      });
    } catch (error) {
      platform.log('warn', '[dsh-companion] compaction event write failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }

    platform.log('info', '[dsh-companion] compacted and published state board', {
      start,
      end,
      watermark,
      revision,
      durationMs,
    });
  } catch (error) {
    state.metrics.inc('compactionFailures');
    // G0-9：失败样本也记录耗时（只用于日志），压缩仍保持 pending_compact、不中止。
    recordTimingSample(state, 'compact', elapsedMs(platform.now, startedMs), {
      ok: false,
      warnMs: config.timing?.compactWarnMs,
    });
    const message = error instanceof Error ? error.message : String(error);
    // H1（v0.7.22）：宿主明确判边界不合法/索引失配时，立刻在下一轮前强制重建
    // 一次（本 catch 内能拿到 session 就直接重建，失败则留给下一轮 pre-step）。
    if (BOUNDARY_COMPACTION_FAILURE.test(message)) {
      const health = surfaceHealthOf(state, scope);
      health.forceRebuildRequested = true;
      const refreshed = await rebuildSurfaceForScope(state, scope, payload?.agent?.session);
      if (refreshed !== null) health.forceRebuildRequested = false;
    }
    const deterministic = DETERMINISTIC_COMPACTION_FAILURE.test(message);
    const attempts = deterministic
      ? Math.max(1, readCompactionAttempts(store, scope, start, end))
      : recordCompactionAttempt(store, scope, start, end);
    const failures = recordCompactionFailure(store, scope, message);
    if (deterministic || attempts >= MAX_COMPACTION_RETRIES) {
      // C120-H2：确定性失败（边界不合法 / 压后不更小）与超过上限的非确定性失败，
      // 继续留 pending 只会在每个 turn 重复失败：丢弃并计数，交给下一轮巩固重新规划。
      forgetPendingCompact(state, scope);
      state.metrics.inc('compactionDrops');
      platform.log('warn', '[dsh-companion] compaction dropped after failure', {
        start,
        end,
        attempts,
        failures,
        deterministic,
        message,
      });
      return;
    }
    platform.log('warn', '[dsh-companion] compactRegion failed; keeping pending_compact', {
      start,
      end,
      attempts,
      failures,
      message,
    });
  }
}

/**
 * P3-c 情绪计算：读库 → 衰减/节律/安静时段 → 分类事件 → 落库 → 描述，把结果
 * 暂存到 state.emotionTextByScope，由 systemPrompt.context 在装配时读取；不再
 * 造 user 消息。同一 turn 只算一次。卡上 `emotion.enabled !== true` 时清空该
 * scope 的旧句并返回 null，不读也不写库，保证默认路径与接入前完全一致。
 *
 * 写入失败的 warn 口径与 injectRecall 一致：只记录，不影响本轮对话。
 *
 * @param {object} state
 * @param {object} payload
 * @param {unknown[]} messages
 * @param {string|null} turnKey
 * @param {string} [scope]
 * @returns {null}
 */
function injectEmotion(state, payload, messages, turnKey, scope = SCOPE) {
  if (state.card?.emotion?.enabled !== true) {
    state.emotionTextByScope?.delete(scope);
    return null;
  }

  const { platform, config, store } = state;
  const key = `emotion:${sessionIdOf(payload) ?? scope}:${turnKey ?? `step:${String(payload?.step ?? 'unknown')}`}`;
  if (state.turnSeen.has(key)) return null;
  if (isToolTail(messages)) {
    state.turnSeen.add(key);
    return null;
  }
  const text = lastUserText(messages);
  if (text === '') return null;
  // v0.6-E2：斜杠命令不判定（既不写事件、也不发模型请求）——命令不是对话内容。
  if (text.trimStart().startsWith('/')) {
    state.turnSeen.add(key);
    return null;
  }
  state.turnSeen.add(key);

  try {
    const now = platform.now();
    const parts = zonedParts(now, config.timezone);
    const quiet = isQuietAt(new Date(now), config);
    const llmMode = state.card?.emotion?.appraiser === 'llm';
    const borrowed = takeBorrowedAppraisal(state, scope, now);

    // v0.6-E2：llm 模式下 pre-step 只做「衰减 + 描述」，立刻返回不等模型；
    // 判定在后台进行，结果到达后由 applyClassifiedEvent 单独落库，下一轮生效。
    const result = runEmotionTurn({
      store,
      card: state.card,
      config,
      now,
      hour: parts.hour,
      minute: parts.minute,
      quiet,
      scope,
      text,
      skipEvent: llmMode,
      eventType: borrowed,
      note: llmMode ? undefined : 'rules',
    });
    state.emotionTextByScope?.set(scope, `${EMOTION_PROMPT_PREFIX}${result.line}`);
    if (llmMode) {
      submitAppraisal(state, {
        scope,
        text,
        lastReply: lastAssistantText(state.transcriptByScope?.get(scope) ?? []),
        now,
        hour: parts.hour,
        minute: parts.minute,
        quiet,
      });
    }
    return null;
  } catch (error) {
    platform.log('warn', '[dsh-companion] emotion injection failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}


/**
 * V60-M1：借出「上一次模型判定成功」的类型——只借 10 分钟内的，且借一次就清。
 * 不在 apply 回调里直接改 emotionTextByScope，避免和本轮装配竞态。
 *
 * @param {object} state
 * @param {string} scope
 * @param {number} now
 * @returns {string|undefined}
 */
function takeBorrowedAppraisal(state, scope, now) {
  const pending = state.lastAppraisalByScope?.get(scope);
  if (pending === undefined) return undefined;
  state.lastAppraisalByScope.delete(scope);
  return Number.isFinite(pending.at) && now - pending.at < BORROWED_APPRAISAL_TTL_MS
    ? pending.type
    : undefined;
}

/** 借用窗口：超过它就不再影响本轮描述（用户 m08225 的 V60-M1 口径）。 */
const BORROWED_APPRAISAL_TTL_MS = 10 * 60 * 1000;

/**
 * 判定模型路由：卡内显式 {provider, model} 优先，否则复用共识模型解析。
 * @param {object} state
 * @returns {Promise<{provider: string, model: string, source: string}|null>}
 */
async function resolveAppraiserRoute(state) {
  const configured = state.card?.emotion?.appraiseModel ?? null;
  if (configured !== null && typeof configured.provider === 'string' && typeof configured.model === 'string') {
    return { provider: configured.provider, model: configured.model, source: 'card' };
  }
  const route = await resolveLlmRoute(state);
  if (route === null || typeof route.provider !== 'string') return null;
  return route;
}

/**
 * 判定 token 计入每日预算（与 recordTurnUsage 同一本账，v0.6-E4）。
 *
 * V60-L1：优先用宿主的 usage；拿不到时按「system 正文 + user 正文 + 输出」的
 * 码点数 × 1.0 估算（中文约 1 码点 ≈ 0.6–1 token，除二会低估）。
 *
 * @param {object} state
 * @param {unknown[]} messages 实际发出去的消息
 * @param {string} replyText 模型返回的原文
 * @param {object|null} [usage] 宿主 `{type:"usage"}` chunk 的 `usage`
 */
function recordAppraisalUsage(state, messages, replyText, usage) {
  const estimate = appraisalUsageEstimate(messages, replyText, usage);
  if (!Number.isFinite(estimate) || estimate <= 0) return;
  recordTurnUsage(state.budget, estimate, {
    at: state.platform.now(),
    timezone: state.config.timezone,
  });
  refreshBudget(state);
}

/**
 * 判定用量估算：宿主 usage 优先，其次按码点 × 1.0。
 *
 * @param {unknown[]} messages
 * @param {string} replyText
 * @param {object|null} usage
 * @returns {number}
 */
function appraisalUsageEstimate(messages, replyText, usage) {
  const codepoints = (text) => (typeof text === 'string' ? [...text].length : 0);
  if (usage !== null && typeof usage === 'object') {
    if (Number.isFinite(usage.totalTokens)) return Math.ceil(usage.totalTokens);
    const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : null;
    const output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : null;
    if (input !== null || output !== null) return Math.ceil((input ?? 0) + (output ?? 0));
  }
  let inputChars = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const part of Array.isArray(message?.content) ? message.content : []) {
      if (typeof part?.text === 'string') inputChars += codepoints(part.text);
    }
  }
  return Math.ceil(inputChars + codepoints(replyText));
}

/**
 * 惰性创建判定队列（每 scope 至多 1 在途 + 1 排队）。
 * @param {object} state
 * @returns {object}
 */
function ensureAppraiserQueue(state) {
  if (state.appraiserQueue !== null) return state.appraiserQueue;
  const timeoutMs = state.card?.emotion?.appraiseTimeoutMs ?? 8000;
  state.appraiserQueue = createAppraisalQueue({
    timeoutMs,
    classifyRules: (text) => classifyRulesOnly(state, text),
    canCall: () => state.disposed !== true && state.budgetTripped !== true,
    now: () => state.platform.now(),
    log: (level, message, meta) => state.platform.log(level, message, meta),
    onSample: (sample) => {
      state.appraiserStats?.record?.(sample);
    },
    judge: async (item) => {
      const route = await resolveAppraiserRoute(state);
      if (route === null) throw new AppraisalError(APPRAISAL_ERRORS.nollm);
      const messages = buildAppraisalMessages({
        text: item.text,
        lastReply: item.lastReply,
        cardName: state.card?.name,
      });
      let usage = null;
      const raw = await state.platform.complete({
        provider: route.provider,
        model: route.model,
        messages,
        // H2L-L2：插件自己的模型调用用 companion-* 命名空间标记来源；不能复用
        // 'compaction'（宿主 llm-deepseek 会给它加压缩头）。
        purpose: 'companion-appraise',
        onUsage: (value) => {
          usage = value;
        },
      });
      recordAppraisalUsage(state, messages, raw, usage);
      // A1：判定器调用单列来源，不与主会话混淆。
      recordModelUsage(state, { source: 'appraise', scope: 'main', usage });
      return raw;
    },
    apply: async (item, verdict, source) => {
      // dispose 之后不再写库（store 可能已 close）。
      if (state.disposed) return;
      // E1：模型只给 0..1 的强度，物理力度沿用 0.5–1.5 的既有映射（0.5 + intensity），
      // 与强度来自规则时的 intensityFor 同一区间，物理参数不变。
      const intensity = Number.isFinite(verdict?.intensity)
        ? Math.min(1.5, Math.max(0.5, 0.5 + verdict.intensity))
        : undefined;
      const appliedAt = state.platform.now();
      const parts = zonedParts(appliedAt, state.config.timezone);
      const result = applyClassifiedEvent({
        store: state.store,
        card: state.card,
        scope: item.scope,
        classified: verdict,
        intensity,
        note: source,
        now: appliedAt,
        hour: parts.hour,
        minute: parts.minute,
        quiet: isQuietAt(new Date(appliedAt), state.config),
        // V60-M3：阈值只对 llm 来源生效；规则兜底仍用 0.5 的既有口径。
        minConfidence: source === 'llm' ? state.card?.emotion?.appraiseMinConfidence : undefined,
      });
      // V60-M1：只有真的推动了状态的事件才借给下一轮描述；零增量的模糊档不外借。
      const moved = result.event !== null
        && result.event.type !== 'none'
        && Object.values(result.event.deltas).some((value) => Math.abs(value) > 0);
      if (source === 'llm' && moved) {
        state.lastAppraisalByScope?.set(item.scope, { type: result.event.type, at: appliedAt });
      }
    },
  });
  return state.appraiserQueue;
}

/**
 * 规则兜底入口（复用 v0.5.2 分类器，不看卡名以外的上下文）。
 * @param {object} state
 * @param {string} text
 * @returns {{type: string, confidence: number}}
 */
function classifyRulesOnly(state, text) {
  return classifyEmotion(typeof text === 'string' ? text : '', { name: state.card?.name });
}

/**
 * 提交一次后台判定；队列不可用时静默放弃（本轮已按规则写入衰减）。
 * @param {object} state
 * @param {{scope: string, text: string, lastReply: string, now: number, hour: number, minute: number, quiet: boolean}} item
 */
function submitAppraisal(state, item) {
  if (state.disposed) return;
  try {
    ensureAppraiserQueue(state).submit(item);
  } catch (error) {
    state.platform.log('warn', '[dsh-companion] emotion appraise enqueue failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * V50-M3：systemPrompt.context provider。
 *
 * 宿主每次装配/请求前调用；子代理返回空串（宿主会过滤空 section），其它会话按
 * routeSession 解析 scope 后取 injectEmotion 暂存的最近一句。路由失败按主会话
 * 兜底并返回空串，provider 本身绝不抛错。
 *
 * @param {object} state
 * @param {{agent?: object}|null|undefined} context
 * @returns {string}
 */
function emotionContextText(state, context) {
  let identity;
  try {
    identity = routeSession(state, { agent: context?.agent });
  } catch (error) {
    state?.platform?.log?.('warn', '[dsh-companion] emotion context routing failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return '';
  }
  if (identity?.kind === 'subagent') return '';
  const scope = identity?.scope ?? SCOPE;
  const text = state?.emotionTextByScope?.get(scope) ?? '';
  // V50-L3：本轮真正会被投影出去的那句，记在内存里供 /状态 显示。
  if (text !== '') {
    recordEmotionText(state.assembly, text, typeof state?.platform?.now === 'function' ? state.platform.now() : null);
  }
  return text;
}

/**
 * 召回注入：经 assemble 做预算裁切，同一 turn 只注入一次；末条是工具结果时跳过。
 * @param {object} state
 * @param {object} payload
 * @param {unknown[]} messages
 * @param {string|null} turnKey
 * @param {string} [scope] 当前会话作用域
 * @returns {Promise<object|null>}
 */
/**
 * v0.7.7 阶段 5（T120-M2，依据设计 05 A5）：按会话作用域算召回可见范围。
 *
 * - 主会话（scope='main'）：facts 可见 main + 各活跃线程里 `source_kind='user_explicit'`
 *   的行（用户亲口的事实全线程可见；线程自己巩固出的 project/knowledge 留在线程）；
 *   episodes 只可见 main（线程情景原文不外泄）。
 * - 线程（scope='thread:<key>'）：facts 可见本线程 + main，但来自 main 的候选
 *   只放行身份偏好类（identity / preference）**或 `source_kind='user_explicit'`**
 *   （用户亲口的事实全线程可见）；episodes 只可见本线程。
 * - v0.7.19（T2）：主会话召回线程 facts 时只放 `source_kind='user_explicit'` 的行
 *   （`threadFactSourceKinds`）；线程里巩固/推断出来的事实留在本线程。
 * - 其它自定义 scope：保持单值行为。
 *
 * @param {Store} store
 * @param {string} scope
 * @returns {{factScopes: string[]|null, episodeScopes: string[]|null,
 *   attachedScopes: string[]|null, attachedKinds: string[]|null,
 *   threadScopes: string[]|null, threadFactSourceKinds: string[]|null}}
 */
export function recallScopes(store, scope) {
  const threadKeyOf = (value) => (typeof value === 'string' ? value.slice('thread:'.length) : '');
  if (scope === undefined || scope === null || scope === SCOPE) {
    let threadScopes = [];
    try {
      const rows = store.listThreads({ status: 'active', limit: 50 }) ?? [];
      threadScopes = rows
        .map((row) => (typeof row?.key === 'string' && row.key !== '' ? threadScope(row.key) : null))
        .filter((value) => value !== null);
    } catch {
      threadScopes = [];
    }
    return {
      factScopes: [...new Set([SCOPE, ...threadScopes])],
      episodeScopes: [SCOPE],
      attachedScopes: null,
      attachedKinds: null,
      threadScopes,
      threadFactSourceKinds: [...RECALL_THREAD_FACT_SOURCE_KINDS],
    };
  }
  const text = String(scope);
  if (text.startsWith('thread:') && threadKeyOf(text) !== '') {
    return {
      factScopes: [text, SCOPE],
      episodeScopes: [text],
      attachedScopes: [SCOPE],
      attachedKinds: [...RECALL_MAIN_THREAD_FACT_KINDS],
      threadScopes: null,
      // 线程必须能读本线程 scope 的全部 facts（含自己巩固出来的），不能限制。
      threadFactSourceKinds: null,
    };
  }
  return {
    factScopes: [text],
    episodeScopes: [text],
    attachedScopes: null,
    attachedKinds: null,
    threadScopes: null,
    threadFactSourceKinds: null,
  };
}

/**
 * M2（v0.7.22）：取本轮真正的用户查询，返回文本与消息稳定键。
 *
 * 跳过所有插件注入（source.kind 白名单 + 纯 IM 信封）；对同一消息内嵌的
 * `[相关记忆]…[/相关记忆]` 先整段剔除，再取最后一条仍有正文的 user 消息。
 * 这样即使上一轮召回被合进普通 user 消息，也不会再把召回文本当查询。
 * @param {unknown[]} messages
 * @returns {{text:string, key:string|null}|null}
 */
export function recallQueryOf(messages) {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue;
    if (isInjectedMessage(message)) continue;
    const pieces = [];
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          const stripped = stripImEnvelopes(block.text).text;
          if (stripped.trim() !== '') pieces.push(stripped);
        }
      }
    } else if (message.type === 'text' && typeof message.text === 'string') {
      const stripped = stripImEnvelopes(message.text).text;
      if (stripped.trim() !== '') pieces.push(stripped);
    }
    if (pieces.length === 0 && typeof message.text === 'string' && !Array.isArray(message.content)) {
      const stripped = stripImEnvelopes(message.text).text;
      if (stripped.trim() !== '') pieces.push(stripped);
    }
    if (pieces.length === 0) continue;
    const text = scrubRecallBlocks(pieces.join('\n')).trim();
    if (text === '') continue;
    if (
      text.startsWith(RECALL_MARKER)
      || text.startsWith(EMOTION_PROMPT_PREFIX)
      || text.startsWith(REMINDER_TEXT_PREFIX)
      || text.startsWith(REMINDER_TASK_PREFIX)
    ) continue;
    const key = typeof message.id === 'string' && message.id !== ''
      ? `id:${message.id}`
      : (typeof message.source?.rpcId === 'string' && message.source.rpcId !== ''
        ? `rpc:${message.source.rpcId}`
        : null);
    return { text, key };
  }
  return null;
}

async function injectRecall(state, payload, messages, turnKey, scope = SCOPE) {
  const { store, platform, metrics, config } = state;
  const key = `${sessionIdOf(payload) ?? scope}:${turnKey ?? `step:${String(payload?.step ?? 'unknown')}`}`;
  if (state.turnSeen.has(key)) return null;
  if (isToolTail(messages)) {
    state.turnSeen.add(key);
    return null;
  }
  const queryInfo = recallQueryOf(messages);
  if (!(state.recallQueryMessageIds instanceof Set)) state.recallQueryMessageIds = new Set();
  // M2（v0.7.22）：定时轮没有新的真实 user 消息时，messages 里只剩上一轮对话
  // （包括上一轮注入）。同一消息 id 已经当过一次召回查询 → 本轮不查，不把旧注入
  // 或旧用户话反复当新查询。
  if (queryInfo?.key !== null && queryInfo?.key !== undefined
    && state.recallQueryMessageIds.has(queryInfo.key)) {
    state.turnSeen.add(key);
    return null;
  }
  const query = (queryInfo?.text ?? lastUserText(messages)).slice(0, RECALL_QUERY_MAX_CHARS);

  // A7/V70-L2：排障开关。只记消息条数/信封条数/查询长度/来源 id，绝不记正文；
  // 放在 query 之后、任何 early return 之前，召回为空的回合也要有记录。
  if (process.env.DSH_COMPANION_MIRROR_DEBUG === '1') {
    const list = Array.isArray(messages) ? messages : [];
    const skippedNotices = list.filter((message) => isPluginNotice(message)).length;
    // V71-H1：合并消息里的信封是被「剥掉」而不是整条跳过，单独计数便于排障。
    let strippedEnvelopes = 0;
    for (const message of list) {
      if (message?.role !== 'user') continue;
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          strippedEnvelopes += stripImEnvelopes(block.text).stripped;
        }
      }
      if (typeof message.text === 'string') {
        strippedEnvelopes += stripImEnvelopes(message.text).stripped;
      }
    }
    const sourceRow = [...list].reverse().find(
      (message) => message?.role === 'user' && !isInjectedMessage(message),
    );
    platform.log('info', '[dsh-companion] mirror debug', {
      messages: list.length,
      skippedNotices,
      strippedEnvelopes,
      queryLength: query.length,
      querySourceId: sourceRow?.source?.rpcId ?? sourceRow?.id ?? null,
    });
  }

  if (query === '') return null;
  if (queryInfo?.key !== null && queryInfo?.key !== undefined) {
    state.recallQueryMessageIds.add(queryInfo.key);
    if (state.recallQueryMessageIds.size > 512) {
      state.recallQueryMessageIds.delete(state.recallQueryMessageIds.values().next().value);
    }
  }

  let recalled;
  try {
    // v0.7.7 阶段 5（T120-M2）：跨作用域召回范围（main ↔ 活跃线程）。
    const scopes = recallScopes(store, scope);
    recalled = await retrieveVectors(state, {
      store,
      query,
      scope,
      factScopes: scopes.factScopes,
      episodeScopes: scopes.episodeScopes,
      attachedScopes: scopes.attachedScopes,
      attachedKinds: scopes.attachedKinds,
      threadScopes: scopes.threadScopes,
      threadFactSourceKinds: scopes.threadFactSourceKinds,
      now: platform.now(),
      budgetTokens: RECALL_BUDGET_TOKENS,
      vector: vectorConfig(state),
      // L120-M4：闲聊轮里 project/knowledge（以及 work 领域情景）必须命中稀有
      // 锚点才注入。口径：本轮无工具调用，且用户这句话没有工程味信号
      // （代码块/路径/文件名/URL/连续拉丁字母 ≥4）；提到「LoRA」这类英文标识符
      // 的轮次不算闲聊，门不生效，照常召回。
      casualChat: !hasToolActivity(messages) && !looksTechnicalText(query),
    });
  } catch (error) {
    platform.log('warn', '[dsh-companion] recall injection failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    state.turnSeen.add(key);
    return null;
  }
  if (!Array.isArray(recalled?.items) || recalled.items.length === 0) {
    state.turnSeen.add(key);
    return null;
  }
  // V74-H1：稀有锚点放行条数（只记计数，不记正文）。
  // V75-H1：同时记 recallIntent——区分「没有回忆意图所以没开」与「开了但没放行」。
  if (process.env.DSH_COMPANION_MIRROR_DEBUG === '1') {
    platform.log('info', '[dsh-companion] recall gate', {
      rareAnchorPasses: Number.isInteger(recalled.rareAnchorPasses) ? recalled.rareAnchorPasses : 0,
      recallIntent: recalled.recallIntent === true,
      items: recalled.items.length,
    });
  }
  if (Number.isInteger(recalled.vectorHits)) state.lastVectorHits = recalled.vectorHits;

  // M2（v0.7.22）：短查询最多 5 条，且实际注入块（含标记/前缀）按码点 ≤1500 字。
  // 先限制条数，再逐条减到实际 assemble 渲染结果满足字数上限——不在截断后
  // 私自丢正文，剩余项按 relevance 顺序自然留下。
  const shortQuery = [...query].length < SHORT_RECALL_QUERY_CHARS;
  let recallItems = shortQuery ? recalled.items.slice(0, SHORT_RECALL_MAX_ITEMS) : recalled.items;
  let assembled;
  let injection = '';
  for (;;) {
    assembled = assemble({
      sections: [],
      boardText: '',
      recallItems,
      history: [],
      userInput: query,
      limits: {
        workingMemoryTokens: config.workingMemoryTokens,
        retainTokens: config.retainTokens,
        boardTokens: 0,
        recallTokens: RECALL_BUDGET_TOKENS,
        summaryTokens: 0,
      },
    });
    injection = extractRecallBlock(assembled?.messages);
    if (!shortQuery || [...injection].length <= SHORT_RECALL_MAX_CHARS || recallItems.length === 0) break;
    recallItems = recallItems.slice(0, -1);
  }
  if (assembled?.dropped?.recall > 0 || (assembled?.tokens?.recall ?? 0) > RECALL_BUDGET_TOKENS) {
    metrics.inc('overBudget');
  }
  const recalledView = recallItems === recalled.items ? recalled : { ...recalled, items: recallItems };
  metrics.inc('recalls', recallItems.length);
  state.turnSeen.add(key);

  if (injection === '') return null;
  recordRecalledFacts(state, recalledView, assembled, scope, platform.now());
  return { inject: [recallMessage(injection)] };
}

/**
 * 构造召回注入消息：**完整平台消息**，不是裸 ContentBlock（V3-H1）。
 *
 * 形状对齐平台自己的注入实现（`dsh-time-context/lib/index.js:215-246` 用
 * `createUserMessage({content, source:{kind, form:'snapshot', sections}})`）：
 * - `id`：平台消息必须带 id，缺了冷读会话会报 `lacks an identified message`
 *   （`dsh-session/lib/index.js:1200`）；这里用 `randomUUID()`，与
 *   `dsh-llm` 的 `createMessage` 同口径，不引入平台包（零新增依赖）。
 * - `role:'user'`：user/message 的类型↔角色映射固定，`dsh-session` 会校验。
 * - `content`：文本块数组（与平台内容块契约一致）。
 * - `source`：`kind=companion-recall` 供插件下游（转录/巩固）排除；
 *   `form`/`sections` 与 time-context 的 snapshot 注入同构，便于宿主识别。
 *
 * @param {string} text 渲染好的 `[相关记忆]` 块（含标题）
 * @returns {{id: string, role: 'user', content: object[], source: object}}
 */
function recallMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: RECALL_SOURCE_KIND,
      form: 'snapshot',
      sections: [{ name: 'recall', text }],
    },
  };
}

/**
 * 记录本轮真正进入注入块的 fact id（预算裁切丢掉的召回不算），
 * 以及注入时刻的 assistant 快照，供下一轮「用上」判定。
 * 同时把 full/gist 档的首次再需要写进 facts.first_reneed_*（W5）；写失败
 * 只告警，不影响本轮召回注入。
 *
 * v8/S-M1：首次样本会标记 `same_context`（observed_at 距注入 < 6h 或来源
 * episode 仍在当前 surface），统计口径排除；样本同时放进 state.lastRecallSamples。
 * v9/S2-M1：样本里的 at/tier 不再被后续注入沿用；「用上」时由 markUsedReneed
 * 按用上那一刻重算，recall 样本保持首次注入时的值作对照。
 * v0.4.2/L-4：全部注入 fact 的实际档位另记在 state.lastRecallTiers（index 档为
 * miss），供「用上」写 first_used_tier；index 档仍不写 recall 样本。
 *
 * @param {object} state
 * @param {{items: object[]}} recalled
 * @param {object} assembled
 * @param {string} [scope] 本轮注入所属的会话作用域
 * @param {number} [at] 注入时刻（毫秒），与 platform.now() 同口径
 */
/**
 * A8①（v0.4.13）：把本轮真正注入的 fact 记到库里（injected_count/unused_streak）。
 *
 * 抽成独立函数便于单测；store 缺 API 或写库失败都只 debug，不影响本轮。
 *
 * @param {object} state
 * @param {string[]} ids
 * @param {number} atSeconds
 * @returns {boolean} 是否写库成功
 */
export function noteInjectedFacts(state, ids, atSeconds) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  try {
    const result = state?.store?.bumpFactInjected?.(ids, atSeconds);
    return result !== undefined && result !== null;
  } catch (error) {
    state?.platform?.log?.('debug', '[dsh-companion] bumpFactInjected failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function recordRecalledFacts(state, recalled, assembled, scope = SCOPE, at = Date.now()) {
  const dropped = Array.isArray(assembled?.dropped?.recall) ? assembled.dropped.recall : [];
  const droppedIds = new Set(
    dropped
      .map((item) => (item !== null && typeof item === 'object' ? item.id : null))
      .filter((id) => typeof id === 'string'),
  );
  const atSeconds = Math.floor(Number(at) / 1000);
  const ids = [];
  const samples = new Map();
  const tiers = new Map();
  for (const item of recalled.items) {
    if (item === null || typeof item !== 'object') continue;
    if (item.kind !== 'fact' || typeof item.id !== 'string') continue;
    if (droppedIds.has(item.id)) continue;
    if (ids.includes(item.id)) continue;
    ids.push(item.id);
    // v0.4.2/L-4：记下本轮注入的实际档位（index 档也记 miss），供「用上」时
    // 写 first_used_tier；只有 full/gist 才继续写 recall 样本（markFirstReneed）。
    tiers.set(
      item.id,
      item.fidelity === 'full' ? 'clear' : item.fidelity === 'gist' ? 'ambiguous' : 'miss',
    );
    if (item.fidelity !== 'full' && item.fidelity !== 'gist') continue;
    const tier = item.fidelity === 'full' ? 'clear' : 'ambiguous';
    let fact = null;
    try {
      fact = state.store?.getFact?.(item.id) ?? null;
    } catch {
      fact = null;
    }
    // 每次注入都按本次时刻记录对照样本；是否同会话用 observed_at 口径
    // （L2-1）。第二次注入不改写 first_reneed_*（markFirstReneed 只在首次
    // 写入），但样本表里保留本次的 at/tier，供「用上」时取当前档位。
    const sample = {
      at: atSeconds,
      tier,
      sameContext: isSameContextSample({
        at: atSeconds,
        createdAt: factOriginTime(state, fact),
        sourceInSurface: sourceStillInSurface(state, scope, fact),
      }),
    };
    samples.set(item.id, sample);
    try {
      state.store?.markFirstReneed?.(item.id, {
        at: sample.at,
        tier: sample.tier,
        kind: 'recall',
        sameContext: sample.sameContext,
      });
    } catch (error) {
      state.platform?.log?.('warn', '[dsh-companion] mark first reneed failed', {
        id: item.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // A8①（v0.4.13）：把「本轮真正注入的 fact」写回库（之前只记内存）。
  noteInjectedFacts(state, ids, atSeconds);
  state.lastRecalledIds = ids;
  state.lastRecallSamples = samples;
  state.lastRecallTiers = tiers;
  state.lastRecallScope = scope;
  state.lastRecallAssistant = lastAssistantText(state.transcript);
  state.assistantCountAtRecall = countAssistantRows(state.transcript);
}

/**
 * 提取 assemble 渲染出的 `[相关记忆]` 块（含标题）。
 * @param {unknown[]} messages
 * @returns {string}
 */
function extractRecallBlock(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === null || typeof message !== 'object') continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue;
      const marker = block.text.indexOf(RECALL_MARKER);
      if (marker >= 0) return block.text.slice(marker).trim();
    }
  }
  return '';
}

/**
 * 这条 payload 消息是否是插件注入（召回块 / 中文命令提示，V3-H1 + V3-L3）。
 * 平台会把注入消息作为普通 user/message 回灌，下游不得当用户发言处理。
 * @param {unknown} message
 * @returns {boolean}
 */
function isInjectedMessage(message) {
  if (message === null || typeof message !== 'object') return false;
  const kind = message.source?.kind;
  return kind === RECALL_SOURCE_KIND
    || kind === TASK_RECEIPT_SOURCE_KIND
    || kind === SUBAGENT_SETTLED_SOURCE_KIND
    || kind === AGENT_MESSAGE_SOURCE_KIND
    || kind === EMOTION_SOURCE_KIND
    || kind === COMMAND_HINT_SOURCE_KIND
    || kind === PRIVACY_HINT_SOURCE_KIND
    || kind === RUNTIME_CONTEXT_SOURCE_KIND
    || kind === EXPIRED_SOURCE_KIND
    || isCompanionMessage(message)
    || isPluginNotice(message);
}

/**
 * A7（U13-H1）：这条消息是不是 IM 插件注入的信封（不是用户正文）。
 *
 * 判定顺序：先看 source（plugin: 前缀 + form:'notice'），再按正文兜底——正文里的
 * IM 信封全部剥掉后仍然为空，才算「只有信封」。信封里是渠道/会话元数据，不是用户说的话。
 * @param {unknown} message
 * @returns {boolean}
 */
function isPluginNotice(message) {
  if (message === null || typeof message !== 'object') return false;
  const source = message.source;
  if (source !== null && typeof source === 'object') {
    const kind = source.kind;
    if (typeof kind === 'string' && kind.startsWith(PLUGIN_NOTICE_SOURCE_PREFIX)
      && source.form === 'notice') return true;
  }
  // V72-H1：dsh-im 的 context-enhancement 会把信封拆成独立块，追加在正文块之前
  // （`[{text: 信封前缀}, ...原 content]`）。必须按整条消息判定：所有文本块都剥空、
  // 且至少剥掉一个信封，才算「只有信封」；任一文本块仍有正文就不是 notice。
  const pieces = [];
  for (const block of Array.isArray(message.content) ? message.content : []) {
    const text = typeof block === 'string' ? block : block?.type === 'text' ? block.text : null;
    if (typeof text === 'string') pieces.push(text);
  }
  if (typeof message.text === 'string') pieces.push(message.text);
  if (pieces.length === 0) return false;
  let stripped = 0;
  for (const piece of pieces) {
    const result = stripImEnvelopes(piece);
    stripped += result.stripped;
    if (result.text.trim() !== '') return false;
  }
  return stripped > 0;
}

/**
 * V71-H1：剥掉消息开头的 IM 信封，只留下用户正文。
 *
 * dsh-im 有两种形态：独立的 notice 消息（按 source 判定），以及把信封和正文塞进
 * 同一条 user 消息（`source.kind='user'`，正文以 `<dsh_im_source>{…}</dsh_im_source>`
 * 开头）。后者若按文本前缀整条丢弃，会把用户说的话一起扔掉；这里按同名闭合标签
 * 逐个剥离，开头是 `<dsh_im_` 却没有闭合标签时视为整段信封。正文中间出现的
 * `<dsh_im_` 保持原样。
 *
 * @param {unknown} raw
 * @returns {{ text: string, stripped: number }} stripped 为被剥掉的信封块数
 */
function stripImEnvelopes(raw) {
  if (typeof raw !== 'string') return { text: '', stripped: 0 };
  if (!raw.trimStart().startsWith(PLUGIN_NOTICE_TEXT_PREFIX)) return { text: raw, stripped: 0 };
  let rest = raw.trimStart();
  let stripped = 0;
  for (;;) {
    if (!rest.startsWith(PLUGIN_NOTICE_TEXT_PREFIX)) break;
    const match = IM_ENVELOPE_TAG_PATTERN.exec(rest);
    if (match === null || !match[1].startsWith('dsh_im_')) {
      return { text: '', stripped: stripped + 1 };
    }
    const close = `</${match[1]}>`;
    const end = rest.indexOf(close, match[0].length);
    if (end === -1) return { text: '', stripped: stripped + 1 };
    stripped += 1;
    rest = rest.slice(end + close.length).trimStart();
  }
  return { text: rest, stripped };
}

/**
 * C5-H1a：这条 payload 消息是否是本插件主动投递（提醒/任务/线程/主动消息）。
 *
 * 宿主把它们记成普通 `user/message`，source 是 `{kind:'user', rpcId}`。优先按
 * `source.rpcId` 的 `companion-` 前缀识别；拿不到 rpcId（或旧宿主/回放）时按
 * 正文的 `[提醒] ` 前缀兜底。
 *
 * @param {unknown} message
 * @returns {boolean}
 */
function isCompanionMessage(message) {
  if (message === null || typeof message !== 'object') return false;
  const rpcId = message.source?.rpcId;
  if (typeof rpcId === 'string' && rpcId.startsWith(COMPANION_RPC_PREFIX)) return true;
  const blocks = Array.isArray(message.content) ? message.content : [];
  for (const block of blocks) {
    const text = typeof block === 'string' ? block : block?.type === 'text' ? block.text : null;
    if (typeof text === 'string' && text.trimStart().startsWith(REMINDER_TEXT_PREFIX)) return true;
    // SA-B3（阶段 4）：子代理回执前缀同样是插件投递。
    if (typeof text === 'string' && text.trimStart().startsWith(REMINDER_TASK_PREFIX)) return true;
  }
  return false;
}

/**
 * C5-H1a：一条 surface 记录是否是本插件主动投递。
 * surface 记录只有 `{role, text, tokens}`（没有 source），按 role+正文前缀兜底。
 * @param {{role?: string, text?: string}|null|undefined} record
 * @returns {boolean}
 */
function isCompanionRecord(record) {
  if (record?.role !== 'user' || typeof record.text !== 'string') return false;
  const text = record.text.trimStart();
  return text.startsWith(REMINDER_TEXT_PREFIX) || text.startsWith(REMINDER_TASK_PREFIX);
}

/**
 * 一条 surface 记录是否是召回注入。
 * surface 记录只有 `{role, text, tokens}`（见 src/session/surface.js），
 * 没有 source，因此按 role+文本前缀兜底识别。
 * @param {{role?: string, text?: string}|null|undefined} record
 * @returns {boolean}
 */
function isRecallRecord(record) {
  if (record?.role !== 'user' || typeof record.text !== 'string') return false;
  const text = record.text.trimStart();
  return text.startsWith(RECALL_MARKER)
    || text.startsWith(EMOTION_PROMPT_PREFIX)
    || text.startsWith(COMMAND_HINT_TEXT_PREFIX)
    || text.startsWith(PRIVACY_HINT_TEXT_PREFIX);
}

/**
 * V4-L2：从任意文本里剔除完整的 `[相关记忆] … [/相关记忆]` 片段。
 *
 * 召回块本身会随会话保留到下一次压缩；平台压缩摘要可能把它复述进摘要节点，
 * 而摘要节点又在下一轮进入巩固窗口（source.kind 在 surface 层已丢失）。
 * 这里按成对标记整段删除，保留摘要里的普通对话内容。
 *
 * 标记不全（只有开头、没有结尾）时保持原文不动：宁可交给提示词规则，
 * 也不做「删除剩余全文」之类会误伤摘要后文的猜测。
 *
 * @param {string} text
 * @returns {string}
 */
function scrubRecallBlocks(text) {
  if (typeof text !== 'string' || !text.includes(RECALL_MARKER)) return text;
  let output = '';
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(RECALL_MARKER, cursor);
    if (start < 0) {
      output += text.slice(cursor);
      break;
    }
    const end = text.indexOf(RECALL_END_MARKER, start + RECALL_MARKER.length);
    if (end < 0) {
      // 没有结束标记：无法安全确定边界，保留原文。
      output += text.slice(cursor);
      break;
    }
    output += text.slice(cursor, start);
    cursor = end + RECALL_END_MARKER.length;
    if (text[cursor] === '\r') cursor += 1;
    if (text[cursor] === '\n') cursor += 1;
  }
  return output.replace(/[ \t]+$/u, '');
}

/**
 * 返回把召回注入记录文本清空的 surface 快照副本。
 *
 * 只清文本、不动 `seqs`/`nodes`：选区边界与 token 计量口径保持不变
 * （surface 仍按平台 `estimateMessage` 把注入消息计入 tokens/预算），
 * 只保证交给巩固模型的选区文本里不出现召回块，注入块不会被当成
 * 用户发言巩固进记忆。
 *
 * @param {{seqs: number[], nodes: object[], records: object[]}|null|undefined} snapshot
 * @returns {object|null|undefined}
 */
function withoutRecallRecords(snapshot) {
  const records = Array.isArray(snapshot?.records) ? snapshot.records : null;
  if (records === null) return snapshot;
  // V4-L2：摘要节点可能把召回块夹在正文中（不是以标记开头），这类记录也要剔除。
  // C5-H1a：插件主动投递（提醒）会以 user 文本留在 surface 里，同样清空。
  const needsScrub = records.some((record) => isRecallRecord(record)
    || isCompanionRecord(record)
    || (typeof record?.text === 'string' && record.text.includes(RECALL_MARKER)));
  if (!needsScrub) return snapshot;
  return {
    ...snapshot,
    records: records.map((record) => {
      if (isRecallRecord(record) || isCompanionRecord(record)) return { ...record, text: '' };
      if (typeof record?.text !== 'string') return record;
      const text = scrubRecallBlocks(record.text);
      return text === record.text ? record : { ...record, text };
    }),
  };
}

// ---------------------------------------------------------- 巩固模型接入

/** C5-H2：成功路由的复用窗口；否定结果不缓存，每次调用重新探测。 */
const LLM_ROUTE_TTL_MS = 5 * 60 * 1000;
/** C5-H2：「无可用模型」失败事件的写库节流，避免 /状态 轮询刷屏。 */
const LLM_NO_MODEL_RETRY_MS = 60 * 1000;

/**
 * 读取 `consolidation.model` 的显式选路；未配置返回 null。
 * @param {object} config
 * @returns {{provider: string, model: string}|null}
 */
function configuredLlmModel(config) {
  const configured = config?.consolidation?.model;
  if (configured === null || configured === undefined) return null;
  if (typeof configured?.provider !== 'string' || typeof configured?.model !== 'string') return null;
  return { provider: configured.provider, model: configured.model };
}

/**
 * llm 能力位是动态 getter：启动时服务尚未挂载、约 30 秒后才出现，因此每次调用都要重读。
 * @param {object} state
 * @returns {boolean}
 */
function llmCapability(state) {
  try {
    return state.platform?.capabilities?.llm === true;
  } catch {
    return false;
  }
}

/**
 * 记录一次成功路由（带版本与解析时间）；否定结果不写入。
 * @param {object} state
 * @param {{provider: string|null, model: string|null, source: 'config'|'runtime'}} route
 * @returns {object}
 */
function setLlmRoute(state, route) {
  const version = Number(state.llmRoute?.version ?? 0) + 1;
  state.llmRoute = Object.freeze({
    ...route,
    resolvedAt: state.platform.now(),
    version,
  });
  return state.llmRoute;
}

/**
 * V6-L3：llm provider/model 发现失败按原因只 warn 一次。
 *
 * 真机 web 宿主只展示 info 及以上，原 debug 日志看不到；但调度每 5 分钟重试
 * 一次解析，直接升 warn 会刷屏。这里按「providers」与「models:<providerId>」
 * 两类原因去重；对应发现成功时清掉该键，成功解析出路由后整体清空。
 *
 * @param {object} state
 * @param {string} reason
 * @param {string} message
 * @param {Record<string, unknown>} meta
 */
function warnLlmDiscoveryOnce(state, reason, message, meta) {
  if (!(state.llmDiscoveryWarnReasons instanceof Set)) {
    state.llmDiscoveryWarnReasons = new Set();
  }
  if (state.llmDiscoveryWarnReasons.has(reason)) return;
  state.llmDiscoveryWarnReasons.add(reason);
  state.platform.log('warn', message, { reason, ...meta });
}

/** V6-L3：成功解析出路由后清空发现失败的去重键，之后再失败可重新告警。 */
function clearLlmDiscoveryWarnings(state) {
  if (state.llmDiscoveryWarnReasons instanceof Set) {
    state.llmDiscoveryWarnReasons.clear();
  } else {
    state.llmDiscoveryWarnReasons = new Set();
  }
}

/** V6-L3：某一类发现成功后清掉对应去重键，之后再失败可重新告警。 */
function clearLlmDiscoveryReason(state, reason) {
  if (state.llmDiscoveryWarnReasons instanceof Set) {
    state.llmDiscoveryWarnReasons.delete(reason);
  }
}

/**
 * 解析实际可用的 provider/model：显式配置优先；否则遍历 providers，跳过模型列表为空的，
 * 取第一个有模型的 provider。失败/无模型一律返回 null（不缓存否定结果）。
 *
 * @param {object} state
 * @returns {Promise<{provider: string, model: string, source: string}|null>}
 */
async function resolveLlmRoute(state) {
  if (state.disposed) return null;
  const now = state.platform.now();
  if (!llmCapability(state)) {
    state.llmRouteProbed = true;
    state.llmRouteLastAttemptAt = now;
    return null;
  }

  const configured = configuredLlmModel(state.config);
  if (configured !== null) {
    state.llmRouteProbed = true;
    state.llmRouteLastAttemptAt = now;
    return setLlmRoute(state, { ...configured, source: 'config' });
  }

  const cached = state.llmRoute;
  if (cached?.source === 'runtime' && typeof cached.provider === 'string'
    && now - Number(cached.resolvedAt ?? 0) < LLM_ROUTE_TTL_MS) {
    state.llmRouteProbed = true;
    return cached;
  }

  if (state.llmRoutePromise !== null) return state.llmRoutePromise;
  state.llmRouteRefreshing = true;
  const pending = (async () => {
    let providers = [];
    try {
      providers = await state.platform.listProviders();
      // V6-L3：provider 发现恢复，之后再失败可以重新告警一次。
      clearLlmDiscoveryReason(state, 'providers');
    } catch (error) {
      warnLlmDiscoveryOnce(state, 'providers', '[dsh-companion] llm provider discovery failed', {
        message: errorMessage(error),
      });
    }
    for (const row of Array.isArray(providers) ? providers : []) {
      const providerId = typeof row?.id === 'string' && row.id !== '' ? row.id : null;
      if (providerId === null) continue;
      let models = [];
      try {
        models = await state.platform.listModels(providerId);
        clearLlmDiscoveryReason(state, `models:${providerId}`);
      } catch (error) {
        warnLlmDiscoveryOnce(
          state,
          `models:${providerId}`,
          '[dsh-companion] llm model discovery failed',
          {
            provider: providerId,
            message: errorMessage(error),
          },
        );
        continue;
      }
      const model = (Array.isArray(models) ? models : [])
        .find((entry) => typeof entry?.id === 'string' && entry.id !== '');
      if (!model) continue;
      const route = setLlmRoute(state, { provider: providerId, model: model.id, source: 'runtime' });
      clearLlmDiscoveryWarnings(state);
      return route;
    }
    if (state.llmRoute?.source === 'runtime') state.llmRoute = null;
    return null;
  })();
  state.llmRoutePromise = pending;
  try {
    return await pending;
  } finally {
    if (state.llmRoutePromise === pending) state.llmRoutePromise = null;
    state.llmRouteRefreshing = false;
    state.llmRouteProbed = true;
    state.llmRouteLastAttemptAt = state.platform.now();
  }
}

/**
 * C5-H2：无可用模型时写一条「巩固失败」审计，让 /状态 的「最近失败」可见。
 * 按 LLM_NO_MODEL_RETRY_MS 节流；不创建 consolidations 行。
 * @param {object} state
 * @param {number} [now]
 */
function reportNoModelFailure(state, now = state.platform.now()) {
  if (state.disposed) return;
  if (state.lastNoModelFailureAt !== null
    && now - Number(state.lastNoModelFailureAt) < LLM_NO_MODEL_RETRY_MS) {
    return;
  }
  state.lastNoModelFailureAt = now;
  try {
    state.store.appendEvent({
      at: Math.floor(now / 1000),
      action: 'UPDATE',
      table_name: 'consolidations',
      row_id: null,
      actor: 'consolidator',
      reason: 'consolidation_failed',
      detail_json: { kind: 'consolidation_no_model', message: '无可用模型' },
    });
  } catch {
    // 审计写失败不影响业务，也不覆盖状态展示。
  }
}

/**
 * 解析巩固模型：优先宿主注入（`ctx.companion.consolidationLlm`），其次走平台唯一模型路径
 * `ctx.llm.stream`。每次调用都重新确认能力与路由，晚注册的 llm 服务可以被下一次调用用上。
 * @param {object} state
 * @returns {Promise<Function|null>}
 */
async function resolveConsolidationLlm(state) {
  const hook = state.companion?.consolidationLlm;
  if (typeof hook === 'function') {
    state.llmRouteProbed = true;
    return async ({ scope, seqFrom, seqTo, regionText, textSource, transcript, existingFacts }) => hook({
      scope,
      seqFrom,
      seqTo,
      // N1：选区文本透传给宿主注入的模型；transcript 保留为兜底。
      regionText: regionText ?? '',
      textSource: textSource ?? (regionText ? 'region' : 'transcript'),
      transcript: Array.isArray(transcript) ? transcript : state.transcript,
      // A8③：同主题既有事实（供宿主模型自行拼 prompt 时使用）。
      existingFacts: Array.isArray(existingFacts) ? existingFacts : [],
    });
  }

  const route = await resolveLlmRoute(state);
  if (route === null || typeof route.provider !== 'string') {
    reportNoModelFailure(state);
    return null;
  }
  const { provider, model } = route;
  return async ({ scope, seqFrom, seqTo, regionText, transcript, existingFacts }) => {
    const prompt = buildConsolidationPrompt({
      scope,
      seqFrom,
      seqTo,
      regionText: regionText ?? '',
      transcript: Array.isArray(transcript) ? transcript : state.transcript,
      // A8③：把同主题既有事实交给模型，让它用 supersedes 指定整条改写。
      existingFacts: Array.isArray(existingFacts) ? existingFacts : [],
    });
    let usage = null;
    const text = await state.platform.complete({
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      // H2L-L2：巩固调用单独标记来源（companion-* 命名空间，不是 'compaction'）。
      purpose: 'companion-consolidate',
      onUsage: (value) => {
        usage = value;
      },
    });
    // A1：巩固调用单独入账（此前完全不计）。
    recordModelUsage(state, { source: 'consolidate', scope, usage });
    return parseDraftJson(text);
  };
}

/**
 * L120-H1：0.5–0.85 档的批量查重裁决。
 *
 * 与巩固共用一条模型通道（`purpose: 'companion-consolidate'`，见阶段 1 的
 * H2L-L2 接线），只换 prompt；返回解析后的 JSON，让 consolidate 自己读
 * `items[].verdict`。模型不可用或调用失败时抛错——上层按「该批全部按 new
 * 保守写入并计数」处理，不会吞掉整次巩固。
 *
 * @param {object} state
 * @param {string} prompt
 * @returns {Promise<object>}
 */
async function judgeFactDuplicates(state, prompt) {
  const route = await resolveLlmRoute(state);
  if (route === null || typeof route.provider !== 'string') {
    throw new Error('no llm route for fact dedupe judge');
  }
  let usage = null;
  const text = await state.platform.complete({
    provider: route.provider,
    model: route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    purpose: 'companion-consolidate',
    onUsage: (value) => {
      usage = value;
    },
  });
  // v0.7.21 M3：`consolidate-dedupe` 不在 `TOKEN_USAGE_SOURCES`（token_usage.source
  // 的 CHECK 枚举）里，旧写法每次查重裁决都被 store 拒绝、只留下 debug 的
  // 「token ledger write failed」——用量实际全部丢失。source 归到既有的
  // `consolidate`，用 request_id 区分是查重裁决这一路；scope 仍为 null
  // （judgeFactDuplicates 拿不到 scope，不为它改四处接线）。
  recordModelUsage(state, { source: 'consolidate', requestId: 'consolidate-dedupe', usage });
  return parseDraftJson(text);
}

/**
 * 解析模型返回的草稿 JSON；容忍 ```json 代码块包裹。
 * @param {string} text
 * @returns {object}
 */
function parseDraftJson(text) {
  const trimmed = String(text ?? '').trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/u.exec(trimmed);
  const body = fenced ? fenced[1].trim() : trimmed;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('consolidation draft is not a JSON object');
  }
  return JSON.parse(body.slice(start, end + 1));
}

// -------------------------------------------------------------- 深睡任务

/**
 * deep-sleep（03:00）MVP 子步（06 §4.3 的最小实现，已在代码与 CHANGELOG 注明）：
 * 1) 巩固：睡眠窗口内若还有未巩固的转录且模型可用，按 deep-sleep 触发写库；
 *    成功则登记 pending_compact，交给下一次 open turn 压缩；
 * 2) 遗忘降级：active 且非 pinned 的事实，超过 strength_days 未强化 → dormant；
 * 3) GC：清理 FTS 孤儿行（仅崩溃残留，正常 purge 会成对删除）；
 * 4) 状态板重渲染：把结果写进 staged（发布仍只在四个时机）；
 * 5) 审计：写一条 kind=deep 的 consolidations 与 memory_events（不改水位）。
 * 情景→语义的模型抽取需要更强的巩固模型，留给后续版本（MVP 只做规则子步）。
 * @param {object} state
 * @returns {Promise<{consolidated: object, dormant: number, gc: number}>}
 */
async function runDeepSleep(state) {
  const { store, platform, config } = state;
  // deep-sleep 是主会话的维护任务：使用 main 的转录视图，避免把线程会话串进来。
  activateScopeTranscript(state, SCOPE);
  const now = platform.now();
  const consolidated = await deepConsolidate(state);
  const dormant = decayFacts(state, now);
  // L120-M1：自动去重（同 kind 近似事实 → 模型判 same → supersede 旧条）。
  const dedupe = await governDedupeAuto(state, now);
  // L120-M3：提醒生命周期清理（只改状态，不推送；告知复用 expired-notice）。
  const remindersExpired = expireStaleReminders(state, now);
  const gc = gcFtsOrphans(state);
  const board = renderBoard({
    recent: store.listEpisodes({ scope: SCOPE, limit: 6 }),
    facts: store.listFacts({ scope: SCOPE, status: 'active', limit: 10 }),
    threads: store.listThreads({ status: 'active', limit: 10 }),
    reminders: store.listReminders({ scope: SCOPE, limit: 12 }),
    // V5-L2：提醒「重试中，下次 HH:MM」按 config.timezone 与本次巩固时刻渲染。
    now: Math.floor(now / 1000),
    timeZone: config.timezone,
  });
  stageBoard(store, SCOPE, board);

  const at = Math.floor(now / 1000);
  const day = zonedDayKey(now, config.timezone);
  // M1（v0.7.22）：旧实现无论 deepConsolidate 返回什么都写一条 status='written'
  // 的 kind=deep 标记行——12-05 的「日志 written:false、库里却有 cs_653bf604
  // deep upto 15291 status=written」正是这里写的（不是 consolidate() 写成功）。
  // 只有真的写出一段非空巩固才补这条 deep 审计标记；空区间/无模型/无窗口都不写。
  if (consolidated?.written === true && consolidated?.empty !== true) {
    try {
      store.insertConsolidation({
        scope: SCOPE,
        session_id: `deep:${day}`,
        // consolidations.kind 的 CHECK 只允许 nap/deep/forget_flush；
        // 日粒度记在 session_id 与审计 detail 里。
        kind: 'deep',
        trigger: 'deep-sleep',
        upto_seq: watermarkOf(state, SCOPE),
        status: 'written',
        started_at: at,
        finished_at: at,
      });
    } catch (error) {
      if (!/UNIQUE/iu.test(String(error?.message ?? error))) {
        platform.log('warn', '[dsh-companion] deep-sleep consolidation row failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  store.appendEvent({
    at,
    action: 'UPDATE',
    table_name: 'facts',
    actor: 'consolidator',
    reason: 'deep-sleep',
    detail_json: { day, dormant, gc, consolidated, board: 'staged', dedupe, remindersExpired },
  });
  platform.log('info', '[dsh-companion] deep-sleep done', {
    dormant,
    gc,
    consolidated,
    dedupeSuperseded: dedupe?.superseded ?? 0,
    remindersExpired,
  });
  return { consolidated, dormant, gc, dedupe, remindersExpired };
}

/**
 * 睡眠期巩固：只处理已产生但未巩固的转录；无模型时安静跳过。
 * @param {object} state
 * @returns {Promise<object>}
 */
async function deepConsolidate(state) {
  const { store, platform } = state;
  // D-3：deep-sleep 是「给主会话」的巩固，不能读 state.transcript（它属于最近一次
  // switchScope 解析出的会话；线程活跃时会被线程的转录覆盖，从而把线程内容写成主会话记忆）。
  // M1（v0.7.22）：进程重启后内存 transcriptByScope 为空，不再据此提前判空——真正的
  // 依据是 main 快照里水位之后是否存在 user/assistant 正文（见下方 planRegion）。
  const mainTranscript = state.transcriptByScope instanceof Map
    ? (state.transcriptByScope.get(SCOPE) ?? [])
    : (state.transcriptScope === SCOPE ? state.transcript : []);
  // 定时器没有 payload：用 main 最近一次 pre-step 的快照（无快照说明没跑过 agent）。
  let snapshot = state.surfaceSnapshotByScope.get(SCOPE)
    ?? (state.currentScope === SCOPE ? state.surfaceSnapshot : null);
  let surfaceSession = state.lastAgent?.session ?? null;
  if ((snapshot === null || snapshot === undefined || !(snapshot.seqs?.length > 0))
    && state.surface !== null) {
    // 「快照/会话日志」兜底：重启后若 main 已有 pre-step 缓存的 agent，或宿主能按
    // 已持久化的 main session id 找到活 agent，就现读一次 surface 再判，不依赖内存转录。
    let agent = state.lastAgent;
    if ((agent === null || agent === undefined) && typeof platform.agentBySessionId === 'function') {
      const mainId = currentMainSessionId(state);
      if (mainId !== null) agent = platform.agentBySessionId(mainId);
    }
    if (agent?.session !== null && agent?.session !== undefined) {
      surfaceSession = agent.session;
      snapshot = await rebuildSurfaceForScope(state, SCOPE, agent.session);
    }
  }
  if (snapshot === null || snapshot.seqs.length === 0) {
    return { written: false, reason: 'no-surface' };
  }
  const selected = await selectConsolidationRegion(state, {
    scope: SCOPE,
    snapshot,
    session: surfaceSession,
  });
  snapshot = selected.snapshot;
  const { region, reason } = selected;
  if (region === null) return { written: false, reason };
  // M1（v0.7.22）：以真实 user/assistant 正文为准；只有工具调用/注入块的区间
  // 返回 nothing-to-consolidate，不调用模型、不写假巩固行。
  if (!hasConsolidatableDialogue(snapshot, region)) {
    return { written: false, reason: 'nothing-to-consolidate' };
  }
  const llm = await resolveConsolidationLlm(state);
  if (typeof llm !== 'function') return { written: false, reason: 'no-llm' };
  try {
    const result = await consolidate({
      store,
      scope: SCOPE,
      seqFrom: region.startSeq,
      seqTo: region.endSeq,
      // 关键：把快照选区正文交给模型；只靠（重启后会为空的）内存转录会判空。
      regionText: region.text,
      transcript: mainTranscript,
      llm,
      now: Math.floor(platform.now() / 1000),
      // V7-L2：同一平台毫秒时钟计 duration_ms。
      clock: platform.now,
      trigger: 'deep-sleep',
      sessionId: SCOPE,
      existingFactsLimit: state.config?.consolidate?.existingFactsLimit,
      // L120-H1/H3：与 nap 路径同一套去重与降量参数。
      dedupeSkip: state.config?.consolidate?.dedupeSkip,
      dedupeAsk: state.config?.consolidate?.dedupeAsk,
      maxProjectFacts: state.config?.consolidate?.maxProjectFacts,
      judge: (prompt) => judgeFactDuplicates(state, prompt),
      // L120-H2：day 粒度的当地 09:00 依赖 config.timezone。
      timeZone: state.config?.timezone,
      guardWatermark: false,
    });
    if (result?.skipped) return { written: false, reason: 'skipped' };
    const row = findConsolidation(store, SCOPE, Number(result.upto_seq));
    // D21-M1（v0.7.10）：与 nap 路径同一套累积逻辑（小区间也登记，凑够再压）。
    rememberConsolidatedRegion(state, {
      scope: SCOPE,
      id: row?.id ?? null,
      startSeq: region.startSeq,
      endSeq: region.endSeq,
      tokens: region.tokens,
    });
    setWatermark(state, SCOPE, region.endSeq);
    clearWatermarkAnchor(state.store, SCOPE);
    state.metrics.inc('consolidations');
    return {
      written: true,
      empty: result?.empty === true,
      upto_seq: result.upto_seq,
      facts: result.facts ?? 0,
    };
  } catch (error) {
    state.metrics.inc('consolidationFailures');
    platform.log('warn', '[dsh-companion] deep-sleep consolidation failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return { written: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * FTS 孤儿清理：删除主表已不存在、但索引行仍残留的行（崩溃残留）。
 * @param {object} state
 * @returns {number} 清理行数
 */
function gcFtsOrphans(state) {
  const { store, platform } = state;
  let removed = 0;
  for (const [fts, main] of [['fts_facts', 'facts'], ['fts_episodes', 'episodes']]) {
    try {
      const info = store.db
        .prepare(`DELETE FROM ${fts} WHERE rowid NOT IN (SELECT rowid FROM ${main})`)
        .run();
      removed += Number(info.changes) || 0;
    } catch (error) {
      platform.log('debug', '[dsh-companion] fts gc skipped', {
        table: fts,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return removed;
}

/**
 * 遗忘降级：分页扫描，避免 listFacts 单页截断遗漏。
 * @param {object} state
 * @param {number} nowMs
 * @returns {number} 降级条数
 */
function decayFacts(state, nowMs) {
  const { store, platform } = state;
  const pageSize = 200;
  let dormant = 0;
  // L120-H3c：project / knowledge 事实的「长期没被用」降级天数（0 = 关闭该规则）。
  const projectDormantDays = Number(state.config?.decay?.projectDormantDays);
  for (let offset = 0; ; offset += pageSize) {
    const page = store.listFacts({ scope: SCOPE, status: 'active', limit: pageSize, offset });
    for (const fact of page) {
      if (fact.salience === 'pinned') continue;
      const last = toMillis(fact.last_reinforced_at);
      if (last === null) continue;
      const idleDays = (nowMs - last) / DAY_MS;
      // L120-H3c：project/knowledge 按「连续未召回且未强化」降级。
      // 召回被用上时 reinforceOnUse → store.reinforceFact 推进 last_reinforced_at，
      // 所以单看这一列就是「未被召回且未被强化」的代理，不需要新列。
      // strength_days IS NULL 的行按既有约定视同 pinned → 豁免。
      const projectKind = fact.kind === 'project' || fact.kind === 'knowledge';
      const decayByProject = projectKind
        && Number.isFinite(projectDormantDays)
        && projectDormantDays > 0
        && fact.strength_days !== null
        && fact.strength_days !== undefined
        && idleDays >= projectDormantDays;
      // 既有规则：按 strength_days 的遗忘曲线阈值。
      const strengthDays = Number(fact.strength_days);
      const decayByStrength = Number.isFinite(strengthDays)
        && strengthDays > 0
        && idleDays >= strengthDays;
      if (!decayByStrength && !decayByProject) continue;
      try {
        store.updateFact(fact.id, { status: 'dormant' });
        dormant += 1;
      } catch (error) {
        platform.log('warn', '[dsh-companion] fact decay failed', {
          id: fact.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (page.length < pageSize) break;
  }
  return dormant;
}

/**
 * L120-M1：deep-sleep 自动去重。
 *
 * 流程：同 kind、bigram Jaccard ≥ `config.govern.autoDedupeThreshold` 的对子 →
 * 一次批量交模型判 same/update/new → 只有 same/update 才 supersede 旧条。
 *
 * 失败语义（计划硬要求）：模型不可用、调用失败、判定 JSON 坏 → 只 warn 并跳过
 * 本夜的 supersede（候选留到次夜），**绝不让 deep-sleep 整体失败**。
 *
 * 结果写 `govern_last_run` meta（/状态 新增一行读它），并进 deep-sleep 审计。
 *
 * @param {object} state
 * @param {number} nowMs
 * @returns {Promise<{candidates:number, judgedSame:number, superseded:number, skipped:string|null}>}
 */
async function governDedupeAuto(state, nowMs) {
  const { store, platform, config } = state;
  const threshold = Number(config?.govern?.autoDedupeThreshold);
  const empty = { candidates: 0, judgedSame: 0, superseded: 0, skipped: null };
  if (!Number.isFinite(threshold) || threshold <= 0) return empty;
  const { pairs, scanned } = planAutoDedupe({ store, scope: SCOPE, threshold });
  if (pairs.length === 0) return { ...empty, scanned };
  const route = await resolveLlmRoute(state);
  if (route === null) {
    platform.log('debug', '[dsh-companion] govern dedupe skipped: no llm route', { pairs: pairs.length });
    return { ...empty, candidates: pairs.length, scanned, skipped: 'no-llm' };
  }
  let verdicts = null;
  try {
    const prompt = buildAutoDedupePrompt(pairs);
    const text = await state.platform.complete({
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      // 复用阶段 1 落地的 purpose 接线，不发明第三个值（llm-deepseek 只对
      // 'compaction' 加压缩头，见宿主 dsh-llm-deepseek/src/adapter.ts:152）。
      purpose: 'companion-consolidate',
      // L2（v0.7.22）：缺 source 时 usageRow/recordTokenUsage 会整条拒绝、只留 debug。
      // 沿用 consolidate 枚举并用 requestId 保留“治理查重”来源，不扩 DDL。
      onUsage: (usage) => recordModelUsage(state, {
        source: 'consolidate',
        requestId: 'govern-dedupe',
        usage,
      }),
    });
    verdicts = parseAutoDedupeVerdicts(parseDraftJson(text), pairs.length);
    if (verdicts === null) throw new Error('govern dedupe verdict JSON is invalid');
  } catch (error) {
    noteQuota429(state, error);
    platform.log('warn', '[dsh-companion] govern dedupe judge failed; retry next night', {
      pairs: pairs.length,
      message: errorMessage(error),
    });
    return { ...empty, candidates: pairs.length, scanned, skipped: 'judge-failed' };
  }
  const judgedSame = verdicts.filter((verdict) => verdict === 'same' || verdict === 'update').length;
  const applied = applyAutoDedupe({ store, scope: SCOPE, pairs, verdicts, now: nowMs });
  const summary = {
    at: Math.floor(nowMs / 1000),
    threshold,
    scanned,
    candidates: pairs.length,
    judgedSame,
    superseded: applied.superseded,
    skipped: null,
  };
  try {
    store.setMeta('govern_last_run', JSON.stringify(summary));
  } catch (error) {
    platform.log('debug', '[dsh-companion] govern_last_run meta write failed', {
      message: errorMessage(error),
    });
  }
  return {
    candidates: pairs.length,
    judgedSame,
    superseded: applied.superseded,
    skipped: null,
    scanned,
    applied: true,
  };
}

/**
 * L120-M3：提醒生命周期清理（deep-sleep 一步）。
 *
 * 规则（只改状态、不删、不推送）：
 * - 非 repeat 且 `due_at` 已过 24 小时仍 pending/snoozed → expired；
 * - `todo` 且无 `due_at`、创建满 `config.reminderTodoStaleDays`（默认 7 天）没更新 → expired；
 * - `commitment` 且无 `due_at`、创建满 `config.reminderStaleDays`（默认 30 天）没更新 → expired。
 *
 * 「合并告知一次」零新代码：`expireReminder` 不写 `expired_notified_at`，新过期行会
 * 被下一次真实用户发言时的 `expired-notice.js` 一次性合并告知。
 *
 * @param {object} state
 * @param {number} nowMs
 * @returns {number} 过期条数
 */
function expireStaleReminders(state, nowMs) {
  const { store, platform, config } = state;
  const nowSeconds = Math.floor(nowMs / 1000);
  const todoDays = Number(config?.reminderTodoStaleDays);
  const staleDays = Number(config?.reminderStaleDays);
  let expired = 0;
  const pageSize = 100;
  // 只清 pending：snoozed 是用户主动「稍后再说」，年龄规则不该把它一起清掉
  // （计划原文也只写到「仍 pending」）。
  for (const status of ['pending']) {
    for (let offset = 0; ; offset += pageSize) {
      const page = store.listReminders({ scope: SCOPE, status, limit: pageSize, offset });
      for (const row of page) {
        const kind = String(row.kind ?? '');
        const dueAt = toMillis(row.due_at);
        // 1) 有截止时间且已过 24 小时（repeat 例外：周期事项继续按计划触发）。
        if (kind !== 'repeat' && dueAt !== null && nowMs - dueAt >= DAY_MS) {
          if (expireOne(store, platform, row.id)) expired += 1;
          continue;
        }
        if (dueAt !== null) continue;
        // 2) 无截止时间的 todo / commitment：按「多久没更新」清掉。
        const updatedAt = toMillis(row.updated_at ?? row.created_at);
        if (updatedAt === null) continue;
        const idleDays = (nowMs - updatedAt) / DAY_MS;
        const staleLimit = kind === 'todo'
          ? (Number.isFinite(todoDays) ? todoDays : 7)
          : (kind === 'commitment' ? (Number.isFinite(staleDays) ? staleDays : 30) : null);
        if (staleLimit === null || idleDays < staleLimit) continue;
        if (expireOne(store, platform, row.id)) expired += 1;
      }
      if (page.length < pageSize) break;
    }
  }
  return expired;
}

/**
 * @param {object} store
 * @param {object} platform
 * @param {string} id
 * @returns {boolean}
 */
function expireOne(store, platform, id) {
  try {
    const row = store.expireReminder(id);
    return row !== null && row !== undefined;
  } catch (error) {
    platform.log('warn', '[dsh-companion] reminder expiry failed', {
      id,
      message: errorMessage(error),
    });
    return false;
  }
}

// ------------------------------------------------------------ 调度与备份

/**
 * 注册并启动 6 个定时任务；任务体只调用已完成模块。
 * @param {object} state
 * @returns {Function} disposer：停止 scheduler
 */
export function startScheduler(state) {
  const { platform, store, config, metrics } = state;
  // V7-H1 审计：timer 是声明的 inject（cordis 在 apply 前就绪）；调度器只能
  // 注册一次，故保留 apply 时判断，不存在晚挂载后补启动的路径。
  if (!platform.capabilities.timer) return () => {};

  const proactive = createProactive({
    store,
    platform: {
      // C5-H1a：requestId 由 proactive 按「份」算出并透传，宿主按 rpcId 去重。
      prompt: (sessionId, text, options = {}) => platform.prompt({
        sessionId,
        content: [{ type: 'text', text }],
        ...(typeof options?.requestId === 'string' && options.requestId.length > 0
          ? { requestId: options.requestId }
          : {}),
      }),
    },
    // V3-H2：投递目标是 identity 解析出的当前主会话 id，不再是字面量 'main'。
    target: () => currentMainSessionId(state),
    // R22-H1（v0.7.13）：task_report 走 dsh-im 出站，其它 kind 仍走 platform.prompt。
    deliver: (item) => deliverProactiveItem(state, item),
    deliverKind: (kind) => kind === 'task_report',
    config,
    clock: platform.now,
  });
  state.proactive = proactive;

  const jobs = {
    'idle-probe': async () => {
      // T1（v0.7.20）：启动存量裁剪的 idle-probe 臂已删除 —— 它用 pre-step 缓存的 agent，
      // 而缓存现在只收主会话，首个 idle 窗口一定还没有主会话 agent，恒不生效；改由主会话
      // 首个 pre-step 兜底（maybeBootstrapPrune）。
      // t17：巩固失败的重试优先于闲聊/主动消息，且不受预算降级影响。
      maybeRetryConsolidation(state);
      // M4：每 60s 读一次 RSS；warn 只记 metric，stop_dispatch/main_only 降级。
      runRssCheck(state);
      // E-M1：local 模型预热/退避重试；未就绪期间 backfill 直接跳过。
      prewarmEmbedder(state);
      // A2：额度紧张时停掉回填（后台可延后，不影响主会话）。
      refreshQuota(state);
      // W4：空闲时回填一批缺失/不匹配的向量；失败不阻塞后续闲聊。
      if (!quotaPaused(state)) await backfillVectors(state);
      if (proactiveBlocked(state)) return;
      await runLightChat(state);
      const report = await proactive.flush();
      recordChatDelivery(state, report);
      logDeliveryReport(state, report);
    },
    reminders: async () => {
      // 降级/熔断期间不把提醒标记 fired，恢复后仍可补投。
      if (proactiveBlocked(state)) return;
      // P1-b：承诺跟进先入队，逾期久的排前面；通用提醒不重复播报 commitment。
      runCommitmentFollowups(state);
      fireDueReminders(state);
      const report = await proactive.flush();
      recordChatDelivery(state, report);
      logDeliveryReport(state, report);
    },
    'deep-sleep': async () => {
      await runDeepSleep(state);
    },
    // W-2（v0.7.7 阶段 6）：后台长任务监视。降级/熔断期间照常跑——它只是收尸与唤醒，
    // 不做对外推送；真正的投递走下面自己的 flush。
    'bg-jobs': async () => {
      await runBgJobMonitor(state);
    },
    's2-purge': () => {
      // v0.7.21 H2：purge/审计按 Unix 秒，platform.now() 是毫秒，必须显式换算。
      const result = store.purge({
        now: Math.floor(platform.now() / 1000),
        cutoffDays: config.purgeAfterDays,
      });
      platform.log('info', '[dsh-companion] s2-purge done', result);
    },
    backup: () => {
      backupDatabase(state);
    },
    'thread-freeze': async () => {
      await freezeThreads(store, platform, config);
    },
  };

  const scheduler = createScheduler({
    clock: platform.now,
    store,
    jobs,
    timeZone: config.timezone,
    timer: (callback, delay) => platform.every(delay, callback),
    clearTimer: (handle) => {
      if (typeof handle === 'function') handle();
    },
  });
  state.scheduler = scheduler;
  scheduler.start(platform.now());
  // W-4（阶段 6）：启动即补投一轮——上次进程退出时可能已有任务跑完但没来得及唤醒。
  // 不 await：恢复不应阻塞插件装载；失败只 warn（见 recoverBgJobsOnStart）。
  void recoverBgJobsOnStart(state);
  platform.log('info', '[dsh-companion] scheduler started', { jobs: JOB_IDS.length, metrics: metrics.snapshot() });
  return () => scheduler.stop();
}

/**
 * 把到点的提醒转成主动消息（V3-H2 两阶段投递，V4-H1 队列/退避加固）。
 *
 * 这里只入队并挂上状态机钩子，不再提前把行标成 fired：
 *   onAttempt → 复核最新行后 claim（pending/snoozed → delivering，attempts+1）
 *   onSent    → store.markReminderDelivered（delivering → fired）
 *   onFailed  → store.markReminderDeliveryFailed（delivering → pending + 退避）
 * 投递失败/进程崩溃时行仍可重试；启动时 recoverReminderDeliveries 兜底回收。
 *
 * 队列语义（V4-H1）：
 * - dedupeKey 稳定为 `reminder:<id>`（不含 tick 秒），配合 proactive.enqueue 的
 *   同键跳过，安静时段/日上限/退避期间每个 tick 重复入队只会保留一份。
 * - requestId 按 occurrence 稳定（V6-M1）：入队前取 `ensureReminderOccurrence`，
 *   同一次到点内即使失败退避（只写 `retry_at`，30s→60s），重试仍复用同一个
 *   occurrence_key，rpcId 不变，宿主才能按 rpcId 去重；投递成功/置 expired 后
 *   occurrence 清空，下一次到点生成新 key，attempts 也从 0 重新计数。
 * - fireKey 用「发生时刻 + 本次重试时刻」（V5-L2）：`<next_fire_at>:<retry_at??0>`。
 *   next_fire_at 是原定到点时间、退避期间不变，只拼它会让每次重试都算同一次
 *   attempt；拼上本次 retry_at 后，每次真正重试才累加 attempts，而同一 tick 的
 *   两次 flush 看到同一个 retry_at，仍不会重复计数。
 * - onAttempt 返回 false 表示本轮不投递：行已不是 pending/snoozed、已删除、
 *   occurrence 已换代，或 max(next_fire_at, retry_at??0) 仍在未来（失败退避
 *   30s→60s→120s 尚未到期）。proactive 会对该份回调 onFailed，若已 claim 成功
 *   则释放回 pending，不会留下 delivering 残留。
 * - onFailed 由 store.markReminderDeliveryFailed 按 attempts 写入退避时刻
 *   `retry_at`（next_fire_at 保持原定时间不动）；attempts 达上限（3）才置
 *   expired，因此连续 3 个 30s tick 不会直接把提醒耗成 expired（30s/60s/120s
 *   退避下第 3 次重试最早在约 3.5 分钟后）。
 *
 * @param {object} state
 * @returns {number} 本次入队条数（因同 id 已排队而跳过的不计）
 */
/**
 * A4（v0.4.13）：一次提醒投递成功后的收尾。
 *
 * 普通提醒仍走「一次性 fired」；带 rrule 的 repeat 提醒则沿**原定序列**推进到
 * 下一次（停机错过的多次只补最近一次，其余只计数），COUNT/UNTIL 用尽才收尾。
 * 推进失败或规则失效时退回一次性完成，避免同一条提醒反复重投。
 *
 * @param {object} state
 * @param {object} row 入队时的提醒行
 * @returns {unknown}
 */
export function settleReminderSent(state, row) {
  const { store, platform, config } = state;
  const fresh = typeof store.getReminder === 'function' ? store.getReminder(row.id) : null;
  // M-3：系列由「有 rrule」判定，不再依赖 kind——工具侧允许 rrule 与默认 kind=todo 同时出现。
  const isSeries = fresh !== null
    && fresh !== undefined
    && typeof fresh.rrule === 'string'
    && fresh.rrule !== '';
  if (!isSeries) return store.markReminderDelivered(row.id);

  const seconds = Math.floor(platform.now() / 1000);
  const anchor = Number(fresh.due_at ?? fresh.next_fire_at);
  const plan = nextSeriesFire({
    rrule: fresh.rrule,
    anchorAt: anchor,
    afterAt: Number(fresh.next_fire_at ?? anchor),
    nowAt: seconds,
    seriesIndex: Number(fresh.series_index ?? 0),
    timeZone: config?.timezone,
  });

  if (plan.ok !== true) {
    platform.log('warn', '[dsh-companion] repeat reminder rule invalid at delivery; closing series', {
      id: row.id,
      reason: plan.reason,
    });
    return store.markReminderDelivered(row.id);
  }
  if (plan.exhausted === true) {
    platform.log('info', '[dsh-companion] repeat reminder series finished', { id: row.id, missed: plan.missed });
    return store.markReminderDelivered(row.id);
  }

  const advanced = store.advanceReminderOccurrence(row.id, {
    nextFireAt: plan.nextFireAt,
    seriesIndex: plan.seriesIndex,
  });
  if (advanced?.ok !== true) return store.markReminderDelivered(row.id);
  if (plan.missed > 0) {
    platform.log('info', '[dsh-companion] repeat reminder skipped missed occurrences', {
      id: row.id,
      missed: plan.missed,
    });
  }
  return advanced;
}

function fireDueReminders(state) {
  const { store, platform, proactive } = state;
  const now = platform.now();
  const seconds = Math.floor(now / 1000);
  const due = store.dueReminders({ now: seconds, limit: 50 });
  if (due.length === 0) return 0;
  let queued = 0;
  for (const row of due) {
    // 承诺由 runCommitmentFollowups 单独处理（每日最多一次、文案不同）。
    if (row.kind === 'commitment') continue;
    const attempts = Number(row.delivery_attempts ?? 0);
    if (attempts >= REMINDER_MAX_DELIVERY_ATTEMPTS) {
      // 重试用尽：不再无限重试，置 expired 留痕。
      store.expireReminder(row.id);
      platform.log('warn', '[dsh-companion] reminder delivery attempts exhausted; expired', {
        id: row.id,
        attempts,
      });
      continue;
    }
    // V6-M1：本次到点的稳定身份。已不是 pending/snoozed（刚被完成/取消/删除）
    // 时返回 null，直接跳过，避免把旧 occurrence 的 rpcId 带进来。
    const occurrenceKey = store.ensureReminderOccurrence(row.id, seconds);
    if (occurrenceKey === null) continue;
    const result = proactive?.enqueue({
      kind: 'reminder',
      // C5-H1a：正文前缀供 surface/回放侧兜底识别「这不是用户发言」。
      text: `${REMINDER_TEXT_PREFIX}${row.title}`,
      dedupeKey: `reminder:${row.id}`,
      // requestId 与 occurrence_key 同源：同一次到点/同一次 claim 内重试保持一致，
      // 宿主才能按 rpcId 去重（否则退避后重试会被当成新消息重复投递）。
      requestId: `companion-reminder:${row.id}:${occurrenceKey}`,
      at: now,
      onAttempt: () => {
        const fresh = store.getReminder(row.id);
        if (fresh === null || fresh === undefined) return false;
        if (fresh.status !== 'pending' && fresh.status !== 'snoozed') return false;
        if (fresh.occurrence_key !== occurrenceKey) return false;
        // V8-L2：到期时刻与 store.dueReminders 共用同一口径
        // max(next_fire_at, retry_at)（reminderDueAt），不再各写一份 Math.max。
        const nowSeconds = Math.floor(platform.now() / 1000);
        const dueAt = reminderDueAt(fresh);
        if (dueAt === null || dueAt > nowSeconds) return false;
        // V5-L2：fireKey = 原定到点时刻 + 本次重试时刻，退避后每次重试都递增
        // attempts；同一 tick 双 flush 看到同一个 retry_at，不会重复计数。
        const fireKey = `${fresh.next_fire_at}:${fresh.retry_at ?? 0}`;
        return store.claimReminderDelivery(
          fresh.id,
          fireKey,
          REMINDER_MAX_DELIVERY_ATTEMPTS,
        );
      },
      onSent: () => settleReminderSent(state, row),
      onFailed: () => store.markReminderDeliveryFailed(row.id, {
        now: Math.floor(platform.now() / 1000),
      }),
    });
    if (result?.duplicate !== true) queued += 1;
  }
  return queued;
}

/**
 * R22-H1（v0.7.13）→ v0.7.15 P1：回执通道状态初始化。
 *
 * 用户已定：子代理 / 后台任务回执**不得冒充用户发言直发用户**，只交给主会话
 * agent，由主会话模型决定是否、何时、怎样告诉用户。dsh-im 直发路径因此整体
 * 停用：`receipt.im.botId/targetId` 仍解析、仍在 /状态 里可见（旧配置文件
 * 不报错），但只用来打一条 info 提示，不参与任何投递。
 *
 * 投递方式对齐宿主自己的 settlement 通知（本机 asar：
 * `D:\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-subagent\src\manager.ts:1118-1141`
 * 的 `notifySettlement` → `sendWaking(parent, message, parent.status === 'idle' ? 'queue' : 'steer')`；
 * `manager.ts:675-686` 的 `sendWaking` 把 'steer' 映射到 `parent.steer`、其余映射到
 * `parent.followup`，两者定义在
 * `D:\dsh\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-agent-loop\src\agent.ts:180-190`：
 * steer = `send(message, 'next-step', true)`，followup = `send(message, 'next-turn', true)`。
 * 即：主会话空闲 → next-turn + 唤醒；主会话忙 → next-step + 唤醒。
 *
 * @param {object} state
 * @returns {void}
 */
function initReceiptChannel(state) {
  const { platform, config } = state;
  const imConfig = config?.receipt?.im ?? {};
  const botId = typeof imConfig.botId === 'string' ? imConfig.botId : '';
  const targetId = typeof imConfig.targetId === 'string' ? imConfig.targetId : '';
  const imConfigured = botId !== '' || targetId !== '';
  state.im = {
    mode: 'session',
    channel: 'session',
    available: true,
    reason: null,
    message: null,
    imConfigured,
    botId: botId === '' ? null : botId,
    targetId: targetId === '' ? null : targetId,
    lastDelivery: null,
  };
  platform.log('info', '[dsh-companion] receipt channel', {
    channel: 'session',
    mode: 'session-notice',
    imConfigured,
  });
  if (imConfigured) {
    // P1：dsh-im 直发已停用；配置只为兼容旧文件保留，不参与投递。
    platform.log('info', '[dsh-companion] receipt.im 已停用：回执只投主会话，不再经 dsh-im 出站', {
      botId: botId === '' ? null : botId,
      targetId: targetId === '' ? null : targetId,
    });
  }
}

/**
 * P1（v0.7.15）：回执正文前的说明行。不冒充用户发言，也不进 source.summary。
 */
const RECEIPT_NOTICE_PREAMBLE = '这是后台任务回执，不是用户发言；由你判断是否、何时、怎样告诉用户，不必逐条转述。';

/**
 * R22-H1（v0.7.13）：proactive 的出站分流。
 *
 * 只有 task_report 走 dsh-im；提醒/闲聊保持原 platform.prompt 路径不变。
 * task_report 失败时直接抛出，交给 proactive 的退避重试——绝不退回
 * platform.prompt（那会把回执伪装成用户发言，用户已明令禁止）。
 * @param {object} state
 * @param {{kind: string, text: string, requestId?: string|null, sessionId?: string|null}} item
 * @returns {Promise<void>}
 */
async function deliverProactiveItem(state, item) {
  const { platform } = state;
  const kind = typeof item?.kind === 'string' ? item.kind : '';
  const text = typeof item?.text === 'string' ? item.text : '';
  if (kind !== 'task_report') {
    const sessionId = typeof item?.sessionId === 'string' && item.sessionId !== '' ? item.sessionId : null;
    if (sessionId === null) throw new Error('[dsh-companion] proactive delivery has no main session');
    await platform.prompt({
      sessionId,
      content: [{ type: 'text', text }],
      ...(typeof item?.requestId === 'string' && item.requestId !== '' ? { requestId: item.requestId } : {}),
    });
    return;
  }
  await deliverSessionNotice(state, text);
  // P1：只有投进主会话才算 delivered；失败抛给 proactive 退避，绝不直发用户。
}

/**
 * R22-H1：notice 的 source.summary（≤60 字，取正文首个非空行）。
 * @param {string} text
 * @returns {string}
 */
function noticeSummaryOf(text) {
  const body = String(text).replace(/^\[任务\]\s*/u, '').trim();
  const firstLine = body.split(/\r?\n/u).map((line) => line.trim()).find((line) => line !== '') ?? '';
  return firstLine.length > RECEIPT_NOTICE_SUMMARY_MAX
    ? `${firstLine.slice(0, RECEIPT_NOTICE_SUMMARY_MAX - 1)}…`
    : firstLine;
}

/**
 * P1（v0.7.15）：把回执交给主会话 agent——空闲唤醒、忙时 steer，都开 turn。
 *
 * 宿主依据（本机 asar）：`dsh-agent-loop/src/agent.ts:157-159` 的 status getter
 * （idle / maintenance → 'idle'，其余 'running'）、`:171-178` 的
 * `send(message, target, wakeup)`，以及 `:180-190` 的 followup/steer 语义。
 * 消息形状对齐 `dsh-llm/src/message.ts:246-253` 的 createUserMessage（运行时不校验
 * source.kind）；kind 仍是 `companion-task-receipt`，三处排除集据此认出它不是
 * 用户发言。
 *
 * 已知限制（N5/v0.7.16）：宿主 agent.send 没有幂等键（dsh-agent-loop/src/agent.ts:171-178）；
 * 「已投递但尚未 recordSent」的窗口内进程重启，补投会重复一条 notice。回执本身
 * 被 source.kind 标注为通知，重复一条无害，故不引入额外去重表。
 * 失败必须抛出：proactive 的 outbox 会用退避重试，且绝不退回 platform.prompt
 * （那会把回执伪装成用户发言，用户已明令禁止）。
 * @param {object} state
 * @param {string} text
 * @returns {void}
 */
function deliverSessionNotice(state, text) {
  const { platform } = state;
  const channel = state.im;
  const at = Math.floor(platform.now() / 1000);
  const fail = (code, message) => {
    if (channel !== null && channel !== undefined) {
      channel.lastDelivery = { ok: false, at, code, message };
    }
    const error = new Error(message);
    error.code = code;
    throw error;
  };
  const sessionId = currentMainSessionId(state);
  if (typeof sessionId !== 'string' || sessionId === '') {
    fail('session-unavailable', '主会话未知，回执无法交给主会话');
  }
  let agent = null;
  try {
    agent = typeof platform.agentBySessionId === 'function' ? platform.agentBySessionId(sessionId) : null;
  } catch {
    agent = null;
  }
  if (agent === null || agent === undefined || typeof agent.send !== 'function') {
    fail('agent-unavailable', '主会话 agent 不可用，回执无法交给主会话');
  }
  const body = String(text);
  // 空闲 → next-turn（followup 语义）；忙 → next-step（steer 语义）；两者都唤醒。
  const target = agent.status === 'idle' ? 'next-turn' : 'next-step';
  try {
    agent.send({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: `${RECEIPT_NOTICE_PREAMBLE}\n\n${body}` }],
      source: {
        kind: TASK_RECEIPT_SOURCE_KIND,
        form: RECEIPT_NOTICE_FORM,
        summary: noticeSummaryOf(body),
      },
    }, target, true);
  } catch (error) {
    fail('session-delivery-failed', `主会话 notice 投递失败：${errorMessage(error)}`);
  }
  if (channel !== null && channel !== undefined) {
    channel.lastDelivery = { ok: true, at, code: null, message: null, channel: 'session' };
  }
}

/**
 * SA-B3（v0.7.7 阶段 4）：把子代理的 ≤300 字回执投回主会话。
 *
 * v0.7.15（P1）：正文只投主会话（deliverSessionNotice → agent.send，见
 * 该函数），仍是「入 outbox → 立刻 flush」两个动作；outbox 的
 * 持久化、dedupeKey 去重、补投、3P-M1 豁免与 10 分钟合并全部照旧。
 *
 * 为什么不改提醒触发逻辑：SA-B3 原文只要求「沿现有提醒投递路径」投回执；
 * `fireDueReminders`（提醒到点）完全不动，只在它旁边复用同一个 outbox。
 *
 * 投递日志（计划明确要求）：dsh-im 没有出站日志，插件自记一条才能核对
 * 「回执 id / 时间 / 投递成功与否」，落 memory_events（kind=task_receipt_delivery）。
 *
 * @param {object} state
 * @param {{taskId: string, status?: string, receipt: string, title?: string|null,
 *   sessionId?: string|null, reason?: string}} info
 * @returns {{queued: boolean, duplicate?: boolean}}
 */
function deliverTaskReceipt(state, info) {
  const { store, platform } = state;
  const taskId = typeof info?.taskId === 'string' ? info.taskId : '';
  const body = typeof info?.receipt === 'string' ? info.receipt.trim() : '';
  if (taskId === '' || body === '') return { queued: false };

  // 回执 id 与 taskId 同源：一个任务只有一条回执（重投走 dedupeKey，不产生新 id）。
  const receiptId = taskId;
  const atSeconds = Math.floor(platform.now() / 1000);
  let queued = false;
  try {
    const result = state.proactive?.enqueue({
      kind: 'task_report',
      text: `${REMINDER_TASK_PREFIX}${body}`,
      dedupeKey: `task-receipt:${receiptId}`,
      // requestId 与回执 id 同源 → 宿主按 rpcId 去重，重试不会重复投递；
      // 同时被 isCompanionMessage 的 `companion-` 前缀兜底识别为插件投递。
      requestId: `companion-task-receipt:${receiptId}`,
      at: platform.now(),
      onSent: () => recordTaskReceiptDelivery(state, { ...info, receiptId, atSeconds, delivered: true }),
      onFailed: () => recordTaskReceiptDelivery(state, { ...info, receiptId, atSeconds, delivered: false }),
    });
    queued = result?.duplicate !== true;
    if (result?.duplicate === true) {
      // H2（v0.7.15）：启动告知与结束回执曾共用 taskId=job.id，120 分钟 dedupe 窗口
      // 会把结束回执当重复静默丢掉且不留痕。启动告知已删除；万一仍命中 dedupe，
      // 也要落一条 status=duplicate 记录；同一状态仍只写一次（V713-L2 状态机含 duplicate）。
      recordTaskReceiptDelivery(state, {
        ...info, receiptId, atSeconds, delivered: false, delivery: 'duplicate',
      });
    }
  } catch (error) {
    platform.log('warn', '[dsh-companion] task receipt enqueue failed', {
      taskId,
      message: errorMessage(error),
    });
    recordTaskReceiptDelivery(state, { ...info, receiptId, atSeconds, delivered: false });
    return { queued: false };
  }

  // 立刻推一轮：回执有时效，等下一个 tick 可能已经过时。失败不影响调用方。
  try {
    Promise.resolve(state.proactive?.flush?.())
      .then((report) => {
        if (report === undefined) return;
        recordChatDelivery(state, report);
        logDeliveryReport(state, report);
      })
      .catch(() => {});
  } catch {
    // flush 失败保留 backlog，等待下一次 tick 重试（proactive 自带退避）。
  }
  return { queued };
}

/**
 * W-3（v0.7.7 阶段 6）：后台任务结束时把结果交回。
 *
 * 优先**冷恢复原子代理**：目标 = `bg_jobs.child_session_id`（发起 bg_run 的子代理
 * 会话 id，即宿主 `childId` / `senderSessionId` 同空间的那个 id，见
 * `dsh-subagent/src/index.ts:368-375` 的 sendMessage 与 `store.getThreadBySessionId`
 * 的双列反查注释）。sender 必须是存活的根 Agent（宿主 UNAUTHORIZED 守卫要求精确
 * 对象，见 `dsh-subagent/src/index.ts:275-277`），定时器里没有 `exec.agent`，所以
 * 经 `agents` 服务按主会话 id 取。
 *
 * A2 兜底：sender 取不到 / sendMessage 抛错 / 唤醒预算耗尽 → `woken-fallback`，
 * 直接按 SA-B3 通道投主会话卡片，不再唤醒。
 *
 * @param {object} state
 * @param {object} info monitorBgJobs 给的唤醒信息
 * @returns {Promise<{delivered: boolean, channel: string}>}
 */
async function wakeBgJob(state, info) {
  const job = info?.job ?? {};
  const { platform } = state;
  if (info?.allowWake === true && typeof platform?.sendToSubagent === 'function') {
    const mainSession = currentMainSessionId(state);
    const sender = typeof platform.agentBySessionId === 'function' && typeof mainSession === 'string'
      ? platform.agentBySessionId(mainSession)
      : null;
    const target = typeof job.child_session_id === 'string' ? job.child_session_id : '';
    if (sender !== null && sender !== undefined && target !== '') {
      try {
        // D21-M2（v0.7.10）：第 4 参必须是真 AbortSignal——宿主会直接调
        // signal.throwIfAborted()，传 {} 会抛错使唤醒全部落兜底（真机已复现）。
        // deliverySignal 带 30s 超时（platform/adapter.js），超时只让本次唤醒
        // 失败并走 deliverBgFallback，不牵连其它唤醒。
        await platform.sendToSubagent(sender, target, [{ type: 'text', text: info.message }], {
          signal: deliverySignal({ requestId: `companion-bg-wake:${job.id}` }),
        });
        // N3（v0.7.16）：真机反馈「bg 结束只唤醒子代理，主会话 0 条回执」。
        // 唤醒成功同样投一条主会话 notice（同一个 dedupeKey `task-receipt:<jobId>`，
        // 不会与兜底路径重复）；这里只投递，不改 bg_jobs.state —— 状态由
        // bg-jobs.js 的 deliverWake 落成 `woken`，不能变成 `woken-fallback`。
        deliverBgReceipt(
          state,
          job,
          `${info.message}\n已唤醒发起它的子代理继续处理。`,
          'subagent-woken',
          info,
        );
        return { delivered: true, channel: 'subagent' };
      } catch (error) {
        platform.log('warn', '[dsh-companion] bg job wake failed; falling back to main session', {
          jobId: job.id,
          target,
          message: errorMessage(error),
        });
      }
    }
  }
  return deliverBgFallback(
    state,
    job,
    info?.message,
    info?.allowWake === true ? 'wake-failed' : 'wake-budget-exhausted',
    info,
  );
}

/**
 * A2（阶段 6）：唤醒失败/预算耗尽的兜底——沿 SA-B3 通道直接投主会话卡片。
 * 状态落 `woken-fallback`，便于 /状态 区分「唤醒过」与「直接通知」。
 * @param {object} state
 * @param {object} job
 * @param {string} message
 * @param {string} reason
 * @returns {{delivered: boolean, channel: string}}
 */
/**
 * L1（v0.7.15）：兜底回执里的任务终态。monitorBgJobs 的 wake 载荷带
 * timedOut / lost / exitCode（src/task/bg-jobs.js:664-674）。
 * @param {{timedOut?: boolean, lost?: boolean, exitCode?: number|null}|null} outcome
 * @returns {string} ok | timeout | lost | failed
 */
function bgFallbackTaskStatus(outcome) {
  // N4（v0.7.16）：用户主动取消是独立终态。
  if (outcome?.cancelled === true) return 'cancelled';
  if (outcome?.timedOut === true) return 'timeout';
  if (outcome?.lost === true) return 'lost';
  const code = outcome?.exitCode;
  if (Number.isInteger(code) && code !== 0) return 'failed';
  return 'ok';
}

/**
 * N3（v0.7.16）：只负责把 bg 终态回执投给主会话（走 P1 的 notice 通道），
 * 不改 bg_jobs.state。唤醒成功的路径也必须投这一条，但状态要留在 `woken`
 * （由 bg-jobs.js 的 deliverWake 落库），不能误改成 `woken-fallback`。
 * @param {object} state
 * @param {object} job
 * @param {string} message
 * @param {string} reason
 * @param {object|null} [outcome]
 * @returns {{delivered: boolean, channel: string}}
 */
function deliverBgReceipt(state, job, message, reason, outcome = null) {
  const text = typeof message === 'string' ? message : '';
  if (text !== '') {
    deliverTaskReceipt(state, {
      taskId: typeof job?.id === 'string' ? job.id : '',
      // L1（v0.7.15）：按终态如实记；N4（v0.7.16）补 cancelled。
      status: bgFallbackTaskStatus(outcome),
      receipt: text,
      title: typeof job?.label === 'string' ? job.label : null,
      sessionId: typeof job?.child_session_id === 'string' ? job.child_session_id : null,
      reason,
    });
  }
  return { delivered: text !== '', channel: 'main' };
}

function deliverBgFallback(state, job, message, reason, outcome = null) {
  const result = deliverBgReceipt(state, job, message, reason, outcome);
  try {
    // L2（v0.7.17）：与 bg-jobs.js deliverWake 同一条规则——只有 woken 行才降级；
    // timeout / lost / failed / cancelled 是终态分类，兜底投递不得抹掉。
    const settled = state.store.getBgJob?.(job?.id)?.state ?? null;
    if (settled === BG_JOB_STATES.woken) {
      state.store.updateBgJob(job?.id, { state: BG_JOB_STATES.wokenFallback });
    }
  } catch {
    // 状态改装失败不影响已投递的卡片。
  }
  return result;
}

/**
 * W-2（阶段 6）：扫描一轮后台任务（每 30s 由调度器调用）。
 * @param {object} state
 * @param {{recovering?: boolean}} [options]
 * @returns {Promise<object>} 汇总
 */
async function runBgJobMonitor(state, options = {}) {
  const summary = await monitorBgJobs({
    store: state.store,
    config: state.config,
    wake: (info) => wakeBgJob(state, info),
    recovering: options.recovering === true,
    nowMs: state.platform.now(),
    // L1（v0.7.17）：与 v0.7.16 手动取消同一条通道（deliverBgReceipt → deliverTaskReceipt），
    // 因此重复取消/重启收敛都只有一条回执（dedupeKey `task-receipt:<jobId>`）。
    deliverCancel: ({ job }) => deliverBgReceipt(
      state,
      job,
      buildCancelMessage(job),
      'cancelled',
      { cancelled: true },
    ),
  });
  if (summary.woken + summary.timedOut + summary.lost > 0) {
    state.platform.log('info', '[dsh-companion] bg jobs settled', summary);
  }
  // L1（v0.7.17）：cancelling 行的收敛回执（monitor 是唯一回执点，cancelBgJob 不发回执）。
  if (summary.cancelled > 0) {
    state.platform.log('info', '[dsh-companion] bg jobs cancelled', { cancelled: summary.cancelled });
  }
  return summary;
}

/**
 * W-4（阶段 6）：插件启动时补投——扫 `running` 三分支（存活继续 / 已退补投 /
 * 无退出文件记 lost 并唤醒）由 monitorBgJobs 一次性判定。
 * @param {object} state
 * @returns {Promise<object|null>}
 */
async function recoverBgJobsOnStart(state) {
  try {
    return await runBgJobMonitor(state, { recovering: true });
  } catch (error) {
    state.platform.log('warn', '[dsh-companion] bg job recovery failed', { message: errorMessage(error) });
    return null;
  }
}

/**
 * SA-B3：回执投递日志（时间 / 回执 id / 成功位）。写库失败只 warn，不影响任务终态。
 * @param {object} state
 * @param {object} info
 * @returns {void}
 */
function recordTaskReceiptDelivery(state, info) {
  const { store, platform } = state;
  const receiptKey = String(info.receiptId);
  // H2（v0.7.15）：投递状态三态——duplicate 表示命中 dedupeKey、本次没有真正投递，
  // 必须落一条记录（否则「结束回执被静默丢掉」不可观测），且不参与下方状态去重。
  const delivery = info.delivery === 'duplicate'
    ? 'duplicate'
    : (info.delivered === true ? 'delivered' : 'failed');
  // V713-L2（v0.7.14）：同一 receiptId 只在投递状态变化时落一条事件。
  // 退避重试会对同一份回执反复触发 onFailed；状态机三态 delivered / failed / duplicate：
  // 失败→失败不重复写，失败→成功写 delivered，成功→失败写 failed，首次失败仍写 1 条。
  //
  // H2（v0.7.15）：本版删掉了 bg_run 的「启动告知」，结束回执因此独占
  // `task-receipt:<job.id>`；若仍被 enqueue 判重（duplicate），必须留下一条证据
  // （status=duplicate），不能被这套 Map 静默吞掉 —— 但同一状态仍只写一次，
  // 避免每次唤醒重试都堆一行。
  //
  // 状态放内存 Map（重启后为空）：重启后第一次投递会重新记一条当前状态，之后
  // 继续按变化去重；历史状态仍可从 memory_events 的 task_receipt_delivery 事件
  // （`readReceiptDeliveryRecord`）读到，所以不做持久化、不新增表。
  const seen = state.receiptDeliveryLog instanceof Map
    ? state.receiptDeliveryLog
    : (state.receiptDeliveryLog = new Map());
  if (seen.get(receiptKey) === delivery) return;
  const reason = delivery === 'duplicate'
    ? 'task_receipt_duplicate'
    : (delivery === 'delivered' ? 'task_receipt_delivered' : 'task_receipt_failed');
  try {
    store.appendEvent({
      at: Number.isFinite(info.atSeconds) ? info.atSeconds : Math.floor(platform.now() / 1000),
      action: 'USED',
      actor: 'scheduler',
      table_name: 'threads',
      row_id: receiptKey,
      reason,
      detail_json: {
        kind: 'task_receipt_delivery',
        receiptId: info.receiptId,
        taskId: info.taskId ?? null,
        // R22-M1（v0.7.13）：status = 投递结果；任务终态另记 task_status。
        status: delivery,
        task_status: info.status ?? null,
        delivered: delivery === 'delivered',
        // P1（v0.7.15）：回执只投主会话。
        channel: 'session',
        title: info.title ?? null,
        sessionId: info.sessionId ?? null,
        reason: info.reason ?? null,
      },
    });
    seen.set(receiptKey, delivery);
  } catch (error) {
    platform.log('warn', '[dsh-companion] failed to write task receipt delivery log', {
      receiptId: info.receiptId,
      message: errorMessage(error),
    });
  }
}

/**
 * R22-M1（v0.7.13）：统一读 `task_receipt_delivery` 事件。
 *
 * 旧记录（≤v0.7.12）把任务终态写在 `status`、投递结果只有 `delivered` 布尔；
 * 新记录 `status` = delivered|failed（v0.7.15 起另有 duplicate），任务终态在
 * `task_status`。两种都读成 `{delivery, taskStatus, delivered}`。
 * @param {object|null|undefined} detail memory_events.detail_json
 * @returns {{delivery: 'delivered'|'failed'|'duplicate', taskStatus: string|null, delivered: boolean}}
 */
export function readReceiptDeliveryRecord(detail) {
  const record = detail ?? {};
  const delivered = record.delivered === true || record.status === 'delivered';
  const duplicate = record.status === 'duplicate';
  let taskStatus = null;
  if (typeof record.task_status === 'string' && record.task_status !== '') {
    taskStatus = record.task_status;
  } else if (record.task_status === undefined
    && typeof record.status === 'string'
    && record.status !== 'delivered'
    && record.status !== 'failed'
    && record.status !== 'duplicate') {
    // 旧记录：status 就是任务终态。
    taskStatus = record.status;
  }
  const delivery = duplicate ? 'duplicate' : (delivered ? 'delivered' : 'failed');
  return { delivery, taskStatus, delivered };
}

/* ------------------------------------------------------------------------- */
/* P1-b：承诺跟进 + 轻量闲聊                                                   */
/* ------------------------------------------------------------------------- */

/**
 * 读 schema_meta 里的 JSON；损坏/缺失都退回默认值，不影响调度。
 * @param {Store} store
 * @param {string} key
 * @param {unknown} fallback
 * @returns {unknown}
 */
function readMetaJson(store, key, fallback) {
  try {
    const raw = store.getMeta(key);
    if (raw === null || raw === undefined || raw === '') return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * 写 schema_meta；失败只 warn（重启后最多丢一次闲聊开关/历史）。
 * @param {Store} store
 * @param {string} key
 * @param {string} value
 * @returns {boolean}
 */
function writeMeta(store, key, value) {
  try {
    store.setMeta(key, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读出闲聊开关、上次闲聊时间（ms）与最近发送历史（Unix 秒）。
 * @param {object} state
 * @returns {{enabled: boolean, lastAt: number|null, sentTimes: number[],
 *            interactionDay: string|null}}
 */
function chatStateOf(state) {
  const store = state?.store;
  let enabled = true;
  let lastAt = null;
  let sentTimes = [];
  let interactionDay = null;
  try {
    if (store.getMeta(CHAT_META.enabled) === '0') enabled = false;
    const rawLast = Number(store.getMeta(CHAT_META.lastAt));
    if (Number.isFinite(rawLast) && rawLast > 0) lastAt = rawLast * 1000;
    const rawSent = readMetaJson(store, CHAT_META.sent, []);
    sentTimes = Array.isArray(rawSent)
      ? rawSent.map(Number).filter((value) => Number.isFinite(value) && value > 0)
      : [];
    const rawDay = store.getMeta(CHAT_META.interactionDay);
    interactionDay = typeof rawDay === 'string' && rawDay !== '' ? rawDay : null;
  } catch {
    // 读失败按「默认开启、无历史」处理，不阻断任何调度。
  }
  return { enabled, lastAt, sentTimes, interactionDay };
}

/**
 * 记录今天有过用户互动（当天只写一次）。
 * @param {object} state
 * @param {number} now
 */
function recordInteractionDay(state, now) {
  try {
    const day = zonedDayKey(now, state.config.timezone);
    if (state.store.getMeta(CHAT_META.interactionDay) === day) return;
    writeMeta(state.store, CHAT_META.interactionDay, day);
  } catch {
    // 互动记录失败不影响本轮对话。
  }
}

/**
 * 持久化闲聊开关（/别闲聊、/恢复闲聊）。
 * @param {object} state
 * @param {boolean} enabled
 */
function setChatEnabled(state, enabled) {
  if (state?.store) writeMeta(state.store, CHAT_META.enabled, enabled ? '1' : '0');
}

/**
 * 处理 /别闲聊 与 /恢复闲聊；返回给用户的确认文案。
 * @param {{state?: object, mode: 'on'|'off', now?: number}} input
 * @returns {string}
 */
function handleChatCommand({ state, mode } = {}) {
  const enabled = mode === 'on';
  setChatEnabled(state, enabled);
  return enabled ? '已恢复主动闲聊。' : '已关闭主动闲聊。';
}

/**
 * 补零。
 * @param {number} value
 * @returns {string}
 */
function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * 按配置时区格式化日期时间（状态命令展示用）。
 * @param {number} ms
 * @param {string} timeZone
 * @returns {string}
 */
function formatDateTime(ms, timeZone) {
  const parts = zonedParts(ms, timeZone);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/**
 * /状态 里的闲聊行：开关 + 最近一次时间。
 * @param {object} state
 * @param {number} now
 * @returns {string}
 */
function formatChatStatus(state, now) {
  const chat = chatStateOf(state);
  const last = chat.lastAt === null ? '无' : formatDateTime(chat.lastAt, state.config.timezone);
  return `闲聊：${chat.enabled ? '已开启' : '已关闭'} · 最近一次：${last}`;
}

/**
 * C5-H2：/状态 里的巩固模型行。同步展示，缺路由时在后台触发一次解析。
 *
 * 优先级与真实调用一致：宿主注入 → consolidation.model 配置 → 运行时自动选取。
 * 来源标注（V6-L1）：宿主注入 →「（宿主注入）」、配置 →「（配置）」、
 * 自动选取 →「（自动选取）」。能力位为 false、或探测后没有任何「有模型」的
 * provider 时显示「无可用模型」，并写一条节流后的失败事件供「最近失败」行展示。
 *
 * @param {object} state
 * @param {number} now
 * @returns {string}
 */
function formatConsolidationStatus(state, now) {
  if (typeof state.companion?.consolidationLlm === 'function') {
    state.llmRouteProbed = true;
    return '巩固：宿主注入模型（宿主注入）';
  }
  const configured = configuredLlmModel(state.config);
  if (!llmCapability(state)) {
    reportNoModelFailure(state, now);
    return '巩固：无可用模型';
  }
  const route = state.llmRoute;
  if (route?.source === 'runtime' && typeof route.provider === 'string') {
    return `巩固：${route.provider}/${route.model}（自动选取）`;
  }
  if (configured !== null) {
    return `巩固：${configured.provider}/${configured.model}（配置）`;
  }
  const lastAttemptAt = state.llmRouteLastAttemptAt;
  const stale = lastAttemptAt === null || now - Number(lastAttemptAt) >= LLM_NO_MODEL_RETRY_MS;
  if (!state.llmRouteProbed || stale) {
    void resolveLlmRoute(state).catch(() => {});
    if (!state.llmRouteProbed) return '巩固：解析中';
  }
  if (state.llmRouteRefreshing) return '巩固：解析中';
  reportNoModelFailure(state, now);
  return '巩固：无可用模型';
}

/**
 * C5-H1a：投递失败优先显示在 /状态 的「最近失败」行。
 *
 * `src/runtime/commands.js` 的 formatFailureStatus 只认巩固/job 失败；主动消息
 * 投递失败（FakeCtx/真实宿主 prompt 抛 TypeError 等）写在 memory_events 的
 * `reason='delivery_error'`。这里只在投递失败比巩固失败更新时替换那一行，
 * 不改写其它状态行，也不改动命令层（本卡范围外）。
 *
 * @param {object} store
 * @param {string} reply 命令层已生成的回复
 * @returns {string}
 */
function withDeliveryFailure(store, reply) {
  if (typeof reply !== 'string' || typeof store?.listEvents !== 'function') return reply;
  let rows = [];
  try {
    rows = store.listEvents({ limit: 200 });
  } catch {
    return reply;
  }
  let latestDelivery = null;
  let latestConsolidationFailure = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (latestDelivery === null && String(row?.reason ?? '') === DELIVERY_ERROR_KIND) {
      latestDelivery = row;
    }
    if (latestConsolidationFailure === null
      && (row?.reason === 'consolidation_failed' || row?.reason === 'consolidation_failed_final')) {
      latestConsolidationFailure = row;
    }
    if (latestDelivery !== null && latestConsolidationFailure !== null) break;
  }
  if (latestDelivery === null) return reply;
  // C5-H2：无可用模型是配置状态而非更新的运行失败；不要让 /状态 自己写的
  // no-model 事件遮住真实的投递失败（C5-H1a）。
  let consolidationDetail = latestConsolidationFailure?.detail_json;
  if (typeof consolidationDetail === 'string') {
    try {
      consolidationDetail = JSON.parse(consolidationDetail);
    } catch {
      consolidationDetail = null;
    }
  }
  if (consolidationDetail?.kind !== 'consolidation_no_model'
    && latestConsolidationFailure !== null
    && Number(latestConsolidationFailure.id) > Number(latestDelivery.id)) {
    return reply;
  }
  let detail = latestDelivery.detail_json;
  if (typeof detail === 'string') {
    try {
      detail = JSON.parse(detail);
    } catch {
      detail = null;
    }
  }
  const name = typeof detail?.errorName === 'string' && detail.errorName !== ''
    ? detail.errorName
    : 'Error';
  const message = typeof detail?.errorMessage === 'string' ? detail.errorMessage : '';
  const line = message === ''
    ? `最近失败：投递失败：${name}`
    : `最近失败：投递失败：${name}：${message}`;
  return reply.replace(/^最近失败：.*$/mu, () => line);
}

/**
 * 扫描到期承诺并入队：每条每天最多一次，逾期久的先入队。
 * @param {object} state
 * @returns {number} 本次入队条数
 */
function runCommitmentFollowups(state) {
  const { store, platform, proactive, config, metrics, card } = state;
  const now = platform.now();
  const timeZone = config.timezone;
  let rows;
  try {
    rows = scanCommitmentFollowups({ store, now, timeZone, scope: SCOPE });
  } catch (error) {
    platform.log('warn', '[dsh-companion] commitment scan failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
  if (rows.length === 0) return 0;

  // 安静时段不打扰：行保持 pending/snoozed（相当于留在待跟进 backlog），
  // 等安静结束后的第一个 reminders tick 再补发，避免跨日重复。
  if (isQuietAt(new Date(now), config)) {
    platform.log('debug', '[dsh-companion] commitment follow-ups deferred by quiet hours', {
      pending: rows.length,
    });
    return 0;
  }

  const dayKey = zonedDayKey(now, timeZone);
  const mark = store.db.prepare(
    'UPDATE reminders SET last_fire_key = ?, updated_at = unixepoch() WHERE id = ?',
  );
  let count = 0;
  for (const row of rows) {
    if (count >= COMMITMENT_MAX_FOLLOWUPS) break;
    const overdueDays = commitmentOverdueDays(row, { now });
    proactive?.enqueue({
      kind: 'reminder',
      // C5-H1a：承诺跟进同样是插件主动投递，正文带提醒前缀，requestId 按天稳定。
      text: `${REMINDER_TEXT_PREFIX}${followUpText({ card, reminder: row, overdueDays })}`,
      dedupeKey: `commitment:${row.id}:${dayKey}`,
      requestId: `companion-commitment:${row.id}:${dayKey}`,
      at: now,
    });
    mark.run(dayKey, row.id);
    try {
      store.appendEvent({
        at: Math.floor(now / 1000),
        action: 'USED',
        table_name: 'reminders',
        row_id: row.id,
        actor: 'scheduler',
        reason: COMMITMENT_FOLLOWUP_REASON,
        detail_json: commitmentAuditDetail(row),
      });
    } catch {
      // 审计失败不影响已经入队的跟进。
    }
    metrics?.inc('commitmentFollowups');
    count += 1;
  }
  if (count > 0) {
    platform.log('debug', '[dsh-companion] commitment follow-ups queued', { count, day: dayKey });
  }
  return count;
}

/**
 * 判断此刻能否发起轻量闲聊，并生成一条 5..10 句的主动消息。
 * 所有失败只记日志，绝不向外抛。
 * @param {object} state
 * @returns {Promise<{queued: boolean, reason?: string, sentences?: number}>}
 */
async function runLightChat(state) {
  const { store, platform, config, metrics, card } = state;
  const now = platform.now();
  const timeZone = config.timezone;
  const dayKey = zonedDayKey(now, timeZone);
  try {
    if (store.getMeta(CHAT_META.lastTryDay) === dayKey) {
      return { queued: false, reason: 'already_tried' };
    }
    const chat = chatStateOf(state);
    const verdict = chatEligibility({
      now,
      timeZone,
      enabled: chat.enabled,
      interactionDay: chat.interactionDay,
      lastChatAt: chat.lastAt === null ? null : Math.floor(chat.lastAt / 1000),
      sentTimes: chat.sentTimes,
      quiet: isQuietAt(new Date(now), config),
    });
    if (!verdict.ok) {
      platform.log('debug', '[dsh-companion] light chat skipped', { reason: verdict.reason });
      return { queued: false, reason: verdict.reason };
    }

    let recentTopics = [];
    try {
      recentTopics = store.listEpisodes({ scope: SCOPE, limit: 5 }).map((row) => ({
        title: typeof row.title === 'string' ? row.title : '',
        summary: typeof row.summary === 'string' ? row.summary : '',
      }));
    } catch {
      recentTopics = [];
    }

    let recallSummary = '';
    try {
      const recalled = await retrieveVectors(state, {
        store,
        query: recentTopics[0]?.title ?? '',
        scope: SCOPE,
        now,
        budgetTokens: 600,
        // A8⑥（v0.4.13）：生活类记忆条数由 recall.chatLimit 决定，默认 1。
        limit: state.config.recall?.chatLimit ?? 1,
        vector: vectorConfig(state),
      });
      recallSummary = recalled.items
        .map((item) => item.text)
        .filter((text) => typeof text === 'string' && text !== '')
        .join('\n');
    } catch {
      recallSummary = '';
    }

    const llm = await resolveChatLlm(state);
    if (typeof llm !== 'function') {
      if (!state.warnedNoChatLlm) {
        state.warnedNoChatLlm = true;
        platform.log('warn', '[dsh-companion] no LLM available for light chat');
      }
      return { queued: false, reason: 'no_llm' };
    }

    let raw;
    try {
      raw = await llm({ card, recentTopics, recallSummary, messageCount: 8 });
    } catch (error) {
      platform.log('warn', '[dsh-companion] light chat generation failed', {
        message: error instanceof Error ? error.message : String(error),
      });
      return { queued: false, reason: 'llm_failed' };
    }

    const normalized = normalizeChatText(typeof raw === 'string' ? raw : raw?.text, {
      bannedPhrases: renderBannedPhrases(card),
    });
    if (!normalized.ok) {
      platform.log('debug', '[dsh-companion] light chat rejected', {
        reason: normalized.reason,
        sentences: normalized.sentences,
      });
      writeMeta(store, CHAT_META.lastTryDay, dayKey);
      return { queued: false, reason: normalized.reason };
    }

    state.proactive?.enqueue({
      kind: 'chat',
      text: normalized.text,
      dedupeKey: `chat:${dayKey}`,
      // C5-H1a：主动闲聊也必须有稳定 requestId（同一天只投一次）。
      requestId: `companion-chat:${dayKey}:daily`,
      at: now,
    });
    writeMeta(store, CHAT_META.lastTryDay, dayKey);
    metrics?.inc('lightChatAttempts');
    platform.log('debug', '[dsh-companion] light chat queued', {
      sentences: normalized.sentences,
    });
    return { queued: true, sentences: normalized.sentences };
  } catch (error) {
    platform.log('warn', '[dsh-companion] light chat failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return { queued: false, reason: 'error' };
  }
}

/**
 * 统计 proactive 实际投出的聊天，更新最近一次时间与 7 天历史。
 * @param {object} state
 * @param {unknown} report proactive.flush 的返回值
 * @returns {number}
 */
function recordChatDelivery(state, report) {
  try {
    const items = Array.isArray(report?.items) ? report.items : [];
    if (!items.some((item) => item?.kind === 'chat')) return 0;
    const { store, platform, metrics } = state;
    const nowSeconds = Math.floor(platform.now() / 1000);
    const rawSent = readMetaJson(store, CHAT_META.sent, []);
    const sent = Array.isArray(rawSent)
      ? rawSent.map(Number).filter((value) => Number.isFinite(value) && value > 0)
      : [];
    sent.push(nowSeconds);
    const pruned = sent.filter((value) => value >= nowSeconds - CHAT_HISTORY_SECONDS);
    writeMeta(store, CHAT_META.lastAt, String(nowSeconds));
    writeMeta(store, CHAT_META.sent, JSON.stringify(pruned));
    metrics?.inc('lightChats');
    return 1;
  } catch {
    return 0;
  }
}

/** 从 proactive.flush 的 report 里取可用于去重的失败原因。 */
function describeDeliveryFailure(report) {
  const error = report?.error;
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error !== null && error !== undefined) return String(error);
  const failed = Number(report?.failed);
  return Number.isFinite(failed) && failed > 0 ? `failed=${failed}` : null;
}

/**
 * C5-M2：投递失败原因用 warn（web 宿主只显示 info+），同一原因只打一次；
 * 一次成功 flush 视为状态恢复，清空去重键。/状态 的「最近失败」仍由事件表驱动。
 */
function logDeliveryReport(state, report) {
  try {
    const reason = describeDeliveryFailure(report);
    if (reason === null) {
      // 只有真正投出过消息才算恢复；另一条队列的空 flush 不能清掉去重键。
      if (Number(report?.sent) > 0) state.deliveryWarnReason = null;
      return;
    }
    if (state.deliveryWarnReason === reason) return;
    state.deliveryWarnReason = reason;
    state.platform.log('warn', '[dsh-companion] proactive delivery failed', {
      reason,
      failed: Number(report?.failed) || 0,
      deferred: Number(report?.deferred) || 0,
    });
  } catch {
    // 日志失败绝不能影响调度。
  }
}

/**
 * 解析闲聊模型：优先宿主 hook，其次复用巩固模型的同一套路由解析
 * （C5-H2：consolidation.model → 运行时探测；否定结果不缓存）。
 * @param {object} state
 * @returns {Promise<Function|null>}
 */
async function resolveChatLlm(state) {
  const hook = state.companion?.chatLlm;
  if (typeof hook === 'function') {
    state.chatLlmRoute = { kind: 'hook' };
    state.chatLlm = async (input) => hook(input);
    return state.chatLlm;
  }
  const route = await resolveLlmRoute(state);
  if (route === null || typeof route.provider !== 'string') {
    state.chatLlm = null;
    state.chatLlmRoute = null;
    return null;
  }
  const { provider, model } = route;
  state.chatLlmRoute = { provider, model, source: route.source };
  state.chatLlm = async (input) => {
    let usage = null;
    const text = await state.platform.complete({
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: buildChatPrompt(input) }] }],
      onUsage: (value) => {
        usage = value;
      },
    });
    // A1：闲聊轮单独入账。
    recordModelUsage(state, { source: 'smalltalk', scope: 'main', usage });
    return text;
  };
  return state.chatLlm;
}

/**
 * 备份 SQLite 主库：checkpoint → 复制为 `<db>.<YYYY-MM-DD>.bak`，
 * 只保留最近 7 份；失败写 scheduler_jobs 审计事件（L2）。
 * @param {object} state
 * @returns {string|null} 备份路径
 */
function backupDatabase(state) {
  const { store, platform } = state;
  if (store.dbPath === ':memory:') return null;
  const now = platform.now();
  const stamp = zonedDayKey(now, state.config.timezone);
  const dir = dirname(store.dbPath);
  const base = basename(store.dbPath);
  const target = join(dir, `${base}.${stamp}.bak`);

  try {
    mkdirSync(dir, { recursive: true });
    try {
      store.db.exec('PRAGMA wal_checkpoint(FULL)');
    } catch {
      // checkpoint 失败不阻断复制；主库仍可能包含大部分已提交数据。
    }
    copyFileSync(store.dbPath, target);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    platform.log('error', '[dsh-companion] backup failed', { path: target, message });
    try {
      store.appendEvent({
        at: Math.floor(now / 1000),
        action: 'USED',
        table_name: 'scheduler_jobs',
        row_id: 'backup',
        actor: 'scheduler',
        reason: 'backup_failed',
        detail_json: { message, path: target },
      });
    } catch {
      // 审计失败不影响把错误上抛给调度器。
    }
    // t17：备份失败必须让 scheduler 记录 job_error/last_error，并在次日重试；
    // 不能在这里吞掉（只写审计会让调度器误以为成功）。
    throw error;
  }

  try {
    const prefix = `${base}.`;
    const backups = readdirSync(dir)
      .filter((file) => file.startsWith(prefix) && file.endsWith('.bak'))
      .sort();
    for (const file of backups.slice(0, Math.max(0, backups.length - BACKUP_KEEP))) {
      try {
        unlinkSync(join(dir, file));
      } catch {
        // 单个旧备份删除失败不阻断本次备份。
      }
    }
  } catch (error) {
    platform.log('warn', '[dsh-companion] backup rotation failed', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  platform.log('info', '[dsh-companion] backup done', { path: target });
  return target;
}

/**
 * 冻结空闲线程，并归档对应会话（platform 支持 archiveSession 时）。
 * @param {Store} store
 * @param {object} platform
 * @param {object} config
 */
async function freezeThreads(store, platform, config) {
  const activeBefore = new Set(store.listThreads({ status: 'active', limit: 500 }).map((row) => row.key));
  const frozen = threadRegistry.freezeIdleThreads(store, platform.now(), config.threadIdleDays);
  if (frozen === 0 || !platform.capabilities.archive) return;
  for (const thread of store.listThreads({ status: 'archived', limit: 500 })) {
    if (!activeBefore.has(thread.key)) continue;
    try {
      await platform.archiveSession(thread.session_id, { stopActivity: true });
    } catch (error) {
      platform.log('warn', '[dsh-companion] archive thread session failed', {
        key: thread.key,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// ---------------------------------------------------------------- 小工具

/**
 * @param {Store} store
 * @param {string} scope
 * @param {number} uptoSeq
 * @returns {object|null}
 */
function findConsolidation(store, scope, uptoSeq) {
  return store.db.prepare(
    `SELECT * FROM consolidations
      WHERE scope = ? AND upto_seq = ? AND kind = 'nap'
      ORDER BY started_at DESC LIMIT 1`,
  ).get(scope, uptoSeq) ?? null;
}

/**
 * turn 标识：优先 payload.turn；对象取 id，否则 JSON 化。
 * @param {object} payload
 * @returns {string|null}
 */
function turnKeyOf(payload) {
  const turn = payload?.turn;
  if (turn === undefined || turn === null) return null;
  if (typeof turn === 'object') {
    if (turn.id !== undefined && turn.id !== null) return `turn:${String(turn.id)}`;
    try {
      return `turn:${JSON.stringify(turn)}`;
    } catch {
      return null;
    }
  }
  return `turn:${String(turn)}`;
}

/**
 * 把平台 payload.messages 的两种形态（role 消息数组 / 裸内容块数组）统一成文本行。
 * @param {unknown[]} messages
 * @returns {{role: string, text: string}[]}
 */
function textRows(messages) {
  if (!Array.isArray(messages)) return [];
  const rows = [];
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    // 召回/命令提示注入块回灌后也是 user/message，但不是用户发言（V3-H1 + V3-L3）。
    if (isInjectedMessage(message)) continue;
    const role = typeof message.role === 'string' ? message.role : 'user';
    // SA-H1：子代理消息只透传 source.kind（不扩行结构），供 lastUserText 精确跳过。
    const sourceKind = message.source?.kind === SUBAGENT_SETTLED_SOURCE_KIND
      || message.source?.kind === AGENT_MESSAGE_SOURCE_KIND
      ? message.source.kind
      : null;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== 'text' || typeof block.text !== 'string') continue;
        // V71-H1：IM 合并消息把信封和正文放在同一条 user 消息里，入行前先剥信封。
        const text = role === 'user' ? stripImEnvelopes(block.text).text : block.text;
        if (text.trim() === '') continue;
        rows.push(sourceKind === null ? { role, text } : { role, text, sourceKind });
      }
      continue;
    }
    if (message.type === 'text' && typeof message.text === 'string') {
      const text = role === 'user' ? stripImEnvelopes(message.text).text : message.text;
      if (text.trim() === '') continue;
      rows.push(sourceKind === null ? { role, text } : { role, text, sourceKind });
    }
  }
  return rows;
}

/**
 * 取本批最后一条 user 文本（跳过注入块）。
 * @param {unknown[]} messages
 * @returns {string}
 */
function lastUserText(messages) {
  const rows = textRows(messages);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.role !== 'user') continue;
    // SA-H1：子代理结案通知 / agent relay 消息没有前缀特征，只能按 source.kind 排除，
    // 否则它们会变成情绪判定与召回的 query 取值。前缀回退保持不动。
    if (row.sourceKind === SUBAGENT_SETTLED_SOURCE_KIND || row.sourceKind === AGENT_MESSAGE_SOURCE_KIND) continue;
    // SA-B3（阶段 4）：子代理回执投回主会话，同样不是用户发言。
    if (row.sourceKind === TASK_RECEIPT_SOURCE_KIND) continue;
    const text = row.text.trim();
    // C5-H1a：主动投递的提醒正文没有 source 可查，按正文前缀兜底排除，
    // 避免它被当成召回查询（lastUserText）或交互日记录的唯一输入。
    if (
      text === ''
      || text.startsWith(RECALL_MARKER)
      || text.startsWith(EMOTION_PROMPT_PREFIX)
      || text.startsWith(REMINDER_TEXT_PREFIX)
      || text.startsWith(REMINDER_TASK_PREFIX)
    ) continue;
    return text;
  }
  return '';
}

/**
 * 转录里最近一条非空 assistant 文本。
 * @param {{role: string, text: string}[]} transcript
 * @returns {string}
 */
function lastAssistantText(transcript) {
  if (!Array.isArray(transcript)) return '';
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const row = transcript[index];
    if (row?.role !== 'assistant') continue;
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    if (text !== '') return text;
  }
  return '';
}

/**
 * 转录里 assistant 消息条数（用于判断注入后是否出现了新回复）。
 * @param {{role: string}[]} transcript
 * @returns {number}
 */
function countAssistantRows(transcript) {
  if (!Array.isArray(transcript)) return 0;
  let count = 0;
  for (const row of transcript) {
    if (row?.role === 'assistant') count += 1;
  }
  return count;
}

/**
 * 末条消息是否工具结果（工具调用后不再注入召回）。
 * @param {unknown[]} messages
 * @returns {boolean}
 */
function isToolTail(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const last = messages[messages.length - 1];
  if (last === null || typeof last !== 'object') return false;
  if (last.role === 'tool') return true;
  if (last.type === 'tool-result' || last.type === 'tool-call') return true;
  const blocks = Array.isArray(last.content) ? last.content : [];
  return blocks.some((block) => block?.type === 'tool-result' || block?.type === 'tool-call');
}

/**
 * 切换当前 scope 的转录视图：先把上一个 scope 的转录存回 Map。
 * @param {object} state
 * @param {string} scope
 */
function activateScopeTranscript(state, scope) {
  if (!(state.transcriptByScope instanceof Map)) state.transcriptByScope = new Map();
  if (state.transcriptScope === scope) return;
  state.transcriptByScope.set(state.transcriptScope ?? SCOPE, state.transcript);
  state.transcript = state.transcriptByScope.get(scope) ?? [];
  state.transcriptScope = scope;
}

/**
 * 转录快照：最近 N 条文本消息，截断到 N 字符。
 * @param {object} state
 * @param {unknown[]} messages
 */
function captureTranscript(state, messages) {
  const rows = [];
  for (const row of textRows(messages)) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const text = row.text.trim();
    if (
      text === ''
      || text.startsWith(RECALL_MARKER)
      || text.startsWith(EMOTION_PROMPT_PREFIX)
    ) continue;
    rows.push({ role: row.role, text });
  }
  const tail = rows.slice(-TRANSCRIPT_MAX_MESSAGES);
  const joined = [];
  let budget = TRANSCRIPT_MAX_CHARS;
  for (let index = tail.length - 1; index >= 0 && budget > 0; index -= 1) {
    const row = tail[index];
    const text = row.text.length > budget ? row.text.slice(row.text.length - budget) : row.text;
    joined.unshift({ role: row.role, text });
    budget -= text.length;
  }
  state.transcript = joined;
}

/** @param {object} payload @returns {string|null} */
function sessionIdOf(payload) {
  const id = payload?.agent?.session?.id ?? payload?.agent?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * 秒/毫秒统一成毫秒。
 * @param {number|Date|null|undefined} value
 * @returns {number|null}
 */
function toMillis(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.abs(num) < 1e11 ? Math.round(num * 1000) : Math.round(num);
}

// -------------------------------------------------------------- P1-a 记忆治理

/** `/记忆` 每页条数。 */
const MEMORY_PAGE_SIZE = 20;
/** `/记忆` 旧子命令：拦截器返回 null，交给 commands.js 保持原行为。 */
const LEGACY_MEMORY_VERBS = Object.freeze(['忘掉', '彻底忘掉', '置顶', '取消置顶']);

/**
 * 删除某条 fact 的 FTS 行（治理/编辑后调用；updateFact 会重刷 FTS）。
 * @param {Store} store
 * @param {string} id
 */
function deleteFactFtsRow(store, id) {
  store.db
    .prepare('DELETE FROM fts_facts WHERE rowid = (SELECT rowid FROM facts WHERE id = ?)')
    .run(id);
}

/**
 * 按需追加 sensitive 列（幂等；只加列，不动既有列）。
 * @param {Store} store
 */
function ensureSensitiveColumn(store) {
  const columns = store.db.prepare('PRAGMA table_info(facts)').all();
  if (columns.some((column) => column.name === 'sensitive')) return;
  store.db.exec('ALTER TABLE facts ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0');
}

/**
 * 解析 `/记忆` 的参数：页码 + 关键词。
 * @param {string} text
 * @returns {{page: number, keyword: string}}
 */
function parseMemoryPage(text) {
  const words = [];
  let page = 1;
  const tokens = String(text ?? '').split(/\s+/u).filter(Boolean);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const inline = /^--page=(\d+)$/u.exec(token);
    if (inline !== null) {
      page = Math.max(1, Number(inline[1]));
      continue;
    }
    if (token === '--page') {
      const next = Number(tokens[index + 1]);
      if (Number.isFinite(next)) {
        page = Math.max(1, Math.trunc(next));
        index += 1;
      }
      continue;
    }
    const chinese = /^第(\d+)页$/u.exec(token);
    if (chinese !== null) {
      page = Math.max(1, Number(chinese[1]));
      continue;
    }
    words.push(token);
  }
  return { page, keyword: words.join(' ').trim() };
}

/**
 * 记忆列表文本：按 kind 分组、关键词过滤、每页最多 20 条。
 * @param {{store: Store, scope: string, text: string, timeZone: string}} input
 * @returns {string}
 */
function formatMemoryList({ store, scope, text, timeZone }) {
  const { page, keyword } = parseMemoryPage(text);
  const needle = keyword.toLowerCase();
  const rows = store.db
    .prepare(
      `SELECT * FROM facts
        WHERE scope = ? AND status = 'active' AND deleted_at IS NULL
        ORDER BY kind ASC, observed_at DESC, id ASC`,
    )
    .all(scope);
  const matched = needle === ''
    ? rows
    : rows.filter((fact) => [
      fact.statement,
      fact.subject_text,
      fact.predicate,
      fact.object_text,
    ].some((part) => String(part ?? '').toLowerCase().includes(needle)));

  const title = keyword === ''
    ? `记忆（共 ${matched.length} 条）`
    : `记忆（匹配「${keyword}」共 ${matched.length} 条）`;
  if (matched.length === 0) {
    return keyword === '' ? `${title}\n\n还没有记忆。` : `${title}\n\n没有匹配的记忆。`;
  }

  const pages = Math.max(1, Math.ceil(matched.length / MEMORY_PAGE_SIZE));
  const current = Math.min(page, pages);
  const start = (current - 1) * MEMORY_PAGE_SIZE;
  const pageRows = matched.slice(start, start + MEMORY_PAGE_SIZE);
  const lines = [`${title} · 第 ${current}/${pages} 页`];
  let lastKind = null;
  for (const fact of pageRows) {
    const kind = String(fact.kind ?? 'other');
    if (kind !== lastKind) {
      lines.push('', `[${kind}]`);
      lastKind = kind;
    }
    const source = String(fact.source_kind ?? 'unknown');
    const at = zonedDayKey(toMillis(fact.observed_at), timeZone);
    const marks = [];
    if (fact.sensitive === 1) marks.push('敏感');
    if (fact.privacy === 'secret') marks.push('secret');
    const suffix = marks.length === 0 ? '' : `（${marks.join('/')}）`;
    lines.push(`- ${fact.id} · ${source} · ${at}${suffix}`);
    lines.push(`  ${String(fact.statement ?? '').replace(/\s+/gu, ' ').trim()}`);
  }
  const remaining = matched.length - start - pageRows.length;
  if (remaining > 0) {
    lines.push('', `还有 ${remaining} 条；用关键词或 --page 继续查看。`);
  }
  return lines.join('\n');
}

/**
 * `/记忆 治理` 的摘要文本。
 * @param {{store: Store, scope: string, now: number, dryRun: boolean}} input
 * @returns {string}
 */
function formatGovernance({ store, scope, now, dryRun }) {
  const result = applyGovernance({ store, scope, now, dryRun });
  const lines = [
    `记忆治理（${dryRun ? 'dry-run，不写库' : '已应用'}）`,
    `重复 ${result.counts.duplicates} 组 · 冲突 ${result.counts.conflicts} 组 · 过期 ${result.counts.stale} 条 · 敏感 ${result.counts.sensitive} 条`,
  ];
  if (result.duplicates.length > 0) {
    lines.push('重复（保留 ← 降级）：');
    for (const item of result.duplicates) lines.push(`- ${item.keepId} ← ${item.dropId}（${item.score.toFixed(2)}）`);
  }
  if (result.conflicts.length > 0) {
    lines.push('冲突：');
    for (const item of result.conflicts) {
      lines.push(`- ${item.subject ?? '(无 subject)'} / ${item.predicate ?? '(无 predicate)'}：${item.factIds.join(', ')}`);
    }
  }
  if (result.applied.superseded.length > 0) lines.push(`已降级：${result.applied.superseded.join(', ')}`);
  if (result.applied.sensitive.length > 0) lines.push(`已标记敏感：${result.applied.sensitive.join(', ')}`);
  if (dryRun) lines.push('加 --dry-run 之外的写法（/记忆 治理）才会真正应用。');
  return lines.join('\n');
}

/**
 * 去掉抽取文本两端的空白与标点；只用于「值」的边界收敛。
 * @param {unknown} text
 * @returns {string}
 */
function trimExtractionEdges(text) {
  return String(text ?? '')
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '')
    .trim();
}

/**
 * V3-M4：按编辑后的 statement 重抽事实字段（保守规则，不做 NLP）。
 *
 * 旧实现只替换 `statement`，`subject_text`/`predicate`/`object_text` 沿用旧行，
 * 于是治理去重、冲突分组与 FTS/向量索引都还停在旧值（真机实测：改
 * 「下周四去杭州」后 object_text 仍是「杭州出差」，旧值还能被搜到）。
 *
 * 保守规则：
 * - `subject_text` 沿用旧值：用户改的是内容，不推断主体变化；
 * - `predicate` 沿用旧值：自由文本里没有可靠的关系词，凭空猜会把治理分组打散；
 * - `object_text` 取「新 statement 去掉可复用前缀」后的剩余部分。前缀优先用
 *   「旧 statement 中旧 object_text 之前的部分」（旧值由抽取产生，它的位置正好
 *   划出主体+关系与值的边界），例如「下周四去杭州出差」的 object_text 是
 *   「杭州出差」，边界为「下周四去」，故改成「下周四去杭州」得到「杭州」；
 *   旧 object 缺失时依次回退到 `subject_text`、旧 `predicate`（memory_write 的
 *   模板词，如「记住」），取能匹配上的最长前缀；
 * - 句子没变时保留旧 object_text（纯审计场景不该把值清空）；
 * - 去前缀后为空、或整句与旧句子没有任何可复用前缀（换成了完全无关的说法），
 *   视为抽不出：`object_text = null`，由调用方在 EDIT 审计里标 `reextracted: false`。
 *
 * @param {object} oldFact 旧 facts 行（需含 statement/subject_text/predicate/object_text）
 * @param {string} statement 编辑后的新内容
 * @returns {{subject_text: string, predicate: string, object_text: string|null,
 *            extracted: boolean, unchanged: boolean}}
 */
export function reextractFactFields(oldFact, statement) {
  const subject = String(oldFact?.subject_text ?? '');
  const predicate = String(oldFact?.predicate ?? '');
  const oldStatement = String(oldFact?.statement ?? '').trim();
  const nextStatement = String(statement ?? '').trim();
  if (nextStatement !== '' && nextStatement === oldStatement) {
    return {
      subject_text: subject,
      predicate,
      object_text: oldFact?.object_text ?? null,
      extracted: true,
      unchanged: true,
    };
  }
  const miss = {
    subject_text: subject,
    predicate,
    object_text: null,
    extracted: false,
    unchanged: false,
  };
  if (nextStatement === '') return miss;

  // 前缀边界优先取「旧 statement 中旧 object_text 之前的部分」：旧值是抽取出来的，
  // 它出现的位置正好划出「主体 + 关系」与「值」的边界（「下周四去杭州出差」的
  // object_text 是「杭州出差」，边界就是「下周四去」）。旧 object 缺失时依次
  // 回退到 subject 与 predicate（memory_write 模板词，如「记住」）。
  const oldObject = trimExtractionEdges(oldFact?.object_text ?? '');
  const boundaries = [];
  if (oldObject !== '') {
    const at = oldStatement.indexOf(oldObject);
    if (at > 0) boundaries.push(trimExtractionEdges(oldStatement.slice(0, at)));
  }
  if (subject !== '') boundaries.push(trimExtractionEdges(subject));
  if (predicate !== '') boundaries.push(trimExtractionEdges(predicate));
  const usable = boundaries
    .filter((prefix) => prefix !== ''
      && prefix.length < nextStatement.length
      && nextStatement.startsWith(prefix))
    .sort((left, right) => right.length - left.length);
  // 没有任何可复用前缀（换成了完全无关的说法），说明抽不出值。
  if (usable.length === 0) return miss;
  const objectText = trimExtractionEdges(nextStatement.slice(usable[0].length));
  if (objectText === '') return miss;
  return { subject_text: subject, predicate, object_text: objectText, extracted: true, unchanged: false };
}

/**
 * 编辑一条长期记忆：新内容以新 id 生效，旧条 superseded_by 指向新条。
 *
 * @param {{store: Store, scope?: string, id: string, statement: string,
 *          now?: number|Date}} input
 * @returns {{ok: boolean, id?: string, supersededId?: string, reason?: string, message?: string}}
 */
export function editMemoryFact({ store, scope = SCOPE, id, statement, now = Date.now() } = {}) {
  if (typeof id !== 'string' || id.trim() === '') {
    return { ok: false, reason: 'invalid_id', message: '记忆 id 不能为空' };
  }
  if (typeof statement !== 'string' || statement.trim() === '') {
    return { ok: false, reason: 'invalid_statement', message: '新内容不能为空' };
  }
  const confidence = store.getFact?.(id);
  if (confidence === null || confidence === undefined) {
    return { ok: false, reason: 'not_found', message: `没有找到记忆 ${id}` };
  }
  if (confidence.scope !== scope) {
    return { ok: false, reason: 'scope_denied', message: `记忆 ${id} 不在当前作用域` };
  }
  if (confidence.deleted_at !== null || confidence.status !== 'active') {
    return { ok: false, reason: 'not_active', message: `记忆 ${id} 不是 active 状态` };
  }
  // M1（v0.7.17）：pinned 事实不允许被 update 取代（用户红线）。要换内容先显式改
  // salience，避免一次「改措辞」把长期置顶的约束悄悄换成新表述。
  if (confidence.salience === 'pinned') {
    return { ok: false, reason: 'pinned', message: 'pinned 记忆不允许被 update 取代，请先显式改 salience' };
  }

  const nowMs = toMillis(now);
  const atSeconds = Math.floor(nowMs / 1000);
  const nextStatement = statement.trim();
  // V3-M4：按新 statement 重抽内容字段，避免旧 object_text 继续参与检索与治理。
  const fields = reextractFactFields(confidence, nextStatement);
  const markSensitive = confidence.sensitive === 1 || isSensitiveText(nextStatement);
  let newId = null;
  try {
    store.transaction(() => {
      const inserted = store.insertFact({
        scope,
        kind: confidence.kind,
        subject_id: confidence.subject_id,
        subject_text: fields.subject_text,
        predicate: fields.predicate,
        object_text: fields.object_text,
        statement: nextStatement,
        source_kind: confidence.source_kind,
        source_episode_id: confidence.source_episode_id,
        source_excerpt: confidence.source_excerpt,
        salience: confidence.salience,
        privacy: confidence.privacy,
        observed_at: atSeconds,
        valid_from: atSeconds,
        strength_days: confidence.salience === 'pinned' ? null : confidence.strength_days,
        last_reinforced_at: confidence.last_reinforced_at ?? null,
        recall_count: 0,
        fidelity: confidence.fidelity,
        status: 'active',
      });
      newId = inserted.id;
      // W5：用户纠正旧事实即「漏·纠正」；已有首次样本时不覆盖。
      store.markFirstReneed?.(id, { at: atSeconds, tier: 'miss', kind: 'correction' });
      store.updateFact(id, { status: 'superseded', superseded_by: newId });
      deleteFactFtsRow(store, id);
      if (markSensitive) {
        ensureSensitiveColumn(store);
        store.db.prepare('UPDATE facts SET sensitive = 1 WHERE id = ?').run(newId);
        // 重建（而不是只删 FTS）：sensitive 列出现后向量投影也必须按新值重算并清掉。
        store.updateFact(newId, {});
        deleteFactFtsRow(store, newId);
      }
      appendEventWithAction(store, {
        action: 'EDIT',
        tableName: 'facts',
        rowId: newId,
        actor: 'user',
        reason: 'memory_update',
        at: nowMs,
        // V3-M4：审计里标出这是编辑，以及内容字段是否抽得出来（抽不出即 object_text=NULL）。
        detail: {
          from: id,
          to: newId,
          edited: true,
          reextracted: fields.extracted,
        },
      });
    });
  } catch (error) {
    return {
      ok: false,
      reason: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    ok: true,
    id: newId,
    supersededId: id,
    reextracted: fields.extracted,
    objectText: fields.object_text,
  };
}

/**
 * `/记忆` 的新子命令；返回 null 时交给旧 handleCommand（忘掉/置顶等）。
 *
 * @param {{text: string, store: Store, now?: number, scope?: string, timeZone?: string,
 *          cwd?: string, dir?: string}} input
 * @returns {string|null}
 * @param {() => string} [backfillPreview] H1-A：`/记忆 回填` 的只读预演渲染
 * @param {() => string} [surfaceDiagnostics] H1：`/记忆 诊断 配平` 的只读诊断
 */
export function handleMemoryCommand({
  text,
  store,
  now = Date.now(),
  scope = SCOPE,
  timeZone,
  cwd,
  dir,
  backfillPreview,
  surfaceDiagnostics,
} = {}) {
  const body = String(text ?? '').replace(/^\/记忆/u, '').trim();
  const [verb] = body.split(/\s+/u);
  if (body === '' || verb === '列表' || verb === 'list') {
    const keyword = body === '' ? '' : body.slice(verb.length).trim();
    return formatMemoryList({ store, scope, text: keyword, timeZone: timeZone ?? 'Asia/Shanghai' });
  }
  if (verb === '改' || verb === 'edit') {
    const rest = body.slice(verb.length).trim();
    const matched = /^(\S+)\s+([\s\S]+)$/u.exec(rest);
    if (matched === null) return '用法：/记忆 改 <id> <新内容>';
    const result = editMemoryFact({ store, scope, id: matched[1], statement: matched[2], now });
    if (result.ok) return `已更新记忆：${result.supersededId} → ${result.id}`;
    return `修改失败：${result.message ?? result.reason}`;
  }
  if (verb === '治理' || verb === 'govern') {
    const dryRun = body.includes('--dry-run');
    return formatGovernance({ store, scope, now: toMillis(now), dryRun });
  }
  if (verb === '导出' || verb === 'export') {
    const format = body.slice(verb.length).trim();
    if (format !== '' && format !== 'md' && format !== 'json') {
      return '用法：/记忆 导出 [md|json]';
    }
    const targetDir = dir ?? join(cwd ?? process.cwd(), '.data', 'export');
    const result = exportAll({
      store,
      scope,
      format: format === 'md' ? 'md' : 'json',
      dir: targetDir,
      now: toMillis(now),
    });
    return [
      `已导出记忆（${result.format}）：facts=${result.counts.facts} · episodes=${result.counts.episodes} · reminders=${result.counts.reminders} · threads=${result.counts.threads}`,
      `文件：${result.path}`,
    ].join('\n');
  }
  // L120-L1：周报改由插件出数（事实/情景/提醒/巩固状态直接查库），模型只做解读。
  if (verb === '周报' || verb === 'weekly') {
    const report = buildWeeklyMemoryReport({
      store,
      scope,
      timeZone: timeZone ?? 'Asia/Shanghai',
      now: toMillis(now),
    });
    return report.text;
  }
  // H1-A（v0.7.17）：回填预演只读——选区/估算都在 session/backfill.js 里算好，
  // 这里只负责渲染；不写库、不推进游标、不调模型。
  if (verb === '回填' || verb === 'backfill') {
    if (typeof backfillPreview === 'function') return backfillPreview();
    return '回填预演：当前环境不可用（缺少会话 surface 或未接线）。';
  }
  if (verb === '诊断' || verb === 'diagnose') {
    const rest = body.slice(verb.length).trim();
    if (rest !== '配平' && rest !== 'pairing') return '用法：/记忆 诊断 配平（无参数）';
    if (typeof surfaceDiagnostics === 'function') return surfaceDiagnostics();
    return '配平诊断：当前环境不可用（缺少会话 surface 或未接线）。';
  }

  if (LEGACY_MEMORY_VERBS.includes(verb)) return null;
  return formatMemoryList({ store, scope, text: body, timeZone: timeZone ?? 'Asia/Shanghai' });
}

/**
 * memory_update 工具执行体。
 * @param {{store: Store, scope: string|null|undefined, args: object, now?: number}} input
 * @returns {object}
 */
export function updateMemoryTool({ store, scope, args, now = Date.now() } = {}) {
  if (scope === null) return { ok: false, reason: 'scope_denied', message: 'subagent 会话不能修改记忆' };
  return editMemoryFact({
    store,
    scope: scope ?? SCOPE,
    id: args?.id,
    statement: args?.statement,
    now,
  });
}

/**
 * 工具结果的文本渲染；无法序列化时退回 String。
 * @param {unknown} value
 * @returns {string}
 */
function renderToolValue(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export {
  // H1-B（v0.7.17）：历史回填的纯函数与两段式执行器，仅为单测可达（非公开 API）。
  advanceBackfillCursor,
  backfillChunkConsolidated,
  backfillKeyCollision,
  dedupeJudgeStatusOf,
  handleBackfillCollision,
  backfillRegionText,
  maybeBackfill,
  pendingBackfillOf,
  runBackfillCompaction,
  runBackfillJob,
  captureTranscript,
  // R22-H1（v0.7.13）：生产接线层（scheduler 注入 + 回执入队），仅为单测可达（非公开 API）。
  deliverTaskReceipt,
  expireStaleReminders,
  // D21-M1（v0.7.10）：小区间累积 pending 的两个纯函数，仅为单测可达（非公开 API）。
  forgetPendingCompact,
  formatChatStatus,
  governDedupeAuto,
  handleChatCommand,
  // SA-H1（v0.7.7）：子代理消息隔离的三处判定，仅为单测可达（非公开 API）。
  hasRealUserInput,
  isInjectedMessage,
  isPluginNotice,
  lastUserText,
  // R22-H1/M1（v0.7.13）：回执通道、会话 notice 与投递记录，仅为单测可达（非公开 API）。
  deliverProactiveItem,
  deliverSessionNotice,
  initReceiptChannel,
  noticeSummaryOf,
  // P1（v0.7.15）：回执只交主会话，dsh-im 直发（sendReceiptViaIm）已删除。
  recordTaskReceiptDelivery,
  TASK_RECEIPT_SOURCE_KIND,
  // L1（v0.7.15）：回执通道状态行、bg 兜底终态映射，仅为单测可达（非公开 API）。
  bgFallbackTaskStatus,
  /** N3（v0.7.16）：唤醒路径与兜底路径的互斥语义，仅为单测可达（非公开 API）。 */
  wakeBgJob,
  deliverBgFallback,
  // D21-M1（v0.7.10）：巩固区间合并入 pending，仅为单测可达（非公开 API）。
  rememberConsolidatedRegion,
  // H1（v0.7.22）：选区自愈/缺文本跳过，仅为单测可达（非公开 API）。
  selectConsolidationRegion,
  formatSurfacePairingDiagnostic,
  deepConsolidate,
  runDeepSleep,
  executeConsolidationJob,
  runCommitmentFollowups,
  runLightChat,
  stripImEnvelopes,
};
