/**
 * v0.7.22 M2：召回跑题注入治理（非真机证据）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { apply as applyCordis, recallQueryOf } from '../src/index.js';
import { buildConsolidationPrompt, consolidate } from '../src/memory/consolidate.js';
import { isGarbageEpisode, isRefusalGeneratedFact } from '../src/memory/quality.js';
import { retrieve } from '../src/memory/retrieve.js';
import { Store } from '../src/memory/store.js';
import { FakeCtx } from './fakes/ctx.js';
import { strictCtx } from './helpers/strict-ctx.js';
import { TEST_NOW, makeTempStore } from './e2e/helpers.js';

const apply = (ctx, config, hooks) => applyCordis(strictCtx(ctx), config, hooks);

function userMessage(text, id = `u-${Math.random()}`) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function makeRecallCtx() {
  const ctx = new FakeCtx({ now: TEST_NOW });
  const session = ctx.addSession({ id: 'session-m2' });
  return { ctx, session };
}

test('M2-001：10 字级短查询最多注入 5 条且整个召回块按码点 ≤1500 字', async () => {
  const temp = makeTempStore();
  const nowSec = Math.floor(TEST_NOW / 1000);
  for (let index = 0; index < 8; index += 1) {
    temp.store.insertFact({
      scope: 'main',
      kind: 'preference',
      subject_text: `测试对象${index}`,
      predicate: '记录',
      object_text: `条目${index}`,
      statement: '测试召回上限 ' + '测试召回上限'.repeat(70),
      source_kind: 'user_explicit',
      salience: 'normal',
      observed_at: nowSec,
      last_reinforced_at: nowSec,
    });
  }
  temp.store.close();
  const { ctx, session } = makeRecallCtx();
  const handle = apply(ctx, { dbPath: temp.dbPath, retainTokens: 4, compactMinRegionTokens: 0 });
  try {
    const message = userMessage('测试召回上限', 'm-short-query');
    const payload = { agent: { id: session.id, session }, messages: [message], turn: 1, step: 1 };
    const decision = await ctx.dispatch('agent/pre-step', payload, {
      kind: 'enter',
      messages: payload.messages,
    });
    const recall = (decision.messages ?? []).find((entry) => entry?.source?.kind === 'companion-recall');
    assert.ok(recall, '短查询应命中召回');
    const text = recall.content[0].text;
    const items = text.split('\n').filter((line) => line.startsWith('- ('));
    assert.ok(items.length >= 1 && items.length <= 5, `短查询最多 5 条，实际 ${items.length}`);
    assert.ok([...text].length <= 1500, `整个注入块 ≤1500 码点，实际 ${[...text].length}`);
    assert.ok([...text].length < 1700, '不能把 5 条超长全文原样堆进去');
  } finally {
    handle.dispose();
    temp.cleanup();
  }
});

test('M2-002：recallQueryOf 跳过召回注入并剥掉混入正文的召回块；同一消息 id 不再当新查询', async () => {
  const recallOnly = {
    id: 'r1',
    role: 'user',
    content: [{ type: 'text', text: '[相关记忆]\n- (fact #x) 旧内容\n[/相关记忆]' }],
    source: { kind: 'companion-recall' },
  };
  assert.equal(recallQueryOf([recallOnly]), null);
  const merged = userMessage('真正的问题\n\n[相关记忆]\n- 旧注入内容\n[/相关记忆]', 'm-merged');
  assert.deepEqual(recallQueryOf([recallOnly, merged]), { text: '真正的问题', key: 'id:m-merged' });

  const temp = makeTempStore();
  temp.store.insertFact({
    scope: 'main',
    kind: 'preference',
    subject_text: '预算',
    predicate: '额度',
    object_text: '8000',
    statement: '预算额度设置为 8000 元。',
    source_kind: 'user_explicit',
    observed_at: Math.floor(TEST_NOW / 1000),
    last_reinforced_at: Math.floor(TEST_NOW / 1000),
  });
  temp.store.close();
  const { ctx, session } = makeRecallCtx();
  const handle = apply(ctx, { dbPath: temp.dbPath, retainTokens: 4, compactMinRegionTokens: 0 });
  try {
    const message = userMessage('预算额度是多少？', 'm-stable');
    const first = { agent: { id: session.id, session }, messages: [message], turn: 1, step: 1 };
    const d1 = await ctx.dispatch('agent/pre-step', first, { kind: 'enter', messages: first.messages });
    assert.ok((d1.messages ?? []).some((entry) => entry?.source?.kind === 'companion-recall'));
    // 定时轮没有新的真实 user 消息：payload 里仍是上一条带相同 id 的旧消息。
    const second = { agent: { id: session.id, session }, messages: [message], turn: 2, step: 1 };
    const d2 = await ctx.dispatch('agent/pre-step', second, { kind: 'enter', messages: second.messages });
    assert.equal(
      (d2.messages ?? []).some((entry) => entry?.source?.kind === 'companion-recall'),
      false,
      '同一消息 id 不能在新 turn 再当召回查询',
    );
  } finally {
    handle.dispose();
    temp.cleanup();
  }
});

test('M2-003：time context / 纯工具情景不入召回，巩固时也不生成；正常情景保留', async (t) => {
  assert.equal(isGarbageEpisode({ title: 'time context', summary: '当前时间 2026-12-07 03:00' }), true);
  assert.equal(isGarbageEpisode({ title: '调用日志', summary: '[tool call bash]\n[tool result]' }), true);
  assert.equal(isGarbageEpisode({ title: '周末安排', summary: '用户说周末去看展。' }), false);

  const store = Store.open(':memory:');
  t.after(() => store.close());
  const at = Math.floor(TEST_NOW / 1000);
  const insert = (title, summary) => store.insertEpisode({
    scope: 'main',
    session_id: 'session-m2-ep',
    title,
    summary,
    topics: ['当前时间'],
    salience: 'normal',
    started_at: at,
    last_reinforced_at: at,
  });
  const good = insert('当前时间的约定', '用户说当前时间以手表明为准。');
  const junk = insert('time context', '当前时间 2026-12-07 08:00');
  const toolOnly = insert('调用日志', '[tool call bash]\n[tool result]');
  const recalled = await retrieve({ store, query: '当前时间', scope: 'main', now: TEST_NOW, limit: 20 });
  assert.ok(recalled.items.some((item) => item.id === good.id), '正常情景仍可召回');
  assert.equal(recalled.items.some((item) => item.id === junk.id), false);
  assert.equal(recalled.items.some((item) => item.id === toolOnly.id), false);

  const dir = makeTempStore();
  dir.store.close();
  try {
    const side = Store.open(dir.dbPath);
    const result = await consolidate({
      store: side,
      scope: 'main',
      seqFrom: 1,
      seqTo: 2,
      now: at,
      regionText: 'user: 今天下午三点开会。',
      llm: () => ({
        episode: { title: 'time context', summary: '当前时间 2026-12-07 08:00' },
        facts: [],
        reminders: [],
      }),
    });
    assert.equal(result.episodeId, undefined, '垃圾情景不落 episode');
    assert.equal(side.listEpisodes({ scope: 'main', limit: 10 }).length, 0);
    side.close();
    const prompt = buildConsolidationPrompt({ regionText: 'user: hi', scope: 'main' });
    assert.match(prompt, /不要为它们或纯工具调用生成 episode/u);
    assert.match(prompt, /排障只记最终结论与反面教训/u);
  } finally {
    dir.cleanup();
  }
});

test('M2-004：“拒绝生成”类过程事实读侧不入召回；用户亲口写的不受影响', async (t) => {
  const store = Store.open(':memory:');
  t.after(() => store.close());
  const at = Math.floor(TEST_NOW / 1000);
  const bad = store.insertFact({
    scope: 'main',
    kind: 'other',
    subject_text: '助手',
    predicate: '结果',
    object_text: '拒绝生成图片',
    statement: '助手拒绝生成图片，因为内容政策限制。',
    source_kind: 'consolidated',
    observed_at: at,
    last_reinforced_at: at,
  });
  assert.equal(isRefusalGeneratedFact(bad), true);
  const result = await retrieve({ store, query: '拒绝生成图片', scope: 'main', now: TEST_NOW, limit: 20 });
  assert.equal(result.items.some((item) => item.id === bad.id), false);

  const explicit = store.insertFact({
    scope: 'main',
    kind: 'preference',
    subject_text: '用户',
    predicate: '偏好',
    object_text: '拒绝生成图片',
    statement: '用户拒绝生成图片，偏爱纯文字。',
    source_kind: 'user_explicit',
    observed_at: at,
    last_reinforced_at: at,
  });
  assert.equal(isRefusalGeneratedFact(explicit), false, '用户亲口偏好不按过程事实过滤');
});
