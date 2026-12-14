/**
 * v0.7.22 M4 / L1 / L2 非真机证据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  executeConsolidationJob,
  governDedupeAuto,
} from '../src/index.js';
import { normalizeConfig } from '../src/config.js';
import { consolidate } from '../src/memory/consolidate.js';
import { Store } from '../src/memory/store.js';

const NOW_MS = Date.UTC(2026, 11, 7, 10, 0, 0);
const NOW = Math.floor(NOW_MS / 1000);

function draftFact(statement, suffix) {
  return {
    kind: 'preference',
    subject_text: `用户${suffix}`,
    predicate: '习惯',
    object_text: suffix,
    statement,
  };
}

function snapshotOf(seqs) {
  return {
    seqs,
    nodes: seqs.map((seq) => ({ seq, tokens: 100, heuristicTokens: 100 })),
    records: seqs.map((seq) => ({
      seq,
      role: 'user',
      text: `第 ${seq} 条真实对话。`,
      tokens: 100,
      toolDelta: 0,
      sourceKind: null,
      missing: false,
      incomplete: false,
    })),
    missing: 0,
    incomplete: 0,
  };
}

test('M4-001：每条 insertFact 写一条 ADD 事实审计，带来源 consolidation id；重复跳过不写', async (t) => {
  const store = Store.open(':memory:');
  t.after(() => store.close());
  const result = await consolidate({
    store,
    scope: 'main',
    seqFrom: 1,
    seqTo: 2,
    now: NOW,
    regionText: 'user: 我喜欢绿茶。我也喜欢早起。',
    llm: () => ({
      episode: { title: '生活习惯', summary: '用户喜欢绿茶并习惯早起。' },
      facts: [
        draftFact('用户喜欢喝绿茶。', '茶'),
        draftFact('用户习惯早上六点起床。', '早上'),
      ],
      reminders: [],
    }),
  });
  assert.equal(result.facts, 2);
  const consolidation = store.db
    .prepare("SELECT id FROM consolidations WHERE scope = 'main' ORDER BY rowid DESC LIMIT 1")
    .get();
  assert.ok(consolidation?.id);
  const facts = store.listFacts({ scope: 'main', status: 'active', limit: 10 });
  const events = store.listEvents({ table_name: 'facts', action: 'ADD', limit: 20 })
    .map((event) => ({ ...event, detail: JSON.parse(event.detail_json) }));
  assert.equal(events.length, 2);
  assert.deepEqual(new Set(events.map((event) => event.detail.consolidation_id)), new Set([consolidation.id]));
  assert.deepEqual(new Set(events.map((event) => event.row_id)), new Set(facts.map((row) => row.id)));
  for (const event of events) {
    assert.equal(event.actor, 'consolidator');
    assert.equal(event.detail.kind, 'fact');
    assert.equal(event.detail.scope, 'main');
  }
});

test('L1-001：巩固成功日志带选区起止 seq 与区间 token 数', async (t) => {
  const store = Store.open(':memory:');
  t.after(() => store.close());
  const logs = [];
  const snapshot = snapshotOf([1, 2]);
  const state = {
    store,
    platform: {
      now: () => NOW_MS,
      log: (level, message, detail) => logs.push({ level, message, detail }),
      capabilities: {},
    },
    config: normalizeConfig({ retainTokens: 1, timezone: 'UTC' }),
    metrics: { inc: () => {}, observe: () => {} },
    surfaceSnapshot: snapshot,
    surfaceSnapshotByScope: new Map([['main', snapshot]]),
    prevSurfaceSeqsByScope: new Map(),
    surfaceHealthByScope: new Map(),
    watermarkByScope: new Map([['main', 0]]),
    currentScope: 'main',
    transcript: [],
    transcriptByScope: new Map(),
    pendingCompact: new Map(),
    compactionScheduled: false,
    consolidationInFlight: false,
    consolidationScheduled: false,
    pendingConsolidation: null,
    consolidationRetry: null,
    skipWarnReason: null,
    disposed: false,
    lastConsolidateMs: null,
    consolidateSlowWarned: false,
    companion: {
      consolidationLlm: async () => ({
        episode: { title: '一次对话', summary: '用户说了两句话。' },
        facts: [],
        reminders: [],
      }),
    },
  };
  await executeConsolidationJob(state, {
    scope: 'main',
    trigger: 'hard',
    sessionId: 'session-l1',
    snapshot,
    transcript: [],
  });
  const written = logs.find((entry) => entry.message === '[dsh-companion] consolidation written');
  assert.ok(written, '应记录 consolidation written');
  assert.equal(written.detail.start_seq, 1);
  assert.equal(written.detail.end_seq, 2);
  assert.equal(written.detail.tokens, 200, '区间 token 数来自 planRegion 的 region.tokens');
});

test('L2-001：govern-dedupe 的模型用量以 source=consolidate、requestId=govern-dedupe 入账', async (t) => {
  const store = Store.open(':memory:');
  t.after(() => store.close());
  const at = NOW;
  const seed = (statement, reinforcedAt) => store.insertFact({
    scope: 'main',
    kind: 'project',
    subject_text: '预算',
    predicate: '额度',
    object_text: '8000',
    statement,
    source_kind: 'turn',
    observed_at: reinforcedAt,
    last_reinforced_at: reinforcedAt,
  });
  seed('预算额度是 8000，项目按这个走。', at - 86_400);
  seed('预算额度是 8000，项目按这个执行。', at);
  const logs = [];
  let sawUsageCallback = false;
  const state = {
    store,
    platform: {
      now: () => NOW_MS,
      log: (level, message, detail) => logs.push({ level, message, detail }),
      capabilities: { llm: true },
      complete: async (request) => {
        assert.equal(typeof request.onUsage, 'function');
        sawUsageCallback = true;
        request.onUsage({ inputTokens: 321, outputTokens: 45, cacheReadTokens: 7 });
        return JSON.stringify({ items: [{ index: 1, verdict: 'new' }] });
      },
    },
    config: {
      timezone: 'UTC',
      consolidation: { model: { provider: 'p', model: 'm' } },
      govern: { autoDedupeThreshold: 0.6 },
    },
  };
  const result = await governDedupeAuto(state, NOW_MS);
  assert.equal(sawUsageCallback, true);
  assert.equal(result.skipped, null);
  const rows = store.db
    .prepare('SELECT source, request_id, input_tokens, output_tokens, cache_hit_tokens FROM token_usage ORDER BY id')
    .all();
  assert.equal(rows.length, 1, '一次治理裁决应恰好入账一行');
  assert.equal(rows[0].source, 'consolidate');
  assert.equal(rows[0].request_id, 'govern-dedupe');
  assert.equal(rows[0].input_tokens, 321);
  assert.equal(rows[0].output_tokens, 45);
  assert.equal(rows[0].cache_hit_tokens, 7);
  assert.equal(logs.some((entry) => /token ledger write failed/u.test(entry.message)), false);
});
