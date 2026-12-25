import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SharedForum } from '../src/shared-forum.js';
import { ModelSlots } from '../src/summarizer.js';
import { RequestPool, wait } from '../src/pool.js';
import { Scanner } from '../src/scanner.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';
import { parseOptions, type Resource } from '../src/types.js';
import { Fixture } from './fixture.js';

const post = (id: number): Resource => ({ kind: 'posts', id, from: 0, size: 10 });
const options = (keyword: string) => parseOptions({ keyword, boardIds: [235], concurrency: 4, requestsPerSecond: 50 });
async function until(check: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail('等待调度超时');
}

test('合并同页读取，取消首位订阅者不影响其余任务，响应和后续读取彼此独立', async () => {
  const f = new Fixture(), shared = new SharedForum(f, 2, 50);
  f.delay = 65;
  const a = new AbortController();
  const first = shared.read(post(1), a.signal);
  const second = shared.read(post(1));
  const third = shared.read(post(1));
  a.abort();
  await assert.rejects(first);
  const [x, y] = await Promise.all([second, third]);
  assert.notEqual(x.data, y.data);
  assert.equal(f.calls.length, 1);
  assert.equal(shared.stats().joined, 2);
  await shared.read(post(1));
  assert.equal(f.calls.length, 2);
  await Promise.all([shared.read(post(2)), shared.read(post(2), undefined, true)]);
  assert.equal(f.calls.length, 4);
  shared.close();
});

test('排队请求转交剩余订阅者，全部取消后不发送，核对请求不合并', async () => {
  const f = new Fixture(), shared = new SharedForum(f, 1, 50);
  f.delay = 60;
  const a = new AbortController(), b = new AbortController();
  const first = shared.read(post(1));
  const gone = shared.read(post(2), a.signal);
  const keep = shared.read(post(2), b.signal);
  const skipped = shared.read(post(3), a.signal);
  a.abort();
  await Promise.all([assert.rejects(gone), assert.rejects(skipped), first, keep]);
  assert.deepEqual(f.calls, [post(1), post(2)]);
  const last = shared.read(post(4), b.signal);
  b.abort();
  await assert.rejects(last);
  await until(() => !f.active);
  assert.equal(shared.stats().active, 0);
  shared.close();
});

test('共享调度器按任务轮转，遵守跨池并发与请求间隔', async () => {
  const f = new Fixture(), shared = new SharedForum(f, 2, 50);
  f.delay = 80;
  const times: number[] = [], read = f.read.bind(f);
  f.read = (r, signal) => { times.push(Date.now()); return read(r, signal); };
  const a = new AbortController(), b = new AbortController();
  await Promise.all([1, 2, 3, 4, 5, 6].map(i => shared.read(post(i), i <= 4 ? a.signal : b.signal)));
  assert.equal(f.peak, 2);
  assert.deepEqual(f.calls.slice(0, 3), [post(1), post(2), post(5)]);
  assert.ok(times[5]! - times[0]! >= 100);
  shared.close();
});

test('一个任务收到 429 时，另一请求池也要等待冷却', async () => {
  const f = new Fixture(), shared = new SharedForum(f, 2, 50);
  f.failure = () => f.calls.length === 1 ? { status: 429, retryAfterMs: 1 } : undefined;
  const a = new RequestPool(shared, 1, 50, new AbortController().signal);
  const b = new RequestPool(shared, 1, 50, new AbortController().signal);
  const start = Date.now();
  const pending = a.read(post(1));
  await until(() => shared.stats().cooldownMs > 0);
  await b.read(post(2));
  assert.ok(Date.now() - start >= 1000);
  await pending;
  assert.equal(f.calls.length, 3);
  shared.close();
});

test('会话代次变化丢弃在途和等待中的旧读取', async () => {
  const f = new Fixture(), shared = new SharedForum(f, 1, 50);
  f.delay = 50;
  const stale = [shared.read(post(1)), shared.read(post(2))];
  f.setSession({ ...f.identity!, accountId: '99' });
  const fresh = shared.read(post(1));
  await Promise.all(stale.map(p => assert.rejects(p, { code: 'DISCONNECTED' })));
  assert.equal((await fresh).status, 200);
  assert.deepEqual(f.calls, [post(1), post(1)]);
  shared.close();
});

function smallForum() {
  const f = new Fixture();
  f.pinned = [];
  f.delay = 40;
  f.topics.get(1)!.replyCount = 0;
  f.content.set('1:1', 'needle');
  f.failure = r => {
    if (r.kind === 'board') return { status: 200, data: { id: 235, name: '求职', topicCount: 1 } };
    if (r.kind === 'topics') return { status: 200, data: [f.topics.get(1)] };
  };
  return f;
}

test('同版两任务复用正文但独立匹配和核对，重复恢复被拒绝', async () => {
  const f = smallForum(), store = new Store(), scanner = new Scanner(store, f);
  try {
    const [a,b] = await Promise.all([scanner.start(options('needle')), scanner.start(options('missing'))]);
    assert.equal(scanner.schedule().running, 2);
    assert.throws(() => scanner.resume(a.id), { code: 'BUSY' });
    await scanner.settled();
    assert.equal(store.results(store.get(a.id)).length, 1);
    assert.equal(store.results(store.get(b.id)).length, 0);
    assert.equal(f.calls.filter(r => r.kind === 'posts').length, 1);
    assert.equal(f.calls.filter(r => r.kind === 'topic').length, 2);
  } finally { await scanner.shutdown(); store.close(); }
});

test('五个搜索并行，暂停、取消和重启按原轮次恢复并保留排队顺序', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc98-bplus-'));
  const f = smallForum();
  const open = () => startServer({ port: 0, dataDir: dir, transport: f, globalRate: 50 });
  let app = await open();
  try {
    const jobs = await Promise.all(Array.from({ length: 10 }, (_, i) => app.scanner.start(options('k'+i))));
    const ids = jobs.map(j => j.id);
    assert.equal(app.scanner.schedule().running, 5);
    assert.deepEqual(app.scanner.schedule().queue, ids.slice(5));
    assert.equal(jobs[5]!.status, 'queued');
    await app.scanner.cancel(ids[6]!);
    await app.scanner.cancel(ids[0]!, true);
    assert.equal(app.store.get(ids[5]!).status, 'running');
    assert.deepEqual(app.scanner.schedule().queue, ids.slice(7));
    await app.close();
    app = await open();
    await until(() => app.scanner.schedule().running === 5);
    assert.deepEqual(app.scanner.schedule().queue, ids.slice(7));
    await app.scanner.settled();
    for (const [i,id] of ids.entries()) {
      const j = app.store.get(id);
      assert.equal(j.run, 1);
      assert.equal(j.status, i === 0 ? 'paused' : i === 6 ? 'cancelled' : 'finished_unverified');
    }
  } finally { await app.close(); await rm(dir, {recursive:true,force:true,maxRetries:3}); }
});

test('两项搜索同时断线，手动暂停其中一项后只恢复另一项', async () => {
  const f = smallForum(), store = new Store(), scanner = new Scanner(store, f);
  try {
    const [a, b] = await Promise.all([scanner.start(options('needle')), scanner.start(options('missing'))]);
    const session = f.session();
    f.setSession(null);
    await until(() => [a, b].every(j => store.get(j.id).status === 'waiting_connection'));
    await scanner.cancel(a.id, true);
    f.setSession(session);
    await scanner.settled();
    assert.equal(store.get(a.id).status, 'paused');
    assert.equal(store.get(b.id).status, 'finished_unverified');
    assert.equal(store.get(b.id).run, 1);
  } finally { await scanner.shutdown(); store.close(); }
});

test('排队中切换账号时，原账号任务保持暂停且不在新会话下读取', async () => {
  const f = smallForum(), store = new Store();
  const scanner = new Scanner(store, f, undefined, undefined, undefined, 1);
  try {
    const [a, b] = await Promise.all([scanner.start(options('a')), scanner.start(options('b'))]);
    assert.deepEqual(scanner.schedule().queue, [b.id]);
    const count = f.calls.length;
    f.setSession({ ...f.identity!, accountId: 'another' });
    await scanner.settled();
    assert.deepEqual(scanner.schedule().queue, []);
    for (const job of [a, b]) {
      assert.equal(store.get(job.id).status, 'paused');
      assert.equal(store.get(job.id).desiredRunning, false);
    }
    assert.equal(f.calls.length, count);
  } finally { await scanner.shutdown(); store.close(); }
});

test('模型槽位独立于论坛预算，取消排队请求及时释放', async () => {
  const slots = new ModelSlots(1), signal = new AbortController().signal;
  const release = await slots.acquire(signal);
  const a = new AbortController(), pending = slots.acquire(a.signal);
  const next = slots.acquire(signal);
  a.abort();
  await assert.rejects(pending);
  assert.equal(slots.stats().queued, 1);
  release();
  (await next)();
  assert.equal(slots.stats().active, 0);
});
