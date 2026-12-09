import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createPublicAliasSearch } from '../src/community-aliases.js';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { Fixture } from './fixture.js';
import type { Job, Match } from '../src/types.js';

test('普通搜索与社区候选独立，自动学习的别称在新任务生效', async t => {
  await mkdir('test-artifacts', { recursive: true });
  const dir = await mkdtemp(resolve('test-artifacts', 'aliases-'));
  const fixture = new Fixture();
  fixture.topics.clear();
  fixture.pinned = [];
  fixture.content.clear();
  for (const [id, main, reply] of [
    [1, '华子二面', '杭州'],
    [2, '生日快乐🌹', '杭州'],
    [3, '菊花校招', 'Huawei 的岗位在杭州'],
    [4, '这里说的红瓣就是华为。', '杭州'],
    [5, '红瓣三面体验', '杭州'],
    [6, '[quote]这里说的烟花就是华为。[/quote]', '杭州'],
    [7, '🌹 二面', '深圳'],
    [8, '字节跳动招聘', '杭州'],
  ] as const) {
    fixture.topics.set(id, { id, boardId: 235, title: '帖子 ' + id, replyCount: 1, lastPostTime: '2026-12-01' });
    fixture.content.set(id + ':1', main);
    fixture.content.set(id + ':2', reply);
  }
  fixture.failure = r => r.kind === 'board'
    ? { status: 200, data: { id: r.id, name: '测试版面', topicCount: fixture.topics.size } } : undefined;
  const app = await startServer({ dataDir: dir, port: 0, transport: fixture, publicAliasSearch: async () => [] });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const headers = { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' };
  async function load(id: string, action: string) {
    const response = await fetch(app.origin + '/api/jobs/' + id + '/' + action, { headers });
    assert.equal(response.status, 200);
    return await response.json() as { job: Job; results: Match[]; candidates: Match[]; total: number; candidateTotal: number };
  }
  async function search(condition: object) {
    const response = await fetch(app.origin + '/api/jobs', { headers, method: 'POST',
      body: JSON.stringify({ boardIds: [235], requestsPerSecond: 50, ...condition }) });
    assert.equal(response.status, 201);
    const job = await response.json() as Job;
    await app.scanner.settled();
    return load(job.id, 'export');
  }
  const ordinary = await search({ keyword: '华为' });
  assert.equal(ordinary.candidateTotal, 0);
  assert.ok(!ordinary.results.some(hit => hit.topicId === 3));

  const query = { operator: 'and', groups: [
    { facet: 'company', operator: 'or', terms: [{ keyword: '华为', aliases: ['Huawei'] }] },
    { facet: 'location', operator: 'or', terms: [{ keyword: '杭州' }] },
  ] };
  const first = await search({ query, includeCommunityAliases: true });
  assert.deepEqual(first.results.map(hit => hit.topicId), [3, 4, 6]);
  assert.deepEqual(first.candidates.map(hit => hit.topicId), [1, 2]);
  assert.equal(first.candidates[0]!.evidence!.find(hit => hit.communityAlias)?.context, '二面');
  assert.equal(first.candidates[1]!.evidence!.find(hit => hit.communityAlias)?.context, undefined);
  assert.ok(!first.job.options.communityAliases?.some(alias => alias.alias === '红瓣'));
  assert.equal((await load(first.job.id, 'results?limit=1&candidateFrom=1')).candidates[0]!.topicId, 2);

  const second = await search({ query, includeCommunityAliases: true });
  assert.deepEqual(second.candidates.map(hit => hit.topicId), [1, 5, 2]);
  assert.equal(second.job.options.communityAliases?.find(alias => alias.alias === '红瓣')?.url, 'https://www.cc98.org/topic/4/1#1');
  assert.ok(!second.job.options.communityAliases?.some(alias => alias.alias === '烟花'));
  const store = new Store(resolve(dir, 'tasks.sqlite'));
  try {
    assert.equal(store.communityAliases(fixture.session()!, [235], ['华为']).filter(alias => alias.alias === '红瓣').length, 1);
    assert.deepEqual(store.communityAliases({ ...fixture.session()!, accountId: '43' }, [235], ['华为']), []);
    assert.deepEqual(store.communityAliases(fixture.session()!, [459], ['华为']), []);
  } finally { store.close(); }

  const resumed = await fetch(app.origin + '/api/jobs/' + first.job.id + '/resume', { method: 'POST', headers,
    body: JSON.stringify({ topicIds: [5] }) });
  assert.equal(resumed.status, 200);
  await app.scanner.settled();
  const replay = await load(first.job.id, 'export');
  assert.deepEqual(replay.job.options.communityAliases, first.job.options.communityAliases);
  assert.deepEqual(replay.candidates.map(hit => hit.topicId), [1, 2]);

  const byteDance = await search({ keyword: 'bytedance', includeCommunityAliases: true });
  assert.deepEqual(byteDance.results.map(hit => hit.topicId), [8]);
  assert.equal(byteDance.candidateTotal, 0);
});

test('公开搜索提取明确指代，忽略共现，并在失败时退回本地', async () => {
  let count = 0;
  const search = createPublicAliasSearch('fixture-key', async (input, init) => {
    count++;
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.search.brave.com');
    assert.equal(url.searchParams.get('q'), '"华为" 校招 别称 黑话');
    assert.equal(new Headers(init?.headers).get('X-Subscription-Token'), 'fixture-key');
    return Response.json({ web: { results: [
      { description: '蓝瓣就是华为。', url: 'https://example.com/alias' },
      { description: '华为 offer 和黄瓣 offer 选哪个', url: 'https://example.com/compare' },
      { description: '紫瓣就是华为。', url: 'http://example.com/alias' },
    ] } });
  });
  const aliases = await search(['华为']);
  assert.deepEqual(aliases.map(alias => alias.alias), ['蓝瓣']);
  assert.deepEqual(await search(['华为']), aliases);
  assert.equal(count, 1);
  const offline = createPublicAliasSearch('fixture-key', async () => { throw new Error('offline'); });
  assert.deepEqual(await offline(['华为']), []);
});
