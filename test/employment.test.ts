import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startServer } from '../src/server.js';
import { nextNativePage, parseEmploymentPlan } from '../src/employment.js';
import { Site } from '../src/site.js';
import { Store } from '../src/store.js';
import { createEmploymentPlanner } from '../src/summarizer.js';
import { parseOptions, type Job } from '../src/types.js';
import { wait } from '../src/pool.js';
import { Fixture } from './fixture.js';

const question = '福建省事业编定级 11 级是否正常？';
const plan = parseEmploymentPlan({ facets: [
  { role: 'subject', terms: ['事业编', '事业单位'] }, { role: 'location', terms: ['福建', '福州'] },
  { role: 'detail', terms: ['11级', '11 级', '十一级', '定级'] },
], searches: ['福建 事业编', '事业单位 定级'] });
const options = { mode: 'employment', question, boardIds: [235], concurrency: 1, requestsPerSecond: 50 };

async function directory() {
  await mkdir('test-artifacts', { recursive: true });
  return mkdtemp(resolve('test-artifacts', 'employment-'));
}

async function until(check: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail('等待任务更新超时');
}

function forum() {
  const fixture = new Fixture();
  fixture.topics.clear(); fixture.content.clear(); fixture.pinned = [];
  for (const [id, title, replyCount, boardId] of [
    [1, '聊聊近况', 21, 235], [900, '福建事业编定级交流', 30, 235],
    [77, '福建事业单位十一级？', 2, 235], [902, '福建事业编定级经验', 1, 68],
  ] as const) fixture.topics.set(id, { id, title, replyCount, boardId, lastPostTime: '2026-01-01' });
  fixture.content.set('900:2', '我在福建某事业单位入职，单位给的是专技十一级。');
  fixture.content.set('1:22', '我在福州的事业编定级是十一级。仅是自己的情况。');
  fixture.content.set('902:1', '跨版材料不应进入取材。');
  fixture.failure = resource => {
    if (resource.kind === 'topicSearch') return { status: 200, data: [1, 900, 902].map(id => fixture.topics.get(id)) };
    const scoped = [...fixture.topics.values()].filter(topic => topic.boardId === 235);
    if (resource.kind === 'board') return { status: 200, data: { id: 235, name: '求职广场', topicCount: scoped.length } };
    if (resource.kind === 'topics') return { status: 200, data: scoped.slice(resource.from, resource.from + resource.size) };
  };
  return fixture;
}

function model(expectedQuestion = question, generatedPlan: unknown = plan) {
  let plans = 0, answers = 0;
  const request: typeof fetch = async (_url, init) => {
    const input = JSON.parse(String(init?.body)).messages[1].content.split('\n\n')[0];
    assert.ok(input.length <= 8000);
    const { question: asked, evidence } = JSON.parse(input);
    assert.equal(asked, expectedQuestion);
    let content;
    if (!evidence) { plans++; content = generatedPlan; }
    else {
      answers++;
      const fact = evidence.find((row: { text: string }) => row.text.includes('自己的情况')) ?? evidence[0];
      content = { items: [{ text: '楼层记录了个人定级经历，仍缺少判断普遍规则的依据。', sourceIds: [fact.id, 999] }],
        insufficientEvidence: true };
    }
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] });
  };
  return { summary: { apiKey: 'fixture', fetch: request }, calls: () => [plans, answers] };
}

function client(app: Awaited<ReturnType<typeof startServer>>) {
  return (path: string, data?: unknown) => fetch(app.origin + '/api/' + path, { method: data === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
}

test('按相关性先读候选，暂停后使用已核实楼层回答，重启继续并保留两份快照', async () => {
  const dir = await directory();
  const fixture = forum(), llm = model();
  let app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: llm.summary });
  try {
    let api = client(app);
    const created = await api('jobs', options);
    assert.equal(created.status, 201);
    const job: Job = await created.json();
    const path = `jobs/${job.id}`;
    assert.equal((await api(path + '/answer', { run: 1 })).status, 409);
    await until(() => app.store.employmentMatchCount(job) > 0);
    const paused: Job = await (await api(path + '/pause', {})).json();
    assert.equal(paused.status, 'paused');
    const firstBody = fixture.calls.find(resource => resource.kind === 'posts');
    assert.equal(firstBody && 'id' in firstBody && firstBody.id, 900);
    assert.equal(fixture.calls.some(resource => resource.kind === 'posts' && resource.id === 902), false);
    const count = fixture.calls.length;
    const result = await (await api(path + '/results')).json();
    assert.equal(result.results[0].floor, 2);
    assert.equal(result.total, 1);
    assert.deepEqual(llm.calls(), [1, 0]);
    await Promise.all([api(path + '/answer', { run: 1 }), api(path + '/answer', { run: 1 })]);
    await until(() => app.store.employmentAnswers(job.id)[0]?.status === 'ready');
    const first = app.store.employmentAnswers(job.id)[0]!;
    assert.equal(first.scanStatus, 'paused');
    assert.deepEqual(first.findings?.items[0]?.sourceIds, [1]);
    assert.match(first.findings!.sources[0]!.url, /\/topic\/900\/1#2$/);
    await wait(50);
    assert.equal(fixture.calls.length, count);
    assert.deepEqual(llm.calls(), [1, 1]);
    await app.close();
    const nextFixture = forum();
    app = await startServer({ dataDir: dir, port: 0, transport: nextFixture, summary: llm.summary });
    api = client(app);
    assert.equal((await (await api(path)).json()).status, 'paused');
    assert.equal((await (await api('boards?cached=1')).json())[0].id, 235);
    assert.deepEqual(await (await api(path + '/answer')).json(), [first]);
    assert.equal(nextFixture.calls.length, 0);
    nextFixture.setSession({ ...job.session, accountId: '123' });
    assert.notEqual((await api(path + '/resume', {})).status, 200);
    nextFixture.setSession(job.session);
    assert.equal((await api(path + '/resume', {})).status, 200);
    await app.scanner.settled();
    await until(() => app.store.employmentAnswers(job.id)[0]?.run === 2 && app.store.employmentAnswers(job.id)[0]?.status === 'ready');
    const latest = await (await api(path + '/results')).json();
    assert.equal(latest.job.status, 'finished_unverified');
    assert.equal(latest.job.requests > paused.requests, true);
    assert.deepEqual(new Set(latest.results.map((hit: { topicId: number }) => hit.topicId)), new Set([900, 1]));
    assert.equal(nextFixture.calls.some(r => r.kind === 'posts' && r.id === 900 && r.from === 0), false);
    assert.equal(nextFixture.calls.some(r => r.kind === 'topicSearch' && r.keyword === plan.searches[0] && r.from === 0), false);
    assert.match(latest.answers[0].findings.sources[0].url, /\/topic\/1\/3#2$/);
    assert.deepEqual(latest.answers[1], first);
    assert.deepEqual(llm.calls(), [1, 2]);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('站内搜索不可用时目录补扫可超过 300 次请求和累计 90 秒，发现深层回复后自动回答', async () => {
  const dir = await directory(), fixture = forum(), llm = model();
  fixture.topics.delete(77); fixture.topics.delete(900); fixture.topics.delete(902);
  fixture.topics.get(1)!.replyCount = 3000; fixture.content.clear();
  fixture.content.set('1:3001', '我在福建事业单位定级十一级。');
  const normal = fixture.failure!;
  fixture.failure = r => r.kind === 'topicSearch' ? { status: 403 } : normal(r);
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: llm.summary });
  try {
    const job = app.store.create(parseOptions(options), fixture.identity!, [fixture.boardList[0]!]);
    job.status = 'paused'; job.desiredRunning = false; job.research!.elapsedMs = 91_000; job.research!.plan = plan;
    app.store.save(job);
    app.scanner.resume(job.id);
    await app.scanner.settled();
    const finished = app.store.get(job.id);
    assert.equal(finished.status, 'finished_unverified');
    assert.ok(finished.requests > 300 && finished.research!.elapsedMs > 91_000);
    assert.match(finished.research!.native.note!, /版面目录补查/);
    assert.equal(app.store.results(finished)[0]!.floor, 3001);
    await until(() => app.store.employmentAnswers(job.id)[0]?.status === 'ready');
    assert.deepEqual(llm.calls(), [0, 1]);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('计划生成期间也可暂停，零证据快照直接标明不足', async () => {
  const dir = await directory(), fixture = forum();
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: { apiKey: 'fixture',
    fetch: async (_url, init) => { await wait(60000, init!.signal!); throw new Error('意外完成'); } } });
  try {
    const api = client(app);
    const job = await (await api('jobs', options)).json();
    const path = `jobs/${job.id}`;
    await api(path + '/pause', {});
    const answer = await (await api(path + '/answer', { run: 1 })).json();
    assert.equal(answer.status, 'ready');
    assert.equal(answer.findings.insufficientEvidence, true);
    assert.deepEqual(answer.evidence, []);
    assert.deepEqual(fixture.calls.map(call => call.kind), ['boards']);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('模型连接被系统拒绝时保留错误码，任务停在生成检索计划阶段', async () => {
  const dir = await directory(), fixture = forum();
  const denied = Object.assign(new Error('connect EACCES'), { code: 'EACCES' });
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: {
    apiKey: 'fixture', fetch: async () => { throw new TypeError('fetch failed', { cause: denied }); },
  } });
  try {
    const job = await app.scanner.start(parseOptions(options));
    await app.scanner.settled();
    const paused = app.store.get(job.id);
    assert.equal(paused.status, 'paused');
    assert.match(paused.message!, /生成检索计划失败.*EACCES/);
    assert.equal(paused.research?.plan, undefined);
    assert.deepEqual(fixture.calls.map(call => call.kind), ['boards']);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('计划按有效词去重限量，末尾的主体和其他可用分组仍能用于搜索', () => {
  const detail = { role: 'detail', terms: '开奖' };
  const extras = Array.from({ length: 5 }, (_, i) => ({ role: 'detail', terms: ['条件' + i] }));
  const dirty = { facets: [null, detail, detail, ...extras, { role: ' Subject ', terms: [
    '', '字节跳动', 'ByteDance', 'bytedance', null, '词'.repeat(41), '字节', 'a', 'b', 'c', 'd',
  ] }], searches: [null, '', '字节跳动  开奖', '字节跳动 开奖', '1', '2', '3', '4', '5'] };
  const normalized = parseEmploymentPlan(dirty);
  assert.equal(normalized.facets.length, 5);
  assert.equal(normalized.facets.filter(facet => facet.terms.includes('开奖')).length, 1);
  assert.deepEqual(normalized.facets[0], { role: 'subject', terms: ['字节跳动', 'ByteDance', '字节', 'a', 'b', 'c'] });
  assert.deepEqual(normalized.searches, ['字节跳动 开奖', '1', '2', '3', '4']);
  const missingQueries = parseEmploymentPlan({ facets: [detail, normalized.facets[0]], searches: [{}] });
  assert.ok(missingQueries.searches.includes('字节跳动 开奖'));
  assert.match(missingQueries.note!, /短查询/);
});

test('计划缺少主体时沿用原生短查询，从原问题补主体并实际读取相关楼层', async () => {
  const asked = '字节跳动开奖情况';
  const llm = model(asked, { facets: [{ role: 'detail', terms: ['开奖'] }], searches: ['字节 谈薪'] });
  const dir = await directory(), fixture = forum();
  fixture.content.set('900:2', '字节跳动校招开奖，聊一下 offer 薪资。');
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: llm.summary });
  try {
    const job = await app.scanner.start(parseOptions({ ...options, question: asked }));
    await app.scanner.settled();
    const finished = app.store.get(job.id);
    assert.equal(finished.status, 'finished_unverified');
    assert.deepEqual(finished.research!.plan!.searches, ['字节 谈薪']);
    assert.match(finished.research!.plan!.note!, /原问题/);
    assert.ok(fixture.calls.some(r => r.kind === 'topicSearch' && r.keyword === '字节 谈薪'));
    assert.equal(app.store.results(finished)[0]?.floor, 2);
    await until(() => app.store.employmentAnswers(job.id)[0]?.status === 'ready');
    assert.deepEqual(llm.calls(), [1, 1]);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('损坏的计划 JSON 仍可从原问题组合公司别名和完整短语', async () => {
  const createPlan = createEmploymentPlanner({ apiKey: 'fixture', fetch: async () =>
    Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{invalid json}' } }] }) });
  const recovered = await createPlan('字节跳动开奖情况', new AbortController().signal);
  assert.deepEqual(recovered.facets, [{ role: 'subject', terms: ['字节跳动', '字节', 'ByteDance'] }, { role: 'detail', terms: ['开奖'] }]);
  assert.ok(recovered.searches.includes('字节跳动 开奖') && recovered.searches.includes('字节 开奖'));
  assert.match(recovered.note!, /原问题/);
  assert.throws(() => parseEmploymentPlan({}, '？？'), /请在问题里写明/);
});

test('原生检索轮换短查询并从保存的下一页继续，重复页只入队一次', async () => {
  const store = new Store();
  try {
    const fixture = forum();
    const job = store.create(parseOptions(options), fixture.identity!, [fixture.boardList[0]!]);
    job.research!.plan = plan;
    const calls: [string, number][] = [];
    const full = Array.from({ length: 20 }, (_, id) => ({ id: id + 1, title: id === 19 ? '福建事业编定级交流' : '普通主题', replyCount: 0 }));
    const site = new Site(async resource => {
      assert.ok(resource.kind === 'topicSearch');
      calls.push([resource.keyword, resource.from]);
      return resource.keyword === plan.searches[0] ? (resource.from ? [...full].reverse() : full) : [];
    });
    const signal = new AbortController().signal;
    await nextNativePage(job, site, store, signal);
    store.save(job);
    const restored = store.get(job.id);
    await nextNativePage(restored, site, store, signal);
    await nextNativePage(restored, site, store, signal);
    assert.equal(restored.research!.native.done, true);
    assert.deepEqual(calls, [[plan.searches[0], 0], [plan.searches[1], 0], [plan.searches[0], 20]]);
    assert.equal(store.counts(job).total, 20);
    assert.equal(store.claim(job)!.id, 20);
  } finally { store.close(); }
});
