import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { SummaryRunner } from '../src/summary-runner.js';
import { createSummarizer } from '../src/summarizer.js';
import { topicUrl } from '../src/site.js';
import { wait } from '../src/pool.js';
import { parseOptions, type Job } from '../src/types.js';
import { Fixture } from './fixture.js';

async function temporaryDirectory() {
  await mkdir('test-artifacts', { recursive: true });
  return mkdtemp(resolve('test-artifacts', 'summary-'));
}

function seed(store: Store, fixture: Fixture, total: number) {
  const job = store.create(parseOptions({ keyword: 'needle', boardIds: [235], requestsPerSecond: 50 }),
    fixture.identity!, [fixture.boardList[0]!]);
  for (let id = 1; id <= total; id++) {
    const topic = { id, boardId: 235, title: `needle topic-${id}`, replyCount: id === 21 ? 100 : 0 };
    const floor = id === 21 ? 100 : id === 5 ? 1 : undefined;
    fixture.topics.set(id, topic);
    store.add(job, topic);
    store.finishTopic(job, topic, 'matched', { topicId: id, boardId: 235, boardName: '求职广场',
      title: topic.title, kind: floor ? 'post' : 'title', floor, snippet: '历史命中片段',
      url: topicUrl(job.session.forumBase, id, floor) });
  }
  job.status = 'paused';
  job.desiredRunning = false;
  store.save(job);
  return job;
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(10);
  }
  assert.fail('等待全量摘要状态变化超时');
}

test('HTTP 全量摘要遍历所有命中，落盘详细报告并保留跨页引用和失败范围', async () => {
  const dir = await temporaryDirectory();
  const fixture = new Fixture();
  fixture.content.set('21:99', '这个岗位需要现场工作');
  fixture.content.set('21:100', 'needle 完整楼层正文');
  fixture.content.set('21:101', '补充说明，这是实习岗');
  for (let id = 1; id < 21; id++) {
    if (id !== 5) fixture.content.set(`${id}:1`, `needle ${'岗位细节和相关条件。'.repeat(45)}`);
  }
  fixture.failure = resource => resource.kind === 'posts' && resource.id === 4 ? { status: 403 } : undefined;
  await writeFile(resolve(dir, 'deepseek-key'), '\uFEFFfixture-llm-key\r\n');
  const previousKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const sentTopics = new Set<string>();
  let modelCalls = 0, sawContext = false;
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, summary: {
    fetch: async (url, init) => {
      modelCalls++;
      assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-llm-key');
      const request = JSON.parse(String(init?.body));
      assert.equal(request.model, 'deepseek-flash');
      assert.deepEqual(request.thinking, { type: 'disabled' });
      assert.deepEqual(request.tools, []);
      assert.equal(request.tool_choice, 'none');
      assert.deepEqual(request.response_format, { type: 'json_object' });
      const material = request.messages[1].content.split('\n\n')[0];
      assert.ok(material.length <= 8000);
      assert.equal(material.includes('历史命中片段'), false);
      const { evidence, findings } = JSON.parse(material);
      if (evidence) {
        for (const row of evidence) sentTopics.add(row.title);
        sawContext ||= [99, 100, 101].every(floor => evidence.some((row: { floor: number }) => row.floor === floor));
      }
      const id = evidence
        ? (evidence.find((row: { floor: number }) => row.floor === 100) ?? evidence.at(-1)).id
        : findings.at(-1).sourceIds[0];
      const text = JSON.stringify({ insufficientEvidence: false, items: [
        { ...(evidence && { heading: '岗位讨论' }), text: '有来源的发现', sourceIds: [String(id), 999, id, id, id] },
        ...(evidence ? [{ heading: '无来源的发现', text: '无法校验来源', sourceIds: [999] }] : []),
      ] });
      return Response.json({ usage: { prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 9, completion_tokens: 2 },
        choices: [{ finish_reason: 'stop', message: { content: text } }] });
    },
  } }).finally(() => { if (previousKey !== undefined) process.env.DEEPSEEK_API_KEY = previousKey; });
  try {
    const job = seed(app.store, fixture, 21);
    const url = `${app.origin}/api/jobs/${job.id}/summarize?run=1`;
    const headers = { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' };
    const start = (data: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(data) });
    const status = async () => (await fetch(url, { headers })).json();
    assert.equal((await fetch(url)).status, 401);
    assert.equal(await status(), null);
    assert.equal((await fetch(app.origin + '/deepseek-key')).status, 404);
    assert.equal((await start({ run: 1, mode: 'short' })).status, 400);
    assert.equal((await start({ run: 2 })).status, 409);
    fixture.setSession({ ...job.session, accountId: 'other' });
    assert.equal((await start({ run: 1 })).status, 409);
    fixture.setSession(job.session);
    const initial = await Promise.all([start({ run: 1 }), start({ run: 1 })]);
    for (const response of initial) assert.equal(response.status, 202);
    await until(async () => (await status()).status === 'completed');
    const result = await (await fetch(url + '&result=1', { headers })).json();
    assert.deepEqual(result.failures.map((row: { topicId: number; outcome: string }) => [row.topicId, row.outcome]),
      [[4, 'failed'], [5, 'empty']]);
    assert.equal(result.summary.coverage.totalMatchedTopics, 21);
    assert.equal(result.summary.coverage.usedTopics, 19);
    assert.equal(result.summary.coverage.scanStatus, 'paused');
    assert.ok(result.detailed.sources.some((source: { url: string }) => source.url.endsWith('/topic/21/10#0')));
    assert.ok(result.summary.sources.some((source: { url: string }) => source.url.endsWith('/topic/21/10#0')));
    assert.equal(sentTopics.size, 19);
    assert.equal(sentTopics.has('needle topic-21'), true);
    assert.equal(sawContext, true);
    assert.equal(modelCalls, (await status()).batches + 1);
    assert.equal(result.summary.coverage.droppedItems, (await status()).batches);
    assert.ok(result.detailed.items.every((item: { sourceIds: number[] }) => item.sourceIds.length === 1));
    assert.deepEqual(result.summary.usage, { cacheHit: 4 * modelCalls, cacheMiss: 9 * modelCalls, output: 2 * modelCalls });
    const completedCalls = modelCalls;
    assert.equal((await start({ run: 1 })).status, 200);
    assert.equal(modelCalls, completedCalls);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('整批没有有效引用时仍拒绝创建摘要', async () => {
  const summarizer = createSummarizer(new Fixture(), { apiKey: 'fixture', fetch: async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ insufficientEvidence: false,
      items: [{ text: '无来源的发现', sourceIds: ['楼层 1', 2] }, { text: '缺少来源的发现' }] }) } }],
  }) });
  await assert.rejects(summarizer.summarize('{}',
    [{ id: 1, title: '帖子', floor: 1, url: 'https://www.cc98.org/topic/1/1#1' }],
    new AbortController().signal, () => {}, 'short'), { code: 'SUMMARY_OUTPUT', message: /2 条要点都没有可核对/ });
});

test('摘要兼容可恢复的 JSON 包装和细微结构偏差', async () => {
  let content = '以下是结果：\n{"items":[{"text":"正文保留 ,} 标点","sourceIds":[1,],},]}\n生成完毕';
  let finish = 'stop';
  const summarizer = createSummarizer(new Fixture(), { apiKey: 'fixture', fetch: async () => Response.json({
    choices: [{ finish_reason: finish, message: { content } }],
  }) });
  const request = (mode: 'short' | 'detailed' = 'detailed') => summarizer.summarize('{}',
    [{ id: 1, title: '帖子', floor: 1, url: 'https://www.cc98.org/topic/1/1#1' }],
    new AbortController().signal, () => {}, mode);
  const recovered = await request();
  assert.equal(recovered.insufficientEvidence, true);
  assert.equal(recovered.items[0]?.text, '正文保留 ,} 标点');
  assert.equal(recovered.items[0]?.heading, '正文保留 ,} 标点');
  const items = Array.from({ length: 6 }, (_, i) => ({ text: `第 ${i + 1} 条`, sourceIds: [1] }));
  content = JSON.stringify(items);
  const limited = await request('short');
  assert.equal(limited.items.length, 5);
  assert.equal(limited.droppedItems, 1);

  content = '{"insufficientEvidence":false}';
  await assert.rejects(request(), { message: /缺少 items 数组/ });
  content = '{"items":[{"text":"这条正文没有闭合';
  await assert.rejects(request(), { message: /无法解析为 JSON/ });
  finish = 'length';
  content = JSON.stringify({ items, insufficientEvidence: false });
  await assert.rejects(request(), { message: /输出长度上限/ });
});

test('473 个命中分批归并，重启后保留完成批次并确认重试未确认请求', async () => {
  const dir = await temporaryDirectory();
  const path = resolve(dir, 'tasks.sqlite');
  let store = new Store(path);
  const job = seed(store, new Fixture(), 473);
  const requests: number[] = [];
  const extracted = new Set<number>();
  let mergeCalls = 0;
  let interrupted = false;
  const summarizer: ConstructorParameters<typeof SummaryRunner>[1] = {
    enabled: true,
    checkSession() {},
    async extract(snapshot: Job, matches, signal, beforeRequest) {
      const first = matches[0]!.topicId;
      requests.push(first);
      beforeRequest(JSON.stringify(matches.map(match => match.topicId)));
      if (first === 21 && !interrupted) {
        interrupted = true;
        await wait(15000, signal);
      }
      for (const match of matches) extracted.add(match.topicId);
      const last = matches.at(-1)!;
      const sources = [{ id: 1, title: last.title, floor: 1, url: topicUrl(snapshot.session.forumBase, last.topicId, 1) }];
      return { result: { sources, items: [{ heading: '发现', text: last.title, sourceIds: [1] }], insufficientEvidence: false },
        outcomes: matches.map(match => ({ topicId: match.topicId, failedPages: 0, outcome: 'included' })), usedFloors: matches.length };
    },
    async summarize(prompt, sources, _signal, beforeRequest) {
      mergeCalls++;
      assert.ok(prompt.length <= 8000);
      beforeRequest(prompt);
      const { findings } = JSON.parse(prompt);
      const id = findings.at(-1).sourceIds[0];
      return { items: [{ text: findings.at(-1).text, sourceIds: [id] }], sources: sources.filter(source => source.id === id),
        insufficientEvidence: false };
    },
  };
  let runner = new SummaryRunner(store, summarizer);
  try {
    runner.start(job, job.run, false);
    await until(() => interrupted);
    await runner.close();
    store.close();
    store = new Store(path);
    runner = new SummaryRunner(store, summarizer);
    assert.equal(runner.status(job.id, job.run)?.processed, 20);
    assert.equal(runner.status(job.id, job.run)?.needsRetry, true);
    assert.throws(() => runner.start(job, job.run, false), { code: 'BUSY' });
    runner.start(job, job.run, true);
    await until(() => runner.status(job.id, job.run)?.status === 'completed');
    assert.equal(requests.filter(id => id === 1).length, 1);
    assert.equal(requests.filter(id => id === 21).length, 2);
    assert.equal(extracted.size, 473);
    assert.equal(runner.status(job.id, job.run)?.batches, 24);
    assert.equal(mergeCalls, 1);
    const result = runner.result(job.id, job.run);
    assert.equal(result.detailed.items.length, 24);
    assert.match(result.summary.sources[0]!.url, /\/topic\/473\/1#1$/);
  } finally {
    await runner.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('合并按材料预算打包，去重时保留来源并区分不同上下文', async () => {
  const store = new Store();
  const job = seed(store, new Fixture(), 160);
  const payloads: { mode: string; findings: { heading?: string; text: string; sourceIds: number[] }[] }[] = [];
  const runner = new SummaryRunner(store, {
    enabled: true,
    checkSession() {},
    async extract(snapshot, matches) {
      const first = matches[0]!.topicId;
      const sources = [{ id: 1, title: '模拟帖子', floor: 1, url: topicUrl(snapshot.session.forumBase, first, 1) }];
      const items = [
        { heading: '校招', text: '各批都重复的发现', sourceIds: [1] },
        { heading: '社招', text: '各批都重复的发现', sourceIds: [1] },
        ...Array.from({ length: 6 }, (_, index) => ({
          heading: '不同条件', text: `发现 ${first}-${index} ${'条件相关的材料。'.repeat(35)}`, sourceIds: [1],
        })),
      ];
      return { result: { items, sources, insufficientEvidence: false },
        outcomes: matches.map(match => ({ topicId: match.topicId, failedPages: 0, outcome: 'included' })), usedFloors: matches.length };
    },
    async summarize(prompt, sources, _signal, beforeRequest, mode) {
      assert.ok(prompt.length <= 8000);
      beforeRequest(prompt);
      const { findings } = JSON.parse(prompt);
      payloads.push({ mode, findings });
      const id = findings.at(-1).sourceIds[0];
      return { items: [{ text: findings.at(-1).text, sourceIds: [id] }], sources: sources.filter(source => source.id === id),
        insufficientEvidence: false };
    },
  });
  try {
    runner.start(job, job.run, false);
    await until(() => runner.status(job.id, job.run)?.status === 'completed');
    const firstLayer = payloads.filter(payload => payload.mode === 'merge').flatMap(payload => payload.findings);
    const duplicates = firstLayer.filter(row => row.text === '各批都重复的发现');
    assert.deepEqual(duplicates.map(row => row.heading), ['校招', '社招']);
    assert.ok(duplicates.every(row => row.sourceIds.length === 3));
    assert.equal(firstLayer.length, 50);
    assert.ok(payloads.length < 6);
    assert.equal(runner.result(job.id, job.run).detailed.items.length, 64);
  } finally {
    await runner.close();
    store.close();
  }
});

test('旧版任务续跑时沿用原有合并批次编号和已完成结果', async () => {
  const store = new Store();
  const job = seed(store, new Fixture(), 20);
  const report = { job, status: 'paused' as const, topicIds: store.summaryTopicIds(job), processed: 20, included: 20,
    empty: 0, failed: 0, usedFloors: 20, readFailures: 0, batches: 1 };
  const source = { id: 1, title: '帖子', floor: 1, url: topicUrl(job.session.forumBase, 1, 1) };
  store.commitSummaryStep(report, 'batch/0', { result: { sources: [source], insufficientEvidence: false,
    items: Array.from({ length: 13 }, (_, index) => ({ text: `发现 ${index}`, sourceIds: [1] })) } });
  store.commitSummaryStep(report, 'merge/0/0', { result: { sources: [source], insufficientEvidence: false,
    items: [{ text: '已合并完成', sourceIds: [1] }] } });
  const prompts: string[] = [];
  const runner = new SummaryRunner(store, {
    enabled: true,
    checkSession() {},
    async extract() { throw new Error('完成的取材批次不应重发'); },
    async summarize(prompt, sources, _signal, beforeRequest, mode) {
      assert.equal(mode, 'short');
      prompts.push(prompt);
      beforeRequest(prompt);
      return { items: [{ text: '最终结果', sourceIds: [1] }], sources, insufficientEvidence: false };
    },
  });
  try {
    runner.start(job, job.run, false);
    await until(() => runner.status(job.id, job.run)?.status === 'completed');
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]?.includes('已合并完成'));
    assert.ok(prompts[0]?.includes('发现 12'));
  } finally {
    await runner.close();
    store.close();
  }
});
