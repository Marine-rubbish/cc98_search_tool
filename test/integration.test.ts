import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.js';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { parseOptions, ScanError } from '../src/types.js';
import { Fixture } from './fixture.js';
import { wait } from '../src/pool.js';

const exec = promisify(execFile);
const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;

/* 为每个集成测试创建独立临时数据目录，避免 SQLite 和配对信息互相影响。 */
async function directory() {
  await mkdir('test-artifacts', { recursive: true });
  return mkdtemp(resolve('test-artifacts', 'run-'));
}

test('摘要回读命中楼层和跨页上下文，合并重复请求并校验来源', async () => {
  const dir = await directory();
  const fixture = new Fixture();
  fixture.content.set('1:89', 'needle 另一条独立的有效信息');
  fixture.content.set('1:99', '这个岗位需要现场工作');
  fixture.content.set('1:100', 'needle 正文提供了比保存片段更完整的内容');
  fixture.content.set('1:101', '补充一下，这是实习岗');
  const calls: { url: string; body: {
    model: string; max_tokens: number; thinking: { type: string }; messages: { content: string }[];
    response_format: { type: string }; tools: unknown[]; tool_choice: string;
  } }[] = [];
  let mode: 'ok' | 'fenced' | 'truncated' | 'bad-reference' | 'tool-call' | 'rate-limited' | 'balance' | 'timeout' = 'ok';
  await writeFile(resolve(dir, 'deepseek-key'), '\uFEFFfixture-llm-key\r\n');
  const previousKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  const app = await startServer({ port: 0, dataDir: dir, transport: fixture, summary: {
    timeoutMs: 150,
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ url: String(url), body });
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-llm-key');
      assert.deepEqual(body.thinking, { type: 'disabled' });
      assert.deepEqual(body.tools, []);
      assert.equal(body.tool_choice, 'none');
      assert.deepEqual(body.response_format, { type: 'json_object' });
      assert.match(body.messages[0].content, /JSON/);
      if (mode === 'rate-limited') return new Response(null, { status: 429 });
      if (mode === 'balance') return new Response(null, { status: 402 });
      if (mode === 'tool-call') return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{}] } }] });
      if (mode === 'timeout') {
        await wait(1000, init?.signal ?? undefined);
        throw new Error('模拟上游应先超时');
      }
      const evidence = JSON.parse(body.messages[1].content.split('\n\n')[0]).evidence;
      const id = mode === 'bad-reference' ? 999 : evidence.find((source: { floor: number }) => source.floor === 100).id;
      const detailed = body.messages[1].content.includes('"heading"');
      const content = JSON.stringify({
        items: [{ ...(detailed && { heading: '岗位信息' }), text: '岗位信息', sourceIds: [id] }], insufficientEvidence: false,
      });
      return Response.json({ usage: { prompt_cache_hit_tokens: 450, prompt_cache_miss_tokens: 90, completion_tokens: 25 }, choices: [{
        finish_reason: mode === 'truncated' ? 'length' : 'stop',
        message: { content: mode === 'fenced' ? `\`\`\`json\n${content}\n\`\`\`` : content },
      }] });
    },
  } }).finally(() => {
    if (previousKey !== undefined) process.env.DEEPSEEK_API_KEY = previousKey;
  });
  try {
    const options = parseOptions({ keyword: 'needle', boardIds: [235] });
    const job = app.store.create(options, fixture.identity!, [fixture.boardList[0]!]);
    const topic = fixture.topics.get(1)!;
    app.store.add(job, topic);
    app.store.finishTopic(job, topic, 'matched', { topicId: 1, boardId: 235, boardName: '求职广场',
      title: topic.title, kind: 'post', floor: 100, postId: 1100, snippet: '历史命中片段',
      url: 'https://www.cc98.org/topic/1/10#0' });
    job.status = 'finished_unverified';
    job.desiredRunning = false;
    app.store.save(job);
    const url = `${app.origin}/api/jobs/${job.id}/summarize`;
    const headers = { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' };
    const summarize = (run = job.run, mode?: string) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ run, mode }) });
    assert.equal((await fetch(url, { method: 'POST' })).status, 401);
    assert.equal((await summarize(2)).status, 409);
    const doctor = await (await fetch(app.origin + '/api/doctor', { headers })).json();
    assert.equal(doctor.summaryEnabled, true);
    assert.equal(JSON.stringify(doctor).includes('fixture-llm-key'), false);
    assert.equal((await fetch(app.origin + '/deepseek-key')).status, 404);

    const responses = await Promise.all([summarize(), summarize()]);
    const results = await Promise.all(responses.map(async response => {
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      return result;
    }));
    assert.deepEqual(results[0], results[1]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://api.deepseek.com/chat/completions');
    assert.equal(calls[0]!.body.model, 'deepseek-flash');
    assert.equal(calls[0]!.body.max_tokens, 1024);
    assert.equal(results[0].mode, 'short');
    const modelInput = calls[0]!.body.messages[1]!.content.split('\n\n')[0]!;
    const { evidence } = JSON.parse(modelInput);
    assert.deepEqual(results[0].usage, { cacheHit: 450, cacheMiss: 90, output: 25 });
    assert.equal(modelInput.includes('历史命中片段'), false);
    assert.equal(modelInput.includes('https://'), false);
    assert.ok(evidence.some((source: { text: string }) => source.text.includes('更完整的内容')));
    assert.ok(evidence.some((source: { floor: number }) => source.floor === 101));
    assert.ok(evidence.some((source: { floor: number }) => source.floor === 99));
    assert.equal(evidence.some((source: { floor: number }) => source.floor === 89), false);
    assert.deepEqual(fixture.calls, [0, 90, 100].map(from => ({ kind: 'posts', id: 1, from, size: 10 })));
    assert.deepEqual(results[0].sources.map((source: { url: string }) => source.url), ['https://www.cc98.org/topic/1/10#0']);
    assert.equal(results[0].coverage.usedTopics, 1);

    fixture.setSession({ ...job.session, accountId: 'other' });
    assert.equal((await summarize()).status, 409);
    assert.equal(calls.length, 1);
    fixture.setSession(job.session);
    assert.equal((await summarize(job.run, 'invalid')).status, 400);
    const detailed = await summarize(job.run, 'detailed');
    assert.equal(detailed.status, 200);
    const detailedResult = await detailed.json();
    assert.equal(detailedResult.mode, 'detailed');
    assert.equal(detailedResult.items[0].heading, '岗位信息');
    assert.equal(calls.at(-1)!.body.max_tokens, 4096);
    const detailedMessages = calls.at(-1)!.body.messages;
    assert.deepEqual(detailedMessages[0], calls[0]!.body.messages[0]);
    assert.equal(detailedMessages[1]!.content.split('\n\n')[0], modelInput);
    assert.notEqual(detailedMessages[1]!.content, calls[0]!.body.messages[1]!.content);
    mode = 'fenced';
    assert.equal((await summarize()).status, 200);
    mode = 'truncated';
    const truncated = await summarize();
    assert.equal(truncated.status, 502);
    assert.match((await truncated.json()).error, /输出长度上限/);
    mode = 'bad-reference';
    const badReference = await summarize();
    assert.equal(badReference.status, 502);
    assert.match((await badReference.json()).error, /本次材料之外/);
    mode = 'ok';
    for (const status of ['paused', 'cancelled'] as const) {
      job.status = status;
      app.store.save(job);
      const stopped = await summarize();
      assert.equal(stopped.status, 200);
      const { coverage } = await stopped.json();
      assert.equal(coverage.partial, true);
      assert.equal(coverage.scanStatus, status);
      assert.equal(coverage.usedTopics, 1);
    }
    job.status = 'running';
    app.store.save(job);
    assert.equal((await summarize()).status, 409);
    job.status = 'cancelled';
    app.store.save(job);
    mode = 'balance';
    assert.equal((await summarize()).status, 402);
    mode = 'tool-call';
    const toolCall = await summarize();
    assert.equal(toolCall.status, 502);
    assert.match((await toolCall.json()).error, /意外的工具调用/);
    mode = 'rate-limited';
    assert.equal((await summarize()).status, 429);
    mode = 'timeout';
    assert.equal((await summarize()).status, 504);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* 覆盖扩展桥、扫描器、HTTP、CLI 和本机访问限制组成的完整调用链。 */
test('模拟 Chrome 扩展 → WebSocket → 扫描 → HTTP/CLI 完整链路与访问限制', async () => {
  const dir = await directory();
  const app = await startServer({ port: 0, dataDir: dir });
  const fixture = new Fixture();
  const ws = new WebSocket(app.origin.replace('http:', 'ws:') + '/bridge', { origin: extensionOrigin });
  try {
    await once(ws, 'open');
    const ready = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'hello', token: app.token, session: fixture.session(), extensionVersion: '0.2.3' }));
    assert.equal(JSON.parse(String((await ready)[0])).type, 'ready');
    /* 模拟扩展处理心跳和只读资源请求，并把 Fixture 响应传回桥。 */
    ws.on('message', async raw => {
      const m = JSON.parse(String(raw));
      if (m.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      if (m.type === 'read') ws.send(JSON.stringify({ type: 'reply', id: m.id, ...await fixture.read(m.resource) }));
    });
    const headers = { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' };
    assert.equal((await fetch(app.origin + '/api/doctor')).status, 401);
    assert.equal((await fetch(app.origin + '/api/doctor', { headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
    const wrongHostStatus = await new Promise<number | undefined>((done, reject) => {
      get(app.origin + '/api/doctor', { headers: { ...headers, Host: 'evil.example' } }, response => {
        response.resume(); done(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(wrongHostStatus, 403);
    assert.equal((await fetch(app.origin + '/api/bootstrap', { headers: { 'X-CC98-UI': '1' } })).status, 403);
    const bootstrap = await fetch(app.origin + '/api/bootstrap', { headers: { 'X-CC98-UI': '1', 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(bootstrap.status, 200);
    assert.equal((await bootstrap.json()).token, app.token);
    const home = await fetch(app.origin);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.match(await home.text(), /每一层回复/);
    const appScript = await fetch(app.origin + '/app.js');
    assert.equal(appScript.status, 200);
    const appSource = await appScript.text();
    assert.match(appSource, /waiting_connection:\s*'等待扩展'/);
    assert.match(appSource, /waiting_login:\s*'等待登录'/);
    assert.match(appSource, /activeStatuses/);
    const created = await fetch(app.origin + '/api/jobs', {
      method: 'POST', headers, body: JSON.stringify({ keyword: 'needle', boardIds: [235, 459], requestsPerSecond: 50 }),
    });
    assert.equal(created.status, 201);
    const job = await created.json();
    await app.scanner.settled();
    const exported = await (await fetch(`${app.origin}/api/jobs/${job.id}/export`, { headers })).json();
    assert.deepEqual(exported.results.map((r: { topicId: number }) => r.topicId), [1, 2, 3, 27]);
    assert.equal(exported.total, 4);
    const { stdout } = await exec(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'results', job.id, '--data-dir', dir, '--limit', '2']);
    const cli = JSON.parse(stdout);
    assert.equal(cli.total, 4);
    assert.equal(cli.results.length, 2);
    const doctor = JSON.parse((await exec(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'doctor', '--data-dir', dir])).stdout);
    assert.equal(doctor.connected, true);
    assert.equal(doctor.defaultConcurrency, 20);
    assert.equal('session' in doctor, false);
    assert.equal(doctor.connection.connected, true);
    assert.equal(doctor.connection.extensionVersion, '0.2.3');
    assert.match(doctor.connection.connectedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(doctor.connection.lastMessageAt, /^\d{4}-\d{2}-\d{2}T/);
    const beforeResume = fixture.calls.length;
    const resumed = JSON.parse((await exec(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'resume', job.id,
      '--data-dir', dir, '--topics', '4'])).stdout);
    assert.equal(resumed.run, 2);
    await app.scanner.settled();
    const resumeCalls = fixture.calls.slice(beforeResume);
    assert.ok(resumeCalls.some(r => r.kind === 'posts' && r.id === 4));
    assert.equal(resumeCalls.some(r => r.kind === 'posts' && r.id !== 4), false);
    assert.equal(resumeCalls.some(r => r.kind === 'board' || r.kind === 'topics' || r.kind === 'pinned'), false);
    const bad = new WebSocket(app.origin.replace('http:', 'ws:') + '/bridge', { origin: extensionOrigin });
    await once(bad, 'open');
    bad.send(JSON.stringify({ type: 'hello', token: 'wrong', session: fixture.session() }));
    assert.equal((await once(bad, 'close'))[0], 1008);
    assert.ok(app.bridge.session());
    const pending = app.bridge.read({ kind: 'boards' });
    await pending;
    ws.close();
    await once(ws, 'close');
    await wait(10);
    assert.equal(app.bridge.session(), null);
    const closed = app.bridge.diagnostics();
    assert.equal(closed.connected, false);
    assert.equal(typeof closed.lastClose?.code, 'number');
    assert.equal(closed.lastClose?.reason, 'socket_closed');
  } finally { ws.terminate(); await app.close(); await rm(dir, { recursive: true, force: true }); }
});

/* 验证桥的超时与断开都会拒绝 Promise，不留下永久挂起的扫描请求。 */
test('扩展超时和断开都拒绝挂起请求', async () => {
  const server = createServer();
  const bridge = new Bridge(server, 'test-key', 60);
  const sessions: Array<ReturnType<Bridge['session']>> = [];
  const unsubscribe = bridge.onSession(session => sessions.push(session));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/bridge`;

  /* 建立一个已完成 hello 握手的模拟扩展连接。 */
  async function connect() {
    const ws = new WebSocket(url, { origin: extensionOrigin });
    await once(ws, 'open');
    const ready = once(ws, 'message');
    ws.send(JSON.stringify({
      type: 'hello',
      token: 'test-key',
      session: new Fixture().session(),
      extensionVersion: '0.2.3',
    }));
    await ready;
    return ws;
  }
  try {
    const timeout = await connect();
    await assert.rejects(bridge.read({ kind: 'boards' }), /超时/);
    timeout.terminate();
    const disconnected = await connect();
    const request = bridge.read({ kind: 'boards' });
    disconnected.terminate();
    await assert.rejects(request, /断开/);
    const authentication = await connect();
    const read = once(authentication, 'message');
    const authRequest = bridge.read({ kind: 'boards' });
    const message = JSON.parse(String((await read)[0]));
    authentication.send(JSON.stringify({ type: 'reply', id: message.id, status: 0, errorCode: 'AUTH_REQUIRED' }));
    await assert.rejects(authRequest, (error: ScanError) => error.code === 'AUTH_REQUIRED');
    assert.equal(bridge.session(), null);
    assert.equal(bridge.diagnostics().lastClose?.reason, 'auth_required');
    assert.ok(sessions.some(session => session !== null));
    assert.equal(sessions.at(-1), null);
  } finally {
    unsubscribe();
    await bridge.close();
    await new Promise<void>(r => server.close(() => r()));
  }
});

/* 验证进程重启会把 running 改为 paused，同时保留已写入的命中结果。 */
test('服务重启后任务暂停，数据库仍保留结果', async () => {
  const dir = await directory();
  const path = resolve(dir, 'test.sqlite');
  let store = new Store(path);
  try {
    const job = store.create(parseOptions({ keyword: 'needle', boardIds: [235] }), new Fixture().session()!, []);
    store.add(job, { id: 1, boardId: 235, title: 'needle', replyCount: 0 });
    store.finishTopic(job, { id: 1, boardId: 235, title: 'needle', replyCount: 0 }, 'matched', {
      topicId: 1, boardId: 235, boardName: '求职广场', title: 'needle', kind: 'title', snippet: 'needle', url: 'https://www.cc98.org/topic/1/1',
    });
    job.directoryCursor = { pass: 0, boardIndex: 0, from: 18 };
    store.save(job);
    store.close();
    store = new Store(path);
    assert.equal(store.get(job.id).status, 'paused');
    assert.equal(store.results(job).length, 1);
    assert.deepEqual(store.get(job.id).directoryCursor, { pass: 0, boardIndex: 0, from: 18 });
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
