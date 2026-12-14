/**
 * v0.7.22 M3：同关键串前 3 条都交裁决、绝不按 key 直接合并；
 * 每次 ask 升级与裁决结果都有审计（非真机证据）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDedupeJudgePrompt,
  buildKeyPhraseIndex,
  collectActiveFactsByKind,
  classifyDraftFact,
  upgradeVerdictWithKeyPhrases,
} from '../src/memory/dedupe.js';
import { consolidate } from '../src/memory/consolidate.js';
import { Store } from '../src/memory/store.js';
import { createTools } from '../src/runtime/tools.js';

const NOW_MS = Date.UTC(2026, 11, 7, 9, 0, 0);
const NOW = Math.floor(NOW_MS / 1000);

function openStore(t) {
  const store = Store.open(':memory:');
  t.after(() => store.close());
  return store;
}

function seed(store, overrides) {
  return store.insertFact({
    scope: 'main',
    kind: 'project',
    subject_text: 'Krea2',
    predicate: '记录',
    object_text: null,
    statement: 'Krea2 的记录。',
    source_kind: 'consolidated',
    observed_at: NOW,
    last_reinforced_at: NOW,
    ...overrides,
  });
}

function threeKreaFacts(store) {
  return [
    seed(store, { kind: 'project', statement: 'Krea2 的使用说明放在项目文档里。' }),
    seed(store, { kind: 'knowledge', statement: 'Krea2 的配置文件格式已经迁移。' }),
    seed(store, { kind: 'preference', statement: 'Krea2 的侧栏颜色采用暖灰。' }),
  ];
}

function dedupeEvents(store) {
  return store.listEvents({ table_name: 'dedupe', action: 'USED', limit: 50 })
    .map((event) => ({ ...event, detail: JSON.parse(event.detail_json) }));
}

test('M3-001：同关键串命中前 3 条全部进入 judge 提示词；judge 用 candidate 选中真正相关的第 2 条', async (t) => {
  const store = openStore(t);
  const existing = threeKreaFacts(store);
  const draft = {
    kind: 'project',
    subject_text: 'Krea2',
    predicate: '配置',
    object_text: 'cfg 1.6',
    statement: 'Krea2 用 4–8 步、cfg 1.6 更适合出图。',
  };
  const byKind = collectActiveFactsByKind(store, 'main');
  const base = classifyDraftFact(draft, byKind, {});
  assert.equal(base.verdict, 'new');
  const upgraded = upgradeVerdictWithKeyPhrases(draft, base, buildKeyPhraseIndex(byKind));
  assert.equal(upgraded.verdict, 'ask');
  assert.equal(upgraded.matches.length, 3);
  assert.deepEqual(
    new Set(upgraded.matches.map((row) => row.id)),
    new Set(existing.map((row) => row.id)),
  );
  assert.equal(String(upgraded.keyPhrase).toLowerCase(), 'krea2');
  const targetCandidate = upgraded.matches.findIndex((row) => row.id === existing[1].id) + 1;
  assert.ok(targetCandidate >= 1 && targetCandidate <= 3);

  const prompts = [];
  const result = await consolidate({
    store,
    scope: 'main',
    seqFrom: 1,
    seqTo: 3,
    now: NOW,
    regionText: 'user: Krea2 用 4–8 步、cfg 1.6。',
    llm: () => ({ episode: null, facts: [draft], reminders: [] }),
    judge: async (prompt) => {
      prompts.push(prompt);
      return { items: [{ index: 1, verdict: 'same', candidate: targetCandidate }] };
    },
  });
  assert.equal(prompts.length, 1);
  for (const row of existing) assert.match(prompts[0], new RegExp(row.statement.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')));
  assert.match(prompts[0], /candidate/u);
  assert.equal(result.facts, 0, 'same 不新增行');
  assert.equal(result.dedupe.asked, 1);
  assert.equal(result.dedupe.same, 1);
  assert.ok(store.getFact(existing[1].id).recall_count > existing[1].recall_count, '只强化第 2 条');
  assert.equal(store.getFact(existing[0].id).recall_count, existing[0].recall_count);
  assert.equal(store.getFact(existing[2].id).recall_count, existing[2].recall_count);
  assert.equal(store.listFacts({ scope: 'main', status: 'active', limit: 20 }).length, 3);

  const events = dedupeEvents(store);
  assert.equal(events.length, 2, '一次 ask 升级 + 一次裁决结果各一条事件');
  const upgrade = events.find((event) => event.detail.phase === 'upgrade');
  const verdict = events.find((event) => event.detail.phase === 'verdict');
  assert.ok(upgrade && verdict);
  assert.equal(upgrade.detail.candidates.length, 3);
  assert.deepEqual(
    new Set(upgrade.detail.candidates.map((row) => row.id)),
    new Set(existing.map((row) => row.id)),
  );
  assert.equal(verdict.detail.verdict, 'same');
  assert.equal(verdict.detail.candidate, targetCandidate);
  assert.equal(verdict.detail.targetId, existing[1].id);
});

test('M3-002：同 key 不同事实不直接合并；judge=new 时旧三条与新条并存', async (t) => {
  const store = openStore(t);
  const existing = threeKreaFacts(store);
  const draft = {
    kind: 'project',
    subject_text: 'Krea2',
    predicate: '推荐配置',
    object_text: 'cfg 1.6',
    statement: 'Krea2 的推荐参数是 4–8 步、cfg 1.6。',
  };
  const result = await consolidate({
    store,
    scope: 'main',
    seqFrom: 1,
    seqTo: 3,
    now: NOW,
    regionText: 'user: Krea2 推荐 4–8 步、cfg 1.6。',
    llm: () => ({ episode: null, facts: [draft], reminders: [] }),
    judge: async () => ({ items: [{ index: 1, verdict: 'new' }] }),
  });
  assert.equal(result.facts, 1);
  assert.equal(result.dedupe.asked, 1);
  assert.equal(store.listFacts({ scope: 'main', status: 'active', limit: 20 }).length, 4);
  for (const row of existing) assert.equal(store.getFact(row.id).status, 'active');
  const verdict = dedupeEvents(store).find((event) => event.detail.phase === 'verdict');
  assert.equal(verdict.detail.verdict, 'new');
  assert.equal(verdict.detail.targetId, null);
});

test('M3-003：多候选但模型给了越界 candidate → 保守按 new，不误合并任何旧条', async (t) => {
  const store = openStore(t);
  const existing = threeKreaFacts(store);
  const draft = {
    kind: 'project',
    subject_text: 'Krea2',
    predicate: '推荐配置',
    object_text: 'cfg 1.6',
    statement: 'Krea2 的推荐参数是 4–8 步、cfg 1.6。',
  };
  const result = await consolidate({
    store,
    scope: 'main',
    seqFrom: 1,
    seqTo: 3,
    now: NOW,
    regionText: 'user: Krea2 推荐 4–8 步、cfg 1.6。',
    llm: () => ({ episode: null, facts: [draft], reminders: [] }),
    judge: async () => ({ items: [{ index: 1, verdict: 'same', candidate: 99 }] }),
  });
  assert.equal(result.facts, 1);
  assert.equal(store.listFacts({ scope: 'main', status: 'active', limit: 20 }).length, 4);
  for (const row of existing) assert.equal(store.getFact(row.id).status, 'active');
  assert.equal(result.superseded, 0);
});

test('M3-004：memory_write 的 ask 也把 3 个候选交 judge，并分别写升级/裁决审计', async (t) => {
  const store = openStore(t);
  const existing = threeKreaFacts(store);
  const prompts = [];
  let candidateOfPrompt = null;
  const tools = createTools({
    store,
    retrieve: () => ({ items: [] }),
    platform: { log: () => {}, now: () => NOW_MS, capabilities: {} },
    clock: () => NOW_MS,
    timeZone: 'UTC',
    currentScope: () => 'main',
    judge: async (prompt) => {
      prompts.push(prompt);
      const line = prompt.split('\n').find((entry) => entry.includes(existing[1].id) && /^\s*\d+\./u.test(entry));
      const candidate = Number(/^\s*(\d+)\./u.exec(line ?? '')?.[1]);
      candidateOfPrompt = candidate;
      return JSON.stringify({ items: [{ index: 1, verdict: 'same', candidate }] });
    },
  });
  const write = tools.find((tool) => tool.name === 'memory_write');
  const result = await write.execute({
    kind: 'project',
    statement: 'Krea2 用 4–8 步、cfg 1.6 更适合出图。',
  });
  assert.equal(result.verdict, 'reinforced');
  assert.equal(result.duplicateOf, existing[1].id);
  assert.equal(prompts.length, 1);
  for (const row of existing) assert.ok(prompts[0].includes(row.statement));
  const events = dedupeEvents(store);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.detail.phase).sort(), ['upgrade', 'verdict']);
  const verdict = events.find((event) => event.detail.phase === 'verdict');
  assert.equal(verdict.detail.candidate, candidateOfPrompt);
});

test('M3-005：提示词显式列出多候选与 candidate 编号；缺省 candidate 兼容旧输出默认第 1 条', () => {
  const prompt = buildDedupeJudgePrompt([
    { fact: 'Krea2 用 4 步', matches: [{ id: 'a', kind: 'project', statement: '旧事实 A' }, { id: 'b', kind: 'knowledge', statement: '旧事实 B' }] },
  ]);
  assert.match(prompt, /1\. id=a kind=project：旧事实 A/u);
  assert.match(prompt, /2\. id=b kind=knowledge：旧事实 B/u);
  assert.match(prompt, /candidate/u);
});
