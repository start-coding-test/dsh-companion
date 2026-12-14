/**
 * v0.7.22 H2：持久化回填块在送宿主压缩前必须重新按配平切口收缩/重选。
 * 非真机证据：宿主 compactRegion 与 surface 快照全部是替身。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { maybeBackfill, pendingBackfillOf, runBackfillCompaction } from '../src/index.js';
import { normalizeConfig } from '../src/config.js';
import { Store } from '../src/memory/store.js';
import { TEST_NOW, settle } from './e2e/helpers.js';

const SCOPE = 'main';
const PAYLOAD = { agent: { id: 'agent-h2', session: { id: 'session-h2' } } };

function makeClock(start) {
  let ms = start;
  return { now: () => ms, advance: (delta) => { ms += delta; } };
}

/** 1 user / 2 tool-call / 3 tool-result / 4 assistant text / 5 user / 6 assistant。 */
function pairedSnapshot() {
  const seqs = [1, 2, 3, 4, 5, 6];
  const roles = ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant'];
  const ticks = [0, 1, -1, 0, 0, 0];
  return {
    seqs,
    nodes: seqs.map((seq) => ({ seq, tokens: 100, heuristicTokens: 100 })),
    records: seqs.map((seq, index) => ({
      seq,
      role: roles[index],
      text: `第${seq}条`,
      tokens: 100,
      toolDelta: ticks[index],
      sourceKind: null,
      missing: false,
      incomplete: false,
    })),
    missing: 0,
    incomplete: 0,
  };
}

function makeState({ snapshot, clock, compact = null }) {
  const store = Store.open(':memory:');
  const logs = [];
  const compactCalls = [];
  let current = snapshot;
  const state = {
    store,
    platform: {
      now: () => clock.now(),
      log: (level, message, detail) => logs.push({ level, message, detail }),
      capabilities: { compaction: true },
      compactRegion: compact ?? (async (start, end) => {
        compactCalls.push({ start, end });
      }),
    },
    config: normalizeConfig({
      compact: { backfill: { enabled: true, chunkTokens: 1200, maxPerDay: 6 } },
    }),
    metrics: { inc: () => {}, observe: () => {} },
    surface: { snapshot: async () => current },
    surfaceSnapshot: current,
    surfaceSnapshotByScope: new Map([[SCOPE, current]]),
    prevSurfaceSeqsByScope: new Map(),
    currentScope: SCOPE,
    watermarkByScope: new Map([[SCOPE, 6]]),
    pendingBackfillByScope: new Map(),
    pendingCompact: new Map(),
    compactedThisTurn: false,
    transcript: [],
    transcriptByScope: new Map(),
    surfaceHealthByScope: new Map(),
    disposed: false,
    companion: {
      consolidationLlm: async () => ({ episode: null, facts: [], reminders: [] }),
    },
  };
  return { state, logs, compactCalls, store };
}

test('H2-001（v0.7.22 非真机证据）：持久化块起点落在不平衡切口 → 不调 compactRegion，丢弃并同窗口重选', async () => {
  const clock = makeClock(TEST_NOW);
  const snapshot = pairedSnapshot();
  const { state, logs, compactCalls, store } = makeState({ snapshot, clock });
  try {
    const pending = {
      chunk: { startIdx: 2, endIdx: 2, startSeq: 3, endSeq: 3, tokens: 100, count: 1 },
      stage: 'ready',
      consolidationId: null,
      nextSeq: 4,
      atWatermark: false,
      selectedAtMs: TEST_NOW,
      snapshot,
      transcript: [],
    };
    state.pendingBackfillByScope.set(SCOPE, pending);

    const ok = await runBackfillCompaction(state, PAYLOAD, SCOPE, pending);
    assert.equal(ok, false, '坏块不送宿主压缩');
    assert.equal(compactCalls.length, 0, 'compactRegion 一次都不应调用');
    const warned = logs.find((entry) => /backfill pending region has no balanced boundary/u.test(entry.message));
    assert.ok(warned, '应说明收缩失败');
    assert.equal(warned.detail.localAlignment.balanced, false);
    const reselected = pendingBackfillOf(state, SCOPE);
    assert.ok(reselected, '丢弃后同一窗口应重新登记');
    assert.notEqual(reselected.chunk.startSeq, 3, '重选不能还是坏起点');
    assert.equal(reselected.chunk.startSeq, 1);
    await settle();
  } finally {
    store.close();
  }
});

test('H2-002（v0.7.22 非真机证据）：调用前在新快照上收缩，compactRegion 收到合法子区间', async () => {
  const clock = makeClock(TEST_NOW);
  const snapshot = pairedSnapshot();
  const { state, compactCalls, store } = makeState({ snapshot, clock });
  try {
    const pending = {
      chunk: { startIdx: 2, endIdx: 4, startSeq: 3, endSeq: 5, tokens: 300, count: 3 },
      stage: 'ready',
      consolidationId: null,
      nextSeq: 6,
      atWatermark: false,
      selectedAtMs: TEST_NOW,
      snapshot,
      transcript: [],
    };
    state.pendingBackfillByScope.set(SCOPE, pending);
    const ok = await runBackfillCompaction(state, PAYLOAD, SCOPE, pending);
    assert.equal(ok, true);
    assert.deepEqual(compactCalls, [{ start: 4, end: 5 }], '起点从 tool/result seq 3 收缩到 seq 4');
  } finally {
    store.close();
  }
});

test('H2-003（v0.7.22 非真机证据）：确定性拒绝日志带 chunk 首尾 seq 与本地配平判定', async () => {
  const clock = makeClock(TEST_NOW);
  const snapshot = pairedSnapshot();
  const { state, logs, store } = makeState({
    snapshot,
    clock,
    compact: async () => {
      throw new Error('compaction is not on a balanced boundary');
    },
  });
  try {
    const pending = {
      chunk: { startIdx: 0, endIdx: 3, startSeq: 1, endSeq: 4, tokens: 400, count: 4 },
      stage: 'ready',
      consolidationId: null,
      nextSeq: 5,
      atWatermark: false,
      selectedAtMs: TEST_NOW,
      snapshot,
      transcript: [],
    };
    state.pendingBackfillByScope.set(SCOPE, pending);
    const ok = await runBackfillCompaction(state, PAYLOAD, SCOPE, pending);
    assert.equal(ok, false);
    const failed = logs.find((entry) => /backfill compactRegion failed/u.test(entry.message));
    assert.ok(failed);
    assert.equal(failed.detail.deterministic, true);
    assert.equal(failed.detail.chunkStartSeq, 1);
    assert.equal(failed.detail.chunkEndSeq, 4);
    assert.equal(failed.detail.localAlignment.balanced, true);
    assert.equal(failed.detail.localAlignment.startSeq, 1);
    assert.equal(failed.detail.localAlignment.endSeq, 4);
    assert.equal(pendingBackfillOf(state, SCOPE), null, '确定性拒绝后本块丢弃');
  } finally {
    store.close();
  }
});
