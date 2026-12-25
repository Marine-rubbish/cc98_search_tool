import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, mkdir, writeFile, chmod } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Bridge, sameSecret } from './bridge.js';
import { Store } from './store.js';
import { Scanner } from './scanner.js';
import { SharedForum } from './shared-forum.js';
import { defaultModels, parseOptions, errorInfo, ScanError } from './types.js';
import { suggestQuery } from './dictionary.js';
import { createEmploymentPlanner, createSummarizer, ModelSlots, summaryBatchSize, type SummaryOptions } from './summarizer.js';
import { SummaryRunner } from './summary-runner.js';
import { EmploymentAnswers } from './employment-answers.js';
import { ArchiveRunner } from './archive-runner.js';
import { exportArchive } from './archive-export.js';
import type { CommunityAlias, Transport } from './types.js';
import { currentTopicUrl } from './site.js';

const root = fileURLToPath(new URL('../', import.meta.url));

/* 读取最多 16 KiB 的 JSON 请求体；空请求按空对象处理。 */
async function body(req: IncomingMessage): Promise<unknown> {
  let content = '';
  for await (const chunk of req) {
    content += chunk;
    if (content.length > 16384) throw new ScanError('INPUT', '请求内容过长');
  }
  try { return JSON.parse(content || '{}'); }
  catch { throw new ScanError('INPUT', '请求内容不是有效 JSON'); }
}

/* 解析非负整数分页参数，并限制最大值，缺失时使用默认值。 */
function numberParam(value: string | null, fallback: number, max: number) {
  const n = value === null ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > max) throw new ScanError('INPUT', '无效分页参数');
  return n;
}

/* 恢复请求可选指定主题列表；不指定时恢复所有未完成项。 */
function resumeTopicIds(input: unknown): number[] | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ScanError('INPUT', '恢复参数无效');
  const value = (input as Record<string, unknown>).topicIds;
  if (value === undefined) return;
  if (!Array.isArray(value) || !value.length || value.length > 100 ||
      value.some(id => !Number.isSafeInteger(id) || Number(id) <= 0))
    throw new ScanError('INPUT', 'topicIds 应为 1–100 个有效主题 ID');
  return [...new Set(value as number[])];
}

async function readDeepSeekKey(dataDir: string): Promise<string | undefined> {
  try {
    return (await readFile(resolve(dataDir, 'deepseek-key'), 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn('无法读取数据目录中的 deepseek-key，AI 总结未启用');
    return undefined;
  }
}

/*
 * 启动仅监听 127.0.0.1 的本地服务，组合 HTTP API、静态页面、扫描器和扩展桥。
 * 测试可注入 Transport 和配对码；实际运行使用 Bridge 与持久化数据目录。
 */
export async function startServer(options: {
  port?: number; dataDir?: string; transport?: Transport; token?: string; summary?: SummaryOptions;
  globalRate?: number;
  publicAliasSearch?: (companies: string[]) => Promise<CommunityAlias[]>;
} = {}) {
  const dataDir = resolve(options.dataDir ?? resolve(root, '.cc98'));
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  let token = options.token;
  if (!token) {
    /* 首次运行没有配对码文件，后续逻辑会生成新值。 */
    try { token = (await readFile(resolve(dataDir, 'pairing-key'), 'utf8')).trim(); } catch { /* 首次运行。 */ }
    if (!token || !/^[a-f0-9]{64}$/.test(token)) {
      /* 配对码只写入用户可读文件，避免其他本机账号直接调用接口。 */
      token = randomBytes(32).toString('hex');
      await writeFile(resolve(dataDir, 'pairing-key'), token, { mode: 0o600 });
    }
  }
  const secret = token;
  let store: Store;
  let origin = '';
  let scanner: Scanner;
  let archives: ArchiveRunner;
  let reports: SummaryRunner;
  let answers: EmploymentAnswers;
  const server = createServer((req, res) => { void handle(req, res); });
  const bridge = new Bridge(server, secret);
  const transport = new SharedForum(options.transport ?? bridge, 20, options.globalRate ?? Number(process.env.CC98_GLOBAL_RATE || 10));
  const apiKey = options.summary?.apiKey ?? (process.env.DEEPSEEK_API_KEY?.trim() || await readDeepSeekKey(dataDir));
  const modelOptions = { ...options.summary, apiKey, slots: new ModelSlots() };
  const summarizer = createSummarizer(transport, modelOptions);

  /* 为任务详情补充当前轮次计数和主题级失败项。 */
  const summary = (id: string) => {
    const job = store.get(id);
    return { ...job, counts: store.counts(job), failures: store.failures(job) };
  };

  /* 以 UTF-8 JSON 写回响应，并统一序列化接口结果。 */
  function json(res: ServerResponse, value: unknown, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    const base = transport.session()?.forumBase;
    res.end(JSON.stringify(value, (key, item) =>
      base && key === 'url' && typeof item === 'string' ? currentTopicUrl(item, base) : item));
  }

  /* 处理本地页面、鉴权后的 API 和有限的静态文件；所有错误统一转为 JSON。 */
  async function handle(req: IncomingMessage, res: ServerResponse) {
    /* 本地页面也禁用缓存、嗅探、外部资源和被嵌入，缩小配对码泄露面。 */
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      /* Host、Origin 和 Fetch Metadata 必须指向当前本地服务，拒绝外站借浏览器发请求。 */
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin) ||
          (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']))))
        return json(res, { error: '拒绝非本机页面请求' }, 403);
      const url = new URL(req.url ?? '/', origin);
      const path = url.pathname;
      if (req.method === 'GET' && path === '/api/bootstrap') {
        /* 页面及扩展的隔离世界通过同源请求自动绑定；其他 API 仍需 Bearer 鉴权。 */
        if (req.headers['x-cc98-ui'] !== '1' || req.headers['sec-fetch-site'] !== 'same-origin')
          return json(res, { error: '请打开本地搜索页面' }, 403);
        return json(res, { product: 'cc98-local-search', token: secret });
      }
      if (path.startsWith('/api/')) {
        if (!sameSecret(req.headers.authorization, `Bearer ${secret}`)) return json(res, { error: '本地连接凭据无效，请刷新搜索页' }, 401);
        if (req.method === 'GET' && path === '/api/doctor') {
          const connected = !!transport.session();
          return json(res, {
            connected,
            connection: options.transport ? { connected } : bridge.diagnostics(),
            schedule: { ...scanner.schedule(), models: modelOptions.slots.stats() },
            busy: scanner.busy(),
            collecting: archives.busy(),
            defaultConcurrency: 20,
            defaultModels,
            summaryEnabled: summarizer.enabled,
            summaryBatchSize,
          });
        }
        if (req.method === 'GET' && path === '/api/boards') return json(res, await scanner.boards(url.searchParams.get('cached') === '1'));
        /* 分组建议只查本地词典，不要求扩展连接，也不读取论坛。 */
        if (req.method === 'POST' && path === '/api/query/suggest') return json(res, suggestQuery(await body(req)));
        if (req.method === 'GET' && path === '/api/jobs') return json(res, store.list().map(job => summary(job.id)));
        if (req.method === 'POST' && path === '/api/jobs') return json(res, await scanner.start(parseOptions(await body(req))), 201);

        const archive = path.match(/^\/api\/archives\/([a-zA-Z0-9-]+)(?:\/(pause|resume|retry|cancel|export))?$/);
        if (archive) {
          const id = archive[1]!, action = archive[2];
          if (req.method === 'GET' && !action) return json(res, store.archives.status(id));
          if (req.method === 'GET' && action === 'export')
            return await exportArchive(resolve(dataDir, 'tasks.sqlite'), id, url.searchParams.get('format') ?? 'json', res);
          if (req.method === 'POST' && (action === 'pause' || action === 'cancel'))
            return json(res, await archives.stop(id, action === 'cancel'));
          if (req.method === 'POST' && (action === 'resume' || action === 'retry'))
            return json(res, archives.resume(id, action === 'retry'), 202);
        }
        const collect = path.match(/^\/api\/jobs\/([a-zA-Z0-9-]+)\/archive$/);
        if (collect && req.method === 'POST') {
          const input = await body(req) as { run?: unknown } | null;
          return json(res, archives.start(store.get(collect[1]!), input?.run), 202);
        }
        /* 单个任务的详情、结果、导出、控制和历史共用一条受限路由。 */
        const match = path.match(/^\/api\/jobs\/([a-zA-Z0-9-]+)(?:\/(results|export|cancel|resume|history|pause|summarize|answer))?$/);
        if (match) {
          const id = match[1]!, action = match[2];
          const job = store.get(id);
          if (req.method === 'GET' && !action) return json(res, summary(id));
          if (req.method === 'GET' && action === 'history') return json(res, store.history(job));
          if (action === 'answer' && req.method === 'GET') return json(res, store.employmentAnswers(id));
          if (action === 'answer' && req.method === 'POST') {
            const input = await body(req) as { run?: unknown; action?: unknown } | null;
            if (typeof input?.run !== 'number' || !Number.isSafeInteger(input.run) || input.run < 1)
              throw new ScanError('INPUT', '请提供当前问答任务轮次');
            const answer = await answers.control(store.get(id), input.run, input.action);
            return json(res, answer, answer.status === 'generating' ? 202 : 200);
          }
          if (req.method === 'GET' && action === 'summarize') {
            const run = numberParam(url.searchParams.get('run'), job.run, Number.MAX_SAFE_INTEGER);
            return json(res, url.searchParams.get('result') === '1' ? reports.result(id, run) : reports.status(id, run));
          }
          if (req.method === 'POST' && action === 'summarize') {
            if (job.research) throw new ScanError('INPUT', '请在问答任务中使用「基于已有结果回答」');
            const input = await body(req) as { run?: unknown; action?: unknown; mode?: unknown } | null;
            const run = input?.run;
            if (typeof run !== 'number' || !Number.isSafeInteger(run) || run < 1)
              throw new ScanError('INPUT', '请提供要总结的任务轮次');
            if (input?.mode !== undefined) throw new ScanError('INPUT', '请刷新搜索页后使用全量摘要');
            if (input?.action === 'pause') return json(res, await reports.pause(id, run));
            if (input?.action !== undefined && input.action !== 'start' && input.action !== 'retry')
              throw new ScanError('INPUT', '无效的摘要操作');
            const status = reports.start(store.get(id), run, input?.action === 'retry');
            return json(res, status, status?.status === 'completed' ? 200 : 202);
          }
          if (req.method === 'GET' && (action === 'results' || action === 'export')) {
            const from = numberParam(url.searchParams.get('from'), 0, Number.MAX_SAFE_INTEGER);
            /* SQLite 的 LIMIT -1 表示不限制条数，用于完整导出当前轮次。 */
            const limit = action === 'export' ? -1 : numberParam(url.searchParams.get('limit'), 100, 1000);
            if (action === 'export') res.setHeader('Content-Disposition', `attachment; filename="cc98-${id}.json"`);
            const offset = action === 'export' ? 0 : from;
            const candidateFrom = action === 'export' ? 0 : numberParam(url.searchParams.get('candidateFrom'), from, Number.MAX_SAFE_INTEGER);
            const state = summary(id);
            return json(res, { job: state, results: store.results(job, offset, limit),
              ...(action === 'results' && { archives: store.archives.list(id) }),
              ...(job.research && { answers: store.employmentAnswers(id) }),
              total: job.research ? store.employmentMatchCount(job) : state.counts.matched, from: offset,
              candidates: store.candidates(job, candidateFrom, limit), candidateTotal: state.counts.candidate, candidateFrom });
          }
          if (req.method === 'POST' && (action === 'cancel' || action === 'pause')) return json(res, await scanner.cancel(id, action === 'pause'));
          if (req.method === 'POST' && action === 'resume')
            return json(res, scanner.resume(id, resumeTopicIds(await body(req))));
        }
        return json(res, { error: '接口不存在' }, 404);
      }

      /* 静态文件使用固定白名单，不接受用户输入拼接文件路径。 */
      const files: Record<string, [string, string]> = {
        '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
        '/query-editor.js': ['query-editor.js', 'text/javascript'],
        '/employment.js': ['employment.js', 'text/javascript'],
        '/archive.js': ['archive.js', 'text/javascript'],
      };
      const file = files[path];
      if (req.method !== 'GET' || !file) return json(res, { error: '页面不存在' }, 404);
      const data = await readFile(resolve(root, 'web', file[0]));
      res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8` });
      res.end(data);
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const info = errorInfo(error);
      /* 可预期的输入、资源和忙碌错误映射到明确状态，其余错误返回服务不可用。 */
      const status = { NOT_FOUND: 404, INPUT: 400, BUSY: 409, SUMMARY_SESSION: 409, SUMMARY_NO_EVIDENCE: 422,
        SUMMARY_RATE_LIMIT: 429, SUMMARY_BALANCE: 402, SUMMARY_TIMEOUT: 504, SUMMARY_READ_TIMEOUT: 504,
        SUMMARY_OUTPUT: 502, SUMMARY_UPSTREAM: 502 };
      json(res, { error: info.message, code: info.code }, status[info.code as keyof typeof status] ?? 503);
    }
  }

  /* 先完成端口监听，再根据实际端口生成 origin；port=0 供测试随机分配。 */
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 9876, '127.0.0.1', () => { server.off('error', reject); done(); });
  }).catch(async error => { await bridge.close(); throw error; });
  const port = (server.address() as { port: number }).port;
  origin = `http://127.0.0.1:${port}`;

  /* 监听成功后再打开数据库；失败时关闭已创建的桥和 HTTP 服务。 */
  try { store = new Store(resolve(dataDir, 'tasks.sqlite')); }
  catch (error) {
    await bridge.close();
    server.close();
    throw error;
  }
  answers = new EmploymentAnswers(store, summarizer);
  archives = new ArchiveRunner(store, transport, secret, () => scanner.busy());
  scanner = new Scanner(store, transport, options.publicAliasSearch, {
    enabled: summarizer.enabled, plan: createEmploymentPlanner(modelOptions), answer: job => answers.start(job, job.run),
  }, () => archives.busy());
  reports = new SummaryRunner(store, summarizer);
  for (const job of store.list()) {
    if (job.research && ['finished_unverified', 'partial'].includes(job.status) &&
        !store.employmentAnswers(job.id).some(answer => answer.run === job.run)) answers.start(job, job.run);
  }
  /* CLI 通过该文件发现服务地址并携带同一配对码调用 API。 */
  await writeFile(resolve(dataDir, 'server.json'), JSON.stringify({ origin, token: secret, pid: process.pid }), { mode: 0o600 });
  return {
    origin, token: secret, store, scanner, bridge,
    /* 按扫描器、桥、HTTP、数据库的顺序释放资源，活动任务会先落盘为暂停。 */
    async close() {
      await archives.close();
      await reports.close();
      await scanner.shutdown();
      await answers.close();
      transport.close();
      await bridge.close();
      await new Promise<void>((done, reject) => { server.close(error => error ? reject(error) : done()); server.closeIdleConnections(); });
      store.close();
    },
  };
}
