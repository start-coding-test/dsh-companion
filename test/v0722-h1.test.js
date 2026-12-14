/**
 * v0.7.22 H1：surface 配平索引失步后自愈（非真机证据）。
 *
 * 全部使用构造事件与内存索引；真实宿主 readSurface/compactRegion 由云端再验。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  alignRegionToToolPairing,
  createSurfaceIndex,
  planRegion,
  toolDeltaOf,
  toolPairingCuts,
} from '../src/session/surface.js';
import { handleCommand } from '../src/runtime/commands.js';
import { Store } from '../src/memory/store.js';
import {
  apply as applyCordis,
  formatSurfacePairingDiagnostic,
  handleMemoryCommand,
  selectConsolidationRegion,
} from '../src/index.js';
import { FakeCtx, eventToolDelta } from './fakes/ctx.js';
import { strictCtx } from './helpers/strict-ctx.js';
import { TEST_NOW, makeTempStore, settle } from './e2e/helpers.js';

function userEvent(text, seq) {
  return {
    ...(seq === undefined ? {} : { seq }),
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function userMessage(text, id) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function toolCallEvent(seq) {
  return {
    seq,
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: `call-${seq}`, name: 'bash' }],
      },
    },
  };
}

function toolResultEvent(seq) {
  return {
    seq,
    type: 'tool/result',
    data: { callId: undefined, content: [{ type: 'text', text: 'ok' }] },
  };
}

/** 与宿主 tool-pairing.ts 同规则的测试参考实现（用于对拍）。 */
function hostReferenceCuts(events) {
  let open = 0;
  const cuts = [true];
  for (const event of events) {
    open += eventToolDelta(event);
    if (open < 0) throw new Error('tool-pairing balance: corrupt surface');
    cuts.push(open === 0);
  }
  return cuts;
}

function hostReferenceCut(events, seq, which) {
  const index = events.findIndex((event) => Number(event.seq) === Number(seq));
  if (index < 0) throw new Error(`tool-pairing balance: surface seq ${seq} not found`);
  const cuts = hostReferenceCuts(events);
  return which === 'before' ? cuts[index] : cuts[index + 1];
}

function snapshot(records, extra = {}) {
  return {
    seqs: records.map((record) => record.seq),
    nodes: records.map((record) => ({ seq: record.seq, tokens: record.tokens ?? 1 })),
    records,
    missing: records.filter((record) => record.missing === true).length,
    incomplete: records.filter((record) => record.incomplete === true).length,
    pairingValid: true,
    pairingCuts: toolPairingCuts(records),
    rebuildAttempted: true,
    ...extra,
  };
}

function selectionState(initial, refresh = null) {
  const metrics = [];
  const logs = [];
  let calls = 0;
  const state = {
    store: {
      getWatermark: () => 1,
      getMeta: () => null,
      deleteMeta: () => {},
    },
    platform: {
      now: () => 12345,
      log: (level, message, meta) => logs.push({ level, message, meta }),
    },
    config: { retainTokens: 0 },
    metrics: { inc: (name) => { metrics.push(name); } },
    surface: refresh === null
      ? null
      : {
        snapshot: async () => {
          calls += 1;
          return refresh;
        },
      },
    surfaceSnapshot: initial,
    surfaceSnapshotByScope: new Map([['main', initial]]),
    prevSurfaceSeqsByScope: new Map(),
    surfaceHealthByScope: new Map(),
    watermarkByScope: new Map([['main', 1]]),
    currentScope: 'main',
    skipWarnReason: null,
  };
  return { state, metrics, logs, calls: () => calls };
}

test('H1-001：readSurface 与 surface 错位一位时只信 event.seq，缺失修复后下一轮强制回填恢复', async () => {
  const ctx = new FakeCtx();
  const session = ctx.addSession({
    id: 'h1-misaligned',
    events: [userEvent('第一条'), userEvent('第二条'), userEvent('第三条')],
  });
  let events = session.events.filter((event) => event.seq !== 2);
  let reads = 0;
  const index = createSurfaceIndex({
    platform: {
      readSurface: async () => {
        reads += 1;
        return { events };
      },
    },
  });

  const first = await index.snapshot(session);
  assert.deepEqual(first.seqs, [1, 2, 3]);
  assert.equal(first.missing, 1);
  assert.equal(first.records[0].text, '第一条');
  assert.equal(first.records[1].seq, 2);
  assert.equal(first.records[1].missing, true, 'seq 2 缺记录必须留 missing，不能拿 seq 3 的事件冒充');
  assert.equal(first.records[2].seq, 3);
  assert.equal(first.records[2].text, '第三条');
  assert.equal(reads, 1);

  events = session.events.slice();
  const second = await index.snapshot(session);
  assert.equal(second.missing, 0);
  assert.equal(second.records[1].text, '第二条');
  assert.equal(reads, 2, 'state.rebuilt 已为 true，但 missing 必须触发第二次强制回填');
});

test('H1-002：readSurface 事件没有 seq 时本次 rebuild 直接失败，不按数组下标猜', async () => {
  const ctx = new FakeCtx();
  const session = ctx.addSession({ id: 'h1-no-seq', nodes: [1] });
  let reads = 0;
  const index = createSurfaceIndex({
    platform: {
      readSurface: async () => {
        reads += 1;
        return { events: [userEvent('没有 seq 的事件')] };
      },
    },
  });
  const first = await index.snapshot(session);
  assert.equal(first.missing, 1);
  assert.equal(first.records[0].missing, true);
  assert.equal(first.rebuildFailed, true);
  assert.equal(first.pairingValid, false);
  assert.ok(reads >= 1, '应尝试过 readSurface');
  const second = await index.snapshot(session);
  assert.equal(second.rebuildFailed, true);
  assert.ok(reads > 1, '重建失败保持待重试，不会拿旧索引继续选区');
});

test('H1-003：插件配平结果与宿主 eventDelta/cutBalanced 参考规则对拍一致', () => {
  const events = [
    userEvent('开', 1),
    toolCallEvent(2),
    toolResultEvent(3),
    userEvent('中', 4),
    toolCallEvent(5),
  ];
  const records = events.map((event) => ({ seq: event.seq, toolDelta: toolDeltaOf(event) }));
  const hostCuts = hostReferenceCuts(events);
  assert.deepEqual(toolPairingCuts(records), hostCuts);
  assert.deepEqual(alignRegionToToolPairing(records, 0, 2), { startIdx: 0, endIdx: 2, adjusted: false });
  assert.equal(alignRegionToToolPairing(records, 4, 4), null, '未闭合 tool-call 区间不能落刀');
  // 真正对照宿主 before/after（同一组事件）：末尾未闭合 tool-call 的 after 不平衡。
  assert.equal(hostReferenceCut(events, 3, 'after'), true);
  assert.equal(hostReferenceCut(events, 5, 'after'), false);
});

test('H1-004：platform 暴露宿主配平判定时快照采用宿主结果；宿主抛错不退回自算', async () => {
  const ctx = new FakeCtx();
  const events = [userEvent('做点事', 1), toolCallEvent(2), toolResultEvent(3), userEvent('然后', 4)];
  const session = ctx.addSession({ id: 'h1-host', events });
  const basePlatform = { capabilities: { toolPairing: true } };
  const host = createSurfaceIndex({
    platform: {
      ...basePlatform,
      toolPairingBalancedBefore: (s, seq) => hostReferenceCut(events, seq, 'before'),
      toolPairingBalancedAfter: (s, seq) => hostReferenceCut(events, seq, 'after'),
    },
  });
  for (const event of events) host.record(session, event);
  const hostSnap = await host.snapshot(session);
  assert.equal(hostSnap.pairingSource, 'host');
  assert.equal(hostSnap.pairingValid, true);
  assert.deepEqual(hostSnap.pairingCuts, hostReferenceCuts(events));

  const throwing = createSurfaceIndex({
    platform: {
      ...basePlatform,
      toolPairingBalancedBefore: () => {
        throw new Error('corrupt surface');
      },
      toolPairingBalancedAfter: () => true,
    },
  });
  for (const event of events) throwing.record(session, event);
  const broken = await throwing.snapshot(session);
  assert.equal(broken.pairingSource, 'host');
  assert.equal(broken.pairingValid, false);
  assert.equal(broken.pairingCuts, null);
  assert.equal(planRegion(broken, { budgetTokens: 0 }).reason, 'unbalanced-boundary');
});

test('H1-005：连续 3 次 unbalanced-boundary 当轮强制重建并恢复；warn 与最近重建时刻可读', async () => {
  const initial = snapshot([
    { seq: 1, role: 'user', text: '开始', toolDelta: 0 },
    { seq: 2, role: 'assistant', text: '[tool call bash]', toolDelta: 1 },
  ], { rebuildAttempted: true });
  const repaired = snapshot([
    { seq: 1, role: 'user', text: '开始', toolDelta: 0 },
    { seq: 2, role: 'assistant', text: '[tool call bash]', toolDelta: 1 },
    { seq: 3, role: 'tool', text: '[tool result]', toolDelta: -1 },
    { seq: 4, role: 'assistant', text: '做完了', toolDelta: 0 },
  ], { rebuildAttempted: true, lastRebuildAt: 12345, lastForceRebuildAt: 12345 });
  const { state, logs, calls } = selectionState(initial, repaired);

  const first = await selectConsolidationRegion(state, { scope: 'main', snapshot: initial, session: null });
  const second = await selectConsolidationRegion(state, { scope: 'main', snapshot: initial, session: {} });
  assert.equal(first.reason, 'unbalanced-boundary');
  assert.equal(second.reason, 'unbalanced-boundary');
  assert.equal(calls(), 0, '未到连续 3 次前不强制回填');
  assert.equal(state.surfaceHealthByScope.get('main').unbalancedBoundaryStreak, 2);

  const third = await selectConsolidationRegion(state, { scope: 'main', snapshot: initial, session: {} });
  assert.ok(third.region, '第 3 次失败当轮 forceRebuild 后应恢复选区');
  assert.equal(calls(), 1, '第 3 次触发一次 forceRebuild');
  assert.equal(third.region.startSeq, 2);
  assert.equal(third.region.endSeq, 4);
  assert.equal(state.surfaceHealthByScope.get('main').lastForceRebuildAt, 12345);
  assert.equal(state.surfaceHealthByScope.get('main').unbalancedBoundaryStreak, 0, '恢复后连续计数清零');
  assert.ok(logs.some((entry) => entry.level === 'warn' && String(entry.message).includes('unbalanced-boundary repeated')));
});

test('H1-006：选区内有 missing 且已重建过仍缺 → 本轮跳过并计数，不落刀', async () => {
  const initial = snapshot([
    { seq: 1, role: 'user', text: '开始', toolDelta: 0 },
    { seq: 2, role: 'assistant', text: '', toolDelta: 0, missing: true },
  ], { missing: 1, rebuildAttempted: true });
  const { state, metrics, logs } = selectionState(initial);
  const result = await selectConsolidationRegion(state, { scope: 'main', snapshot: initial, session: null });
  assert.equal(result.region, null);
  assert.equal(result.reason, 'surface-incomplete');
  assert.equal(state.surfaceHealthByScope.get('main').missingSkips, 1);
  assert.ok(metrics.includes('surfaceMissingSkips'));
  assert.ok(logs.some((entry) => /surface text incomplete/u.test(entry.message)));
});

test('H1-007：/状态 增加配平索引健康行；/记忆 诊断 配平 只读输出四项且无参可用', () => {
  const store = Store.open(':memory:');
  try {
    const now = Date.UTC(2026, 10, 25, 1, 2, 0);
    const health = {
      unbalancedBoundaryStreak: 4,
      lastForceRebuildAt: Date.UTC(2026, 10, 25, 0, 55, 0),
      missing: 2,
      incomplete: 1,
    };
    const status = handleCommand({
      text: '/状态',
      store,
      now,
      timeZone: 'UTC',
      surfaceHealth: health,
    }).reply;
    assert.match(status, /配平索引：连续 unbalanced-boundary 4 次/u);
    assert.match(status, /最近 forceRebuild 2026-11-25 00:55/u);
    assert.match(status, /missing 2/u);
    assert.match(status, /incomplete 1/u);

    const state = {
      surfaceSnapshotByScope: new Map([['main', snapshot([
        { seq: 11, role: 'user', text: '问', toolDelta: 0 },
        { seq: 12, role: 'assistant', text: '[tool call]', toolDelta: 1 },
        { seq: 13, role: 'tool', text: '[tool result]', toolDelta: -1 },
      ], { missing: 1 })]])
      ,
      surfaceHealthByScope: new Map([['main', {
        unbalancedBoundaryStreak: 0,
        lastForceRebuildAt: Date.UTC(2026, 10, 25, 0, 50, 0),
        lastRebuildAt: Date.UTC(2026, 10, 25, 0, 50, 0),
        missing: 0,
        incomplete: 0,
        missingSkips: 0,
        forceRebuildRequested: false,
        lastForcedStreak: null,
      }]]),
    };
    const diag = formatSurfacePairingDiagnostic(state, 'main', 'UTC');
    assert.match(diag, /surface 长度：3/u);
    assert.match(diag, /missing：1/u);
    assert.match(diag, /首个累计 toolDelta≠0 的 seq：12/u);
    assert.match(diag, /最近一次 rebuild：2026-11-25 00:50/u);

    const viaCommand = handleMemoryCommand({
      text: '/记忆 诊断 配平',
      store,
      scope: 'main',
      timeZone: 'UTC',
      surfaceDiagnostics: () => diag,
    });
    assert.equal(viaCommand, diag, 'QQ/命令层通过同一只读诊断入口返回');
    assert.match(handleMemoryCommand({ text: '/记忆 诊断', store }), /用法：\/记忆 诊断 配平/u);
  } finally {
    store.close();
  }
});

test('H1-008：宿主 compactRegion 报 balanced boundary 时立即强制重建一次索引', async () => {
  const temp = makeTempStore();
  const ctx = new FakeCtx({ now: TEST_NOW });
  const session = ctx.addSession({
    id: 'session-host-boundary-error',
    events: [userEvent('第一条。', 1), userEvent('第二条。', 2)],
  });
  temp.store.insertConsolidation({
    scope: 'main',
    session_id: 'session-host-boundary-error',
    kind: 'nap',
    trigger: 'turn',
    upto_seq: 2,
    turn_from: 1,
    turn_to: 2,
    compaction_start_seq: 1,
    status: 'written',
    started_at: Math.floor(TEST_NOW / 1000),
    finished_at: Math.floor(TEST_NOW / 1000),
  });
  temp.store.close();
  const handle = applyCordis(strictCtx(ctx), {
    dbPath: temp.dbPath,
    retainTokens: 4,
    compactMinRegionTokens: 0,
  });
  try {
    ctx.failures.set('compaction.compactRegion', new Error('compaction is not on a balanced boundary'));
    const payload = {
      agent: { id: session.id, session },
      messages: [userMessage('继续。', 'h1-host-error')],
      turn: 1,
      step: 1,
    };
    await ctx.dispatch('agent/pre-step', payload, { kind: 'enter', messages: payload.messages });
    await settle();
    const reads = ctx.callsOf('sessionQuery.readSurface').length;
    assert.ok(reads >= 2, `首次冷填 + 宿主判边界错后的强制重建，readSurface 至少 2 次，实际 ${reads}`);
    const failed = ctx.logs.find((entry) => /compaction dropped after failure/u.test(entry.message));
    assert.ok(failed, '确定性边界错仍按既有语义丢弃 pending');
  } finally {
    handle.dispose();
    temp.cleanup();
  }
});
