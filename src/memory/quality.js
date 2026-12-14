/**
 * M2（v0.7.22）：低价值记忆的保守过滤。
 *
 * 只挡形态明确、可解释的垃圾内容；正常偏好（例如用户亲口说“不想生成图片”）
 * 不在这里被一刀切，避免把真实记忆误伤掉。
 */

const TIME_CONTEXT_TITLE = /\btime[\s_-]*context\b/iu;
const TIME_CONTEXT_ZH_TITLE = /^(?:当前|系统)?时间(?:上下文|信息|背景)(?:记录)?$/u;
const TOOL_ONLY_TITLE = /^(?:仅?工具调用(?:记录)?|工具(?:调用)?日志|调用日志|tool[\s_-]*(?:calls?|use|results?)(?:\s+only)?)$/iu;
const ROLE_PREFIX = /^(?:user|assistant|tool|system)\s*[:：]\s*/gimu;
const TOOL_MARKER = /\[tool[\s_-]*(?:call|result)[^\]]*\]/giu;
const TOOL_WORD = /\b(?:tool[\s_-]*call|tool[\s_-]*result)\b/giu;

/**
 * 这条事实是不是「助手拒绝生成某内容」一类的一次性过程状态。
 *
 * 只对巩固/推断出来的事实生效；用户通过 memory_write 亲口写入的偏好
 * （source_kind='user_explicit'）永远不在这里被过滤。英文也认常见的
 * refused/declined/unable + generate 组合。
 * @param {{statement?: unknown, subject_text?: unknown, object_text?: unknown,
 *          source_kind?: unknown}|null|undefined} fact
 * @returns {boolean}
 */
export function isRefusalGeneratedFact(fact) {
  if (fact === null || typeof fact !== 'object') return false;
  const source = typeof fact.source_kind === 'string' ? fact.source_kind : '';
  if (source !== 'consolidated' && source !== 'inferred') return false;
  const text = `${fact.statement ?? ''}\n${fact.subject_text ?? ''}\n${fact.object_text ?? ''}`;
  if (text.trim() === '') return false;
  if (/(?:拒绝|无法|不能|未能|不予|不再)[^。！？\n]{0,12}(?:生成|输出|提供|绘制|创作)/u.test(text)) {
    return true;
  }
  return /(?:refus(?:e|ed|al)|declin(?:e|ed)|unable|can(?:not|'t))\s+(?:to\s+)?(?:generate|produce|create|output)/iu.test(text);
}

/**
 * 情景是否只有工具调用痕迹，或标题只是 time context 之类的环境快照。
 * @param {{title?: unknown, summary?: unknown}|null|undefined} episode
 * @returns {boolean}
 */
export function isGarbageEpisode(episode) {
  if (episode === null || typeof episode !== 'object') return false;
  const title = typeof episode.title === 'string' ? episode.title.normalize('NFKC').trim() : '';
  if (title !== '' && (TIME_CONTEXT_TITLE.test(title)
    || TIME_CONTEXT_ZH_TITLE.test(title)
    || TOOL_ONLY_TITLE.test(title))) {
    return true;
  }
  const summary = typeof episode.summary === 'string' ? episode.summary : '';
  const text = `${title}\n${summary}`.trim();
  if (text === '') return false;
  const stripped = text
    .replace(TOOL_MARKER, '')
    .replace(TOOL_WORD, '')
    .replace(ROLE_PREFIX, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  return stripped === '';
}
