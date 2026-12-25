import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startServer } from '../src/server.js';
import { nextNativePage, parseEmploymentPlan, readEmploymentPage } from '../src/employment.js';
import { researchScope, supportsCohort } from '../src/research-constraints.js';
import { candidates, reviewEvidence } from '../src/evidence-reviewer.js';
import { Site } from '../src/site.js';
import { Store } from '../src/store.js';
import { createEmploymentPlanner, createSummarizer } from '../src/summarizer.js';
import { parseOptions, type Job } from '../src/types.js';
import { wait } from '../src/pool.js';
import { Fixture } from './fixture.js';

const question = '福建省事业编定级 11 级是否正常？';
const plan = parseEmploymentPlan({ facets: [
  { role: 'subject', terms: ['事业编', '事业单位'] }, { role: 'location', terms: ['福建', '福州'] },
  { role: 'detail', terms: ['11级', '11 级', '十一级', '定级'] },
], searches: ['福建 事业编', '事业单位 定级'] });
const options = { mode: 'employment', question, boardIds: [235], concurrency: 1, requestsPerSecond: 50 };

test('问答保留明确分组、实际工作地、届次和用户指定的时间边界', () => {
  const scope = researchScope('只看北京的就业情况，27届按后端和算法分组，不看2025年之前的帖子', {});
  assert.deepEqual(scope.groups, ['后端', '算法']);
  assert.ok(scope.requirements.includes('实际工作地点在北京'));
  assert.equal(scope.cohort, 2027);
  assert.equal(scope.from, '2025-01-01');
  assert.equal(researchScope('27届校招', {}).from, '2025-01-01');
  assert.equal(researchScope('27届校招，时间不限', { from: '2026-01-01' }).from, undefined);
  assert.equal(researchScope('26届和27届对比', {}).cohort, undefined);
  assert.equal(supportsCohort('27届校招', '26届年包30万', '年包30万', 2027), false);
  assert.equal(supportsCohort('薪资', '北京27K', '北京27K', 2027), false);
  assert.equal(supportsCohort('27届校招', '北京27K', '北京27K', 2027), true);
});

test('目录能排除旧帖时不读正文，旧帖被顶起时只检查第一页', async () => {
  const store = new Store(), fixture = forum();
  try {
    const job = store.create(parseOptions(options), fixture.identity!, [fixture.boardList[0]!]);
    job.research!.plan = { ...plan, scope: researchScope('27届校招', {}) };
    const site = new Site(async resource => (await fixture.read(resource)).data);
    const signal = new AbortController().signal;
    const topic = fixture.topics.get(1)!;
    store.add(job, topic);
    await readEmploymentPage(job, { ...topic, lastPostTime: '2024-12-31' }, site, store, signal);
    assert.equal(fixture.calls.length, 0);
    fixture.failure = r => r.kind === 'posts' ? { status: 200, data: [
      { id: 3, floor: 1, content: '福建事业编', time: '2024-12-31T15:59:59Z' },
    ] } : undefined;
    const bumped = fixture.topics.get(900)!;
    store.add(job, bumped);
    await readEmploymentPage(job, bumped, site, store, signal);
    assert.equal(store.counts(job).out_of_scope, 2);
    assert.equal(fixture.calls.length, 2);
  } finally { store.close(); }
});

test('分类送审保留排名靠后的乡镇证据', () => {
  const scope = researchScope('浙江各级公务员情况', {});
  assert.equal(scope.groups.length, 4);
  const rows = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1, topicId: i + 1, title: '公务员', text: i === 99 ? '乡镇街道' : '省直', board: '求职', floor: 1, url: '',
  }));
  const batch = candidates(rows, scope);
  assert.equal(batch.length, 48);
  assert.equal(batch[1]?.topicId, 100);
});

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
    const { question: asked, evidence, candidates } = JSON.parse(input);
    assert.equal(asked, expectedQuestion);
    let content;
    if (candidates) {
      content = { results: candidates.map((row: { id: number; text: string }) => ({ id: row.id, accepted: true, quote: row.text })) };
    } else if (!evidence) { plans++; content = generatedPlan; }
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

test('普通搜索与就业问答同时提交，暂停普通搜索后问答继续，期间采集互斥', async () => {
  const dir = await directory(), fixture = forum(), llm = model();
  fixture.delay = 35;
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: llm.summary, globalRate: 50 });
  try {
    const api = client(app);
    const [ordinary, ai] = await Promise.all([api('jobs', { keyword: '定级', boardIds: [235] }), api('jobs', options)]);
    assert.equal(ordinary.status, 201);
    assert.equal(ai.status, 201);
    const job: Job = await ordinary.json(), research: Job = await ai.json();
    const { schedule } = await (await api('doctor')).json();
    assert.equal(schedule.running, 2);
    assert.equal(schedule.models.limit, 6);
    assert.equal(schedule.forum.concurrency, 20);
    assert.equal((await api('jobs/' + job.id + '/pause', {})).status, 200);
    assert.equal((await api('jobs/' + job.id + '/archive', { run: 1 })).status, 409);
    await app.scanner.settled();
    await until(() => app.store.employmentAnswers(research.id)[0]?.status === 'ready');
    assert.equal(app.store.get(job.id).status, 'paused');
    assert.equal(app.store.get(research.id).status, 'finished_unverified');
    assert.deepEqual(llm.calls(), [1, 1]);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
});

test('苹果面试拆分混合主体，板规和无关面经不入选，孤立主体只进补充候选', async () => {
  const asked = '苹果面试';
  const generated = { facets: [
    { role: 'subject', terms: ['苹果', 'Apple', '面试经验', '面经'] },
    { role: 'detail', terms: ['面试流程', '技术面', 'HR面', '笔试'] },
  ], searches: ['苹果 面试', 'Apple 面经'] };
  const fixture = forum(), store = new Store();
  const site = new Site(async resource => (await fixture.read(resource)).data);
  try {
    const job = store.create(parseOptions({ ...options, question: asked }), fixture.identity!, [fixture.boardList[0]!]);
    const parsed = parseEmploymentPlan(generated, asked);
    job.research!.plan = parsed;
    assert.deepEqual(parsed.facets[0]?.terms, ['苹果', 'Apple', '苹果公司']);
    assert.ok(parsed.facets[1]?.terms.includes('面试'));
    const rows = [
      ['求职广场板规', '苹果公司的面试经验和笔试'],
      ['腾讯面经', '面试经验和笔试'],
      ['秋招交流', '苹果今年招人不多', '腾讯面试主要问算法'],
      ['Apple 校招', '昨天刚过二面'],
      ['苹果面试', '主要问了操作系统和网络', '腾讯面试主要问算法'],
      ['秋招汇总', '苹果校招' + '。'.repeat(500) + '腾讯面经'],
      ['聊秋招', '今天去 apple 面试了'],
      ['秋招总结', '苹果今年没招人。腾讯面试问了很多算法。'],
      ['Apple 校招', '刚过笔试'],
    ];
    for (const [i, row] of rows.entries()) {
      const id = i + 10;
      const topic = { id, boardId: 235, title: row[0]!, replyCount: row.length - 2, lastPostTime: '2026-01-01' };
      fixture.topics.set(id, topic);
      row.slice(1).forEach((content, idx) => fixture.content.set(id + ':' + (idx + 1), content));
      store.add(job, topic);
      await readEmploymentPage(job, topic, site, store, new AbortController().signal);
    }
    assert.equal(fixture.calls.some(r => r.kind === 'posts' && r.id === 10), false);
    const main = store.results(job);
    assert.deepEqual(main.map(m => m.topicId).sort(), [13, 14, 16]);
    assert.deepEqual(main.find(m => m.topicId === 14)?.floors?.map(f => f.floor), [1]);
    assert.deepEqual(store.candidates(job).map(m => m.topicId).sort(), [12, 15, 17, 18]);
    assert.equal(store.employmentMatchCount(job), 3);
  } finally { store.close(); }
});

test('公司对比允许任一公司，明确同时拿到 offer 才要求两个公司分组', () => {
  const input = { facets: [{ role: 'subject', terms: ['腾讯', '字节'] }, { role: 'detail', terms: ['offer'] }] };
  const subjects = (q: string) => parseEmploymentPlan(input, q).facets.filter(f => f.role === 'subject');
  assert.equal(subjects('腾讯和字节的offer对比').length, 1);
  assert.equal(subjects('同时拿到腾讯和字节的offer怎么选').length, 2);
});

test('补充候选单独导出，主结果不足一批时才送审，未通过审核不生成结论', async () => {
  const dir = await directory(), fixture = forum();
  const reviewed: number[] = [];
  const request: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const { candidates } = JSON.parse(body.messages[1].content.split('\n\n')[0]);
    reviewed.push(candidates.length);
    const results = candidates.map(({ id }: { id: number }) => ({ id, accepted: false }));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ results }) } }] });
  };
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: { apiKey: 'fixture', fetch: request } });
  try {
    for (const count of [0, 12]) {
      const job = app.store.create(parseOptions({ ...options, question: '苹果面试' }), fixture.identity!, [fixture.boardList[0]!]);
      job.research!.plan = parseEmploymentPlan({}, '苹果面试');
      for (let id = 1; id <= count + 1; id++) {
        const title = id === 1 ? '苹果秋招' : '苹果面试';
        const topic = { id, boardId: 235, title, replyCount: 0 };
        app.store.add(job, topic);
        app.store.finishTopic(job, topic, id === 1 ? 'candidate' : 'matched', {
          topicId: id, title, boardId: 235, boardName: '求职', kind: 'post', url: '', snippet: title,
          ...(id === 1 ? { candidate: true as const, candidatePriority: 10 } : { relevance: 20 }),
          floors: [{ snippet: title, postId: id, floor: 1, score: 10 }],
        });
      }
      job.status = 'paused';
      job.desiredRunning = false;
      app.store.save(job);
      const api = client(app), path = 'jobs/' + job.id;
      const data = await (await api(path + '/export')).json();
      assert.equal(data.total, count);
      assert.equal(data.candidateTotal, 1);
      assert.equal(data.candidates[0].topicId, 1);
      await api(path + '/answer', { run: job.run });
      await until(() => app.store.employmentAnswers(job.id)[0]?.status === 'ready');
      assert.deepEqual(app.store.employmentAnswers(job.id)[0]?.findings?.items, []);
    }
    assert.deepEqual(reviewed, [1, 12]);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('审核配置校验策略、并发及自定义上限', () => {
  assert.deepEqual(parseOptions(options).review, { mode: 'smart', concurrency: 3 });
  for (const review of [{ mode: 'custom', limit: 0 }, { mode: 'full', concurrency: 7 }, { mode: 'bad' }])
    assert.throws(() => parseOptions({ ...options, review }), /审核/);
});

function reviewFixture(app: Awaited<ReturnType<typeof startServer>>, count: number, review: unknown) {
  const fixture = forum();
  const job = app.store.create(parseOptions({ ...options, review }), fixture.identity!, [fixture.boardList[0]!]);
  job.research!.plan = parseEmploymentPlan(plan, question);
  for (let id = 1; id <= count; id++) {
    const topic = { id, boardId: 235, title: '福建事业编', replyCount: 1 };
    const snippet = '定级经历' + id;
    app.store.add(job, topic);
    app.store.finishTopic(job, topic, 'matched', {
      topicId: id, title: topic.title, boardId: 235, boardName: '求职', kind: 'post', url: '', snippet, relevance: 10,
      floors: [1, 2].map(floor => ({ snippet, postId: id * 10 + floor, floor, score: 10 })),
    });
  }
  job.status = 'paused';
  job.desiredRunning = false;
  app.store.save(job);
  return job;
}

test('深度审核跨过第 200 个主题，去重并发、分批汇总并还原原始引用', async () => {
  const dir = await directory();
  let running = 0, peak = 0, audited = 0, summaries = 0;
  const request: typeof fetch = async (_url, init) => {
    const prompt = JSON.parse(String(init?.body)).messages[1].content.split('\n\n')[0];
    const { candidates, evidence } = JSON.parse(prompt);
    let content;
    if (candidates) {
      assert.ok(candidates.length <= 12);
      peak = Math.max(peak, ++running);
      await wait(candidates[0].id === 1 ? 20 : 2);
      running--;
      audited += candidates.length;
      content = { results: candidates.map((e: EvidenceRow) => ({ id: e.id, accepted: true, quote: e.text })) };
    } else {
      summaries++;
      assert.ok(prompt.length <= 8000);
      const last = evidence.at(-1);
      content = { items: [{ text: last.text, sourceIds: [last.id] }], insufficientEvidence: false };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
  };
  const app = await startServer({ dataDir: dir, port: 0, transport: forum(), summary: { apiKey: 'fixture', fetch: request } });
  try {
    const job = reviewFixture(app, 205, { mode: 'full', concurrency: 3 });
    await client(app)('jobs/' + job.id + '/answer', { run: 1 });
    const answer = () => app.store.employmentAnswers(job.id)[0]!;
    await until(() => answer().status !== 'generating');
    assert.equal(answer().status, 'ready', answer().message);
    assert.equal(audited, 205);
    assert.equal(peak, 3);
    assert.ok(summaries > 1);
    assert.equal(answer().review?.accepted, 205);
    assert.deepEqual(answer().findings?.items[0]?.sourceIds, [205]);
    assert.match(answer().findings!.sources[0]!.url, /topic\/205\/1#1/);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

type EvidenceRow = { id: number; text: string };

test('暂停、续审命中缓存，支持只用已完成批次回答', async () => {
  const dir = await directory();
  const requests: number[] = [];
  const llm = model();
  const request: typeof fetch = async (url, init) => {
    const { candidates } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content.split('\n\n')[0]);
    if (candidates) {
      requests.push(candidates[0].id);
      if ([2, 4].includes(requests.length)) await new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('paused')), { once: true }));
    }
    return llm.summary.fetch(url, init);
  };
  const app = await startServer({ dataDir: dir, port: 0, transport: forum(), summary: { apiKey: 'fixture', fetch: request } });
  try {
    const job = reviewFixture(app, 60, { mode: 'full', concurrency: 1 });
    const action = (action: string) => client(app)('jobs/' + job.id + '/answer', { run: 1, action });
    const answer = () => app.store.employmentAnswers(job.id)[0]!;
    await action('resume');
    await until(() => requests.length === 2);
    await action('pause');
    assert.equal(answer().status, 'paused');
    assert.equal(answer().review?.accepted, 12);
    await action('resume');
    await until(() => requests.length === 4);
    assert.equal(answer().review?.cached, 12);
    await action('finish');
    await until(() => answer().status === 'ready');
    assert.deepEqual(requests, [1, 13, 13, 25]);
    assert.equal(answer().review?.accepted, 24);
    assert.equal(answer().review?.total, 60);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('智能审核达到有效目标或连续三批无新增即停，快速和自定义按上限截断', async () => {
  const dir = await directory(), llm = model();
  let reject = false;
  const request: typeof fetch = async (url, init) => {
    if (!reject) return llm.summary.fetch(url, init);
    const { candidates } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    const results = candidates.map((row: EvidenceRow) => ({ id: row.id, accepted: false }));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ results }) } }] });
  };
  const app = await startServer({ dataDir: dir, port: 0, transport: forum(), summary: { apiKey: 'fixture', fetch: request } });
  try {
    for (const [mode, limit, checked, deny] of [['smart', 0, 36, false], ['smart', 0, 36, true],
      ['quick', 0, 48, false], ['custom', 17, 17, false]] as const) {
      reject = deny;
      const job = reviewFixture(app, 70, { mode, limit, concurrency: 1 });
      await client(app)('jobs/' + job.id + '/answer', { run: 1 });
      const answer = () => app.store.employmentAnswers(job.id)[0]!;
      await until(() => answer().status !== 'generating');
      assert.equal(answer().status, 'ready', answer().message);
      assert.equal(answer().review?.checked, checked);
      assert.equal(answer().review?.accepted, deny ? 0 : checked);
    }
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('智能审核达到 30 条后仍补齐缺少的分类', async () => {
  const store = new Store(), fixture = forum();
  try {
    const job = store.create(parseOptions(options), fixture.identity!, [fixture.boardList[0]!]);
    const scope = researchScope('按后端和算法分组', {});
    const rows = Array.from({ length: 72 }, (_, i) => ({
      id: i + 1, topicId: i + 1, title: '就业', board: '求职', text: '经历' + i, floor: 1, url: '',
    }));
    const reviewer = createSummarizer(fixture, { apiKey: 'fixture', fetch: async (_url, init) => {
      const { candidates } = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
      const results = candidates.map((r: EvidenceRow) => ({
        id: r.id, accepted: true, quote: r.text, group: r.id <= 36 ? '后端' : '算法',
      }));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ results }) } }] });
    } });
    const passed = await reviewEvidence(store, reviewer, job, scope, rows, new AbortController().signal, () => {});
    assert.equal(passed.length, 72);
    assert.equal(passed.filter(row => row.group === '算法').length, 36);
  } finally { store.close(); }
});

test('问答只允许指定模型，只有回答阶段支持自动思考', () => {
  assert.equal(parseOptions(options).models?.answer.thinking, 'auto');
  assert.throws(() => parseOptions({ ...options, models: { plan: { model: 'other', thinking: 'enabled' } } }), /Flash/);
  assert.throws(() => parseOptions({ ...options, models: { review: { model: 'deepseek-flash', thinking: 'auto' } } }), /思考/);
});

test('新问答保存模型设置并分别用于规划、审核和回答', async () => {
  const models = {
    plan: { model: 'deepseek-v4-pro', thinking: 'disabled' },
    review: { model: 'deepseek-v4-pro', thinking: 'enabled' },
    answer: { model: 'deepseek-flash', thinking: 'enabled' },
  };
  const dir = await directory(), llm = model();
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.model + '/' + body.thinking.type);
    return llm.summary.fetch(url, init);
  };
  const app = await startServer({ dataDir: dir, port: 0, transport: forum(), summary: { apiKey: 'fixture', fetch: request } });
  try {
    const response = await client(app)('jobs', { ...options, models });
    assert.equal(response.status, 201);
    const job: Job = await response.json();
    assert.deepEqual(job.options.models, models);
    await until(() => app.store.employmentAnswers(job.id)[0]?.status === 'ready');
    assert.equal(app.store.employmentAnswers(job.id)[0]?.thinking, true);
    assert.deepEqual(calls, ['deepseek-v4-pro/disabled', 'deepseek-v4-pro/enabled', 'deepseek-flash/enabled']);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('分批审核后仅向 Pro 提交合格原文，跨组结论被丢弃，续搜复用审核', async () => {
  const dir = await directory(), fixture = forum();
  const asked = '北京27届校招薪资，按后端和算法分组';
  const texts = ['北京27届后端月薪28K', '26届北京后端月薪25K', '北京人，27届算法工作地杭州', '北京27届算法月薪31K'];
  const calls: string[] = [];
  const request: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body.model + '/' + body.thinking.type);
    const input = JSON.parse(body.messages[1].content.split('\n\n')[0]);
    let output;
    if (input.candidates) {
      output = { results: texts.map((quote, i) => ({
        id: i + 1, quote, accepted: i !== 2, group: i < 2 ? '后端' : '算法',
      })) };
    } else {
      assert.deepEqual(input.evidence.map((e: { text: string }) => e.text), [texts[0], texts[3]]);
      output = { items: [
        { text: '后端月薪28K', sourceIds: [1] }, { text: '算法月薪31K', sourceIds: [2] },
        { text: '合并统计', sourceIds: [1, 2] }, { text: '26届薪资', sourceIds: [1] },
      ], insufficientEvidence: false };
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
  };
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: { apiKey: 'fixture', fetch: request } });
  try {
    const job = app.store.create(parseOptions({ ...options, question: asked }), fixture.identity!, [fixture.boardList[0]!]);
    job.research!.plan = parseEmploymentPlan({ ...plan, scope: { requirements: ['实际工作地点在北京'] } }, asked);
    const topic = fixture.topics.get(1)!;
    app.store.add(job, topic);
    app.store.finishTopic(job, topic, 'matched', {
      topicId: topic.id, title: topic.title, boardId: 235, boardName: '求职', kind: 'post', url: '', snippet: '', relevance: 10,
      floors: texts.map((snippet, i) => ({ snippet, postId: i + 1, floor: i + 1, score: 10 })),
    });
    for (const run of [1, 2]) {
      if (run === 2) app.store.resume(job);
      job.status = 'paused';
      job.desiredRunning = false;
      app.store.save(job);
      await client(app)('jobs/' + job.id + '/answer', { run });
      await until(() => app.store.employmentAnswers(job.id).find(a => a.run === run)?.status === 'ready');
      const answer = app.store.employmentAnswers(job.id)[0]!;
      assert.equal(answer.review?.cached, run === 1 ? 0 : 4);
      assert.deepEqual(answer.findings?.items.map(item => item.heading), ['后端', '算法']);
      assert.equal(answer.findings?.insufficientEvidence, true);
    }
    assert.deepEqual(calls, ['deepseek-flash/disabled', 'deepseek-v4-pro/enabled', 'deepseek-v4-pro/enabled']);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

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
