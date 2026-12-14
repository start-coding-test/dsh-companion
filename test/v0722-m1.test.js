/**
 * v0.7.22 M1：deep-sleep 重启后不能只看内存 transcriptByScope；无新正文时
 * 不得伪造 deep/status=written 行（非真机证据）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { deepConsolidate, runDeepSleep } from '../src/index.js';
import { normalizeConfig } from '../src/config.js';
import { Store } from '../src/memory/store.js';

const NOW_MS = Date.UTC(2026, 11, 7, 3, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);

function snapshotOf(rows) {
  return {
    seqs: rows.map((row) => row.seq),
    nodes: rows.map((row) => ({ seq: row.seq, tokens: 100, heuristicTokens: 100 })),
    records: rows.map((row) => ({
      seq: row.seq,
      role: row.role,
      text: row.text,
      tokens: 100,
      toolDelta: row.toolDelta ?? 0,
      sourceKind: null,
      missing: false,
      incomplete: false,
    })),
    missing: 0,
    incomplete: 0,
  };
}

function makeState(store, snapshot) {
  const logs = [];
  const metrics = [];
  const state = {
    store,
    platform: {
      now: () => NOW_MS,
      log: (level, message, detail) => logs.push({ level, message, detail }),
      capabilities: {},
    },
    config: normalizeConfig({ retainTokens: 1, timezone: 'UTC' }),
    metrics: { inc: (name) => metrics.push(name), observe: () => {} },
    surface: null,
    surfaceSnapshot: snapshot,
    surfaceSnapshotByScope: new Map([['main', snapshot]]),
    prevSurfaceSeqsByScope: new Map(),
    surfaceHealthByScope: new Map(),
    watermarkByScope: new Map([['main', store.getWatermark('main')]]),
    watermarkSeq: store.getWatermark('main'),
    currentScope: 'main',
    transcript: [],
    transcriptScope: 'main',
    transcriptByScope: new Map(),
    pendingCompact: new Map(),
    compactionScheduled: false,
    consolidationInFlight: false,
    pendingConsolidation: null,
    skipWarnReason: null,
    disposed: false,
    lastAgent: null,
  };
  return { state, logs, metrics };
}

function seedWritten(store, uptoSeq) {
  return store.insertConsolidation({
    scope: 'main',
    session_id: 'main',
    kind: 'nap',
    trigger: 'idle',
    upto_seq: uptoSeq,
    status: 'written',
    started_at: NOW_SEC - 10,
    finished_at: NOW_SEC - 10,
  });
}

test('M1-001：重启后 transcript 为空、水位后快照有 user 正文 → deepConsolidate 仍会巩固', async (t) => {
  const store = Store.open(':memory:');
  t.after(() => store.close());
  seedWritten(store, 1);
  const snapshot = snapshotOf([
    { seq: 1, role: 'user', text: '重启前的旧消息' },
    { seq: 2, role: 'user', text: '重启后水位之后的新消息：周五交周报。' },
  ]);
  const { state, logs, metrics } = makeState(store, snapshot);
  const modelInputs = [];
  state.companion = {
    consolidationLlm: async (input) => {
      modelInputs.push(input);
      return {
        episode: { title: '周报安排', summary: '用户说周五交周报。', domain: 'work' },
        facts: [],
        reminders: [],
      };
    },
  };

  assert.equal(state.transcriptByScope.size, 0, '模拟重启后的空内存转录');
  assert.equal(state.transcript.length, 0);
  const result = await deepConsolidate(state);
  assert.equal(result.written, true);
  assert.equal(modelInputs.length, 1, '必须调用巩固模型');
  assert.match(modelInputs[0].regionText, /重启后水位之后的新消息/u);
  assert.equal(modelInputs[0].textSource, 'region');
  assert.equal(store.getWatermark('main'), 2);
  assert.ok(store.listEvents({ table_name: 'episodes', action: 'ADD' }).length >= 1);
  assert.ok(!logs.some((entry) => /nothing-to-consolidate/u.test(entry.message)));
  assert.ok(metrics.includes('consolidations'));
});

test('M1-002：水位后只剩工具/注入、transcript 为空 → 不巩固且不伪造 status=written 的 deep 行', async (t) => {
  const store = Store.open(':memory:');
  t.after(() => store.close());
  seedWritten(store, 1);
  const snapshot = snapshotOf([
    { seq: 1, role: 'user', text: '已经巩固过的消息' },
    { seq: 2, role: 'assistant', text: '[tool call bash]', toolDelta: 1 },
    { seq: 3, role: 'tool', text: '[tool result]', toolDelta: -1 },
  ]);
  const { state, logs } = makeState(store, snapshot);
  const before = store.stats();
  const result = await runDeepSleep(state);
  assert.equal(result.consolidated.written, false);
  assert.equal(result.consolidated.reason, 'nothing-to-consolidate');
  const deepRows = store.db
    .prepare("SELECT * FROM consolidations WHERE kind = 'deep' AND trigger = 'deep-sleep'")
    .all();
  assert.equal(deepRows.length, 0, 'written:false 时旧 path 不应再写一条 deep/written');
  const after = store.stats();
  assert.equal(after.consolidations, before.consolidations, '没有巩固就不增加 consolidations 行');
  const audit = store.listEvents({ table_name: 'facts', action: 'UPDATE' })
    .find((event) => event.reason === 'deep-sleep');
  assert.ok(audit, 'deep-sleep 的运行审计仍保留（memory_events）');
  const detail = JSON.parse(audit.detail_json);
  assert.equal(detail.consolidated.written, false);
  assert.ok(logs.some((entry) => String(entry.message).includes('deep-sleep done')));
});
