import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.js';
import { parseOptions } from '../src/types.js';
import { wait } from '../src/pool.js';
import { Fixture } from './fixture.js';

async function setup(t: test.TestContext, employment = false) {
  const dataDir = await mkdtemp(join(tmpdir(), 'cc98-archive-'));
  const forum = new Fixture();
  const open = () => startServer({ dataDir, transport: forum, port: 0 });
  let app = await open();
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const options = parseOptions({ boardIds: [235], concurrency: 1, requestsPerSecond: 50,
    ...(employment ? { mode: 'employment', question: '测试' } : { keyword: 'needle' }) });
  const job = app.store.create(options, forum.identity!, [forum.boardList[0]!]);
  const topic = forum.topics.get(1)!;
  app.store.add(job, topic);
  app.store.finishTopic(job, topic, employment ? 'pending' : 'matched', {
    topicId: 1, boardId: 235, boardName: '求职广场', title: topic.title, snippet: '片段', kind: 'post', url: '',
    ...(employment && { relevance: 42 }),
  });
  job.status = 'paused';
  job.desiredRunning = false;
  app.store.save(job);
  async function request(path: string, data?: object) {
    return fetch(app.origin + '/api/' + path, { method: data ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + app.token }, body: data && JSON.stringify(data) });
  }
  async function start(run = 1) {
    const response = await request('jobs/' + job.id + '/archive', { run });
    assert.equal(response.status, 202);
    return (await response.json()).id as string;
  }
  async function until(id: string, state: string) {
    for (let i = 0; i < 250; i++) {
      const task = app.store.archives.status(id);
      if (task.status === state) return task;
      await wait(20);
    }
    assert.fail(JSON.stringify(app.store.archives.status(id)));
  }
  return { forum, request, start, until, job, get store() { return app.store; },
    restart: async () => { await app.close(); app = await open(); } };
}

test('续搜仅采新增和变化主题，跨轮导出包含复用全文且旧轮次保持原样', async t => {
  const ctx = await setup(t, true);
  const { job, start, until, forum, request } = ctx;
  const first = await start();
  await until(first, 'completed');
  function nextRun(topicId: number) {
    const next = ctx.store.resume(ctx.store.get(job.id));
    const topic = forum.topics.get(topicId)!;
    ctx.store.add(next, topic);
    ctx.store.finishTopic(next, topic, 'pending', {
      topicId, boardId: 235, boardName: '求职广场', title: topic.title, snippet: '片段', kind: 'post', url: '', relevance: 42,
    });
    next.status = 'paused';
    next.desiredRunning = false;
    ctx.store.save(next);
  }
  nextRun(2);
  forum.calls.length = 0;
  const second = await start(2);
  const status = await until(second, 'completed');
  assert.equal(status.reused, 1);
  assert.equal(status.posts, 113);
  assert.ok(forum.calls.every(r => 'id' in r && r.id === 2));
  await ctx.restart();
  const exported = await (await request('archives/' + second + '/export')).json();
  assert.equal(exported.metadata.reusedTopics, 1);
  assert.equal(exported.topics[0].posts.length, 101);
  forum.topics.get(2)!.replyCount++;
  nextRun(2);
  forum.calls.length = 0;
  const third = await start(3);
  assert.equal((await until(third, 'completed')).posts, 114);
  assert.ok(forum.calls.every(r => 'id' in r && r.id === 2));
  const lines = await (await request('archives/' + third + '/export?format=jsonl')).text();
  assert.equal(lines.trim().split('\n').length, 114);
  assert.equal((await (await request('archives/' + second + '/export')).json()).topics[1].posts.length, 12);
});

test('全文导出 101 层，保留原文和纯文本，匿名楼层不写作者，JSONL 每行一层', async t => {
  const { forum, request, start, until, job } = await setup(t);
  const long = '正文'.repeat(5000);
  forum.failure = r => {
    if (r.kind === 'posts' && !r.from) return { status: 200, data: Array.from({ length: 10 }, (_, i) => ({
      id: 1001 + i, floor: i + 1, content: '[b]' + long + '[/b]', userId: 12345678,
      time: '2026-11-01', isAnonymous: i === 1, isDeleted: i === 2,
    })) };
  };
  const id = await start();
  assert.equal(await start(), id);
  const base = 'archives/' + id;
  assert.equal((await request('jobs/' + job.id + '/resume', {})).status, 409);
  assert.equal((await until(id, 'completed')).posts, 101);
  const result = await (await request(base + '/export')).json();
  assert.equal(result.metadata.complete, true);
  assert.equal(result.topics[0].createdAt, '2026-11-01');
  const posts = result.topics[0].posts;
  assert.equal(posts.length, 101);
  assert.equal(posts[0].contentRaw, '[b]' + long + '[/b]');
  assert.equal(posts[0].contentText, long);
  assert.equal(posts[0].createdAt, '2026-11-01');
  assert.equal(posts[0].authorId, posts[3].authorId);
  assert.match(posts[0].authorId, /^[a-f0-9]{32}$/);
  assert.equal(posts[1].authorId, null);
  assert.equal(posts[2].contentRaw, '');
  const lines = (await (await request(base + '/export?format=jsonl')).text()).trim().split('\n');
  assert.equal(lines.length, 101);
  assert.equal(JSON.parse(lines[100]!).floor, 101);
  assert.equal(JSON.parse(lines[100]!).topicId, 1);
});

test('主题变化重读，重复帖子 ID 回滚整页且不会将缺失内容标成完成', async t => {
  const { forum, request, start, until } = await setup(t);
  const topic = forum.topics.get(1)!;
  topic.replyCount = 11;
  let reads = 0;
  forum.failure = r => {
    if (r.kind === 'topic' && ++reads === 2) {
      topic.replyCount = 12;
      forum.content.set('1:1', '主楼已更新');
    }
    if (r.kind === 'posts' && reads >= 3 && r.from === 10)
      return { status: 200, data: [11, 12].map(floor => ({ id: 1011, floor, content: '重复' })) };
  };
  const id = await start();
  assert.equal((await until(id, 'partial')).posts, 10);
  forum.failure = undefined;
  await request('archives/' + id + '/retry', {});
  assert.equal((await until(id, 'completed')).posts, 13);
  const result = await (await request('archives/' + id + '/export')).json();
  assert.equal(result.topics[0].posts[0].contentRaw, '主楼已更新');
  assert.equal(result.topics[0].posts.length, 13);
});

test('问答长帖中断后跨重启续采，校验原账号，保留一致快照', async t => {
  const { forum, request, start, until, restart } = await setup(t, true);
  forum.failure = r => r.kind === 'posts' && r.from === 10 ? { status: 401 } : undefined;
  const id = await start();
  const base = 'archives/' + id;
  assert.equal((await until(id, 'paused')).posts, 10);
  await restart();
  const snapshot = await (await request(base + '/export')).json();
  assert.equal(snapshot.metadata.complete, false);
  assert.equal(snapshot.topics[0].posts.length, 10);
  const original = forum.identity;
  forum.setSession(null);
  assert.equal((await request(base + '/resume', {})).status, 503);
  forum.setSession(original);
  forum.failure = undefined;
  await request(base + '/resume', {});
  assert.equal((await until(id, 'completed')).posts, 101);
  assert.equal(forum.calls.filter(r => r.kind === 'posts' && !r.from).length, 1);
});

test('手动暂停、取消后可恢复，分页缺失记录失败，重试仅补缺页', async t => {
  const { forum, request, start, until } = await setup(t);
  forum.delay = 50;
  const id = await start();
  const base = 'archives/' + id;
  assert.equal((await (await request(base + '/pause', {})).json()).status, 'paused');
  assert.equal((await (await request(base + '/cancel', {})).json()).status, 'cancelled');
  forum.delay = 1;
  forum.failure = r => r.kind === 'posts' && r.from === 10 ? { status: 200, data: [] } : undefined;
  await request(base + '/resume', {});
  assert.equal((await until(id, 'partial')).failed, 1);
  assert.equal((await (await request(base + '/export')).json()).failures[0].topicId, 1);
  forum.failure = undefined;
  await request(base + '/retry', {});
  assert.equal((await until(id, 'completed')).posts, 101);
  assert.equal(forum.calls.filter(r => r.kind === 'posts' && !r.from).length, 1);
});
