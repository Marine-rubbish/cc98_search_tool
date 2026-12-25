import { Store } from './store.js';
import { Site, sameForumAccount, topicUrl } from './site.js';
import { RequestPool, wait } from './pool.js';
import { SharedForum } from './shared-forum.js';
import { compileQuery, visibleText, type CompiledQuery } from './matcher.js';
import { companyQuery, createPublicAliasSearch, extractCommunityAliases, queryCompanies, snapshotAliases } from './community-aliases.js';
import { queryKey } from './query.js';
import { sameTopic, TopicVerifier } from './topic-verifier.js';
import { nextNativePage, readEmploymentPage, titlePriority, type EmploymentPlan } from './employment.js';
import { errorInfo, ScanError } from './types.js';
import type { Board, CommunityAlias, Job, Match, MatchEvidence, ModelSetting, SearchOptions, Topic, Transport } from './types.js';

interface TopicConclusion { match?: Match; aliases: CommunityAlias[] }
interface EmploymentTools {
  enabled: boolean;
  plan(question: string, signal: AbortSignal, setting?: ModelSetting): Promise<EmploymentPlan>;
  answer(job: Job): void;
}

/*
 * 组织一次完整搜索：读取版面目录、发现主题、并发扫描楼层并持久化结果。
 * 每个任务独立保存游标、匹配和取消状态，跨任务只共享论坛读取。
 */
export class Scanner {
  private active = new Map<string, { job: Job; abort: AbortController; done: Promise<void> }>();
  private waiting = new Map<string, Job>();
  private recovery = new Map<string, Promise<void>>();
  private starting = 0;
  private preparations = new AbortController();
  private lastQueueTime = 0;
  private closing = false;
  private transport: SharedForum;
  private ownsTransport: boolean;
  private unsubscribe: () => void;

  /* 注入持久化存储和浏览器传输；Scanner 不直接依赖 SQLite 或 WebSocket 细节。 */
  constructor(readonly store: Store, transport: Transport, private publicAliases = createPublicAliasSearch(),
    private employment?: EmploymentTools, private collecting = () => false, private capacity = 5) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 5) throw new Error('搜索任务容量应为 1–5');
    this.ownsTransport = !(transport instanceof SharedForum);
    this.transport = transport instanceof SharedForum ? transport : new SharedForum(transport, 20, 50);
    this.unsubscribe = this.transport.onSession(session => this.resumeDesired(session));
  }

  busy() { return !!this.starting || !!this.active.size || !!this.waiting.size || this.collecting(); }

  schedule() {
    return { capacity: this.capacity, running: this.active.size, preparing: this.starting,
      queue: [...this.waiting.keys()], forum: this.transport.stats() };
  }

  /* 扫描时允许刷新目录，实际请求共用全局预算。 */
  async boards(preferCached = false): Promise<Board[]> {
    if (preferCached) {
      const cached = this.store.cachedBoards(this.requireSession());
      if (cached) return cached;
    }
    if (this.collecting() || this.closing) throw new ScanError('BUSY', '采集期间请沿用已加载的版面目录');
    this.starting++;
    try {
      const session = this.requireSession();
      const pool = new RequestPool(this.transport, 1, 5, this.preparations.signal);
      const boards = await new Site(r => pool.read(r)).boards();
      const current = this.requireSession();
      if (!sameForumAccount(current, session))
        throw new ScanError('SESSION_CHANGED', '读取期间浏览器会话已改变，请刷新版面', true);
      this.store.saveBoards(session, boards);
      return boards;
    } finally { this.starting--; }
  }

  /* 返回当前浏览器会话；未连接时抛出可暂停错误，提示用户重新连接。 */
  private requireSession() {
    const session = this.transport.session();
    if (!session) throw new ScanError('DISCONNECTED', '请先在 Chrome 扩展中连接已登录的 CC98 标签页', true);
    return session;
  }

  /* 校验版面范围和会话稳定性，创建任务后在后台启动扫描。 */
  async start(options: SearchOptions): Promise<Job> {
    if (this.collecting() || this.closing) throw new ScanError('BUSY', '请先暂停全文采集');
    if (options.mode === 'employment' && !this.employment?.enabled)
      throw new ScanError('SUMMARY_DISABLED', '请先在本地服务中配置 DeepSeek API Key，再使用 AI 问就业');
    this.starting++;
    try {
      const session = this.requireSession();
      const pool = new RequestPool(this.transport, 1, options.requestsPerSecond, this.preparations.signal);
      const boards = await new Site(r => pool.read(r)).boards();
      const selected = options.boardIds.map(id => {
        const b = boards.find(b => b.id === id);
        if (!b || b.canEntry === false) throw new ScanError('INPUT', `版面 ${id} 不可访问或不在目录中`);
        return b;
      });
      if (options.includeCommunityAliases) {
        const query = companyQuery(options);
        const companies = queryCompanies(query);
        const learned = this.store.communityAliases(session, options.boardIds, companies);
        const publicAliases = await this.publicAliases(companies.filter(company => !learned.some(alias => alias.company === company)));
        options = { ...options, query, communityAliases: snapshotAliases(companies, [...learned, ...publicAliases]) };
      }
      /* 目录读取期间可能切换账号或标签页，创建任务前再核对一次会话。 */
      const current = this.requireSession();
      if (!sameForumAccount(current, session))
        throw new ScanError('SESSION_CHANGED', '浏览器会话已改变，请重新开始', true);
      if (this.closing) throw new ScanError('BUSY', '服务正在停止');
      this.store.saveBoards(session, boards);
      const job = this.store.create(options, session, selected);
      if (job.research) job.requests = pool.requests;
      this.launch(job);
      return this.store.get(job.id);
    } finally { this.starting--; }
  }

  /* 使用原账号和站点开启新一轮扫描；指定主题时跳过目录发现并只领取这些主题。 */
  resume(id: string, topicIds?: readonly number[]) {
    if (this.closing || this.collecting() || this.active.has(id) || this.waiting.has(id))
      throw new ScanError('BUSY', '任务正在运行、排队或采集中');
    const job = this.store.get(id);
    if (job.research && topicIds) throw new ScanError('INPUT', '问答任务按保存的检索计划和楼层断点继续');
    if (job.research && this.store.employmentAnswers(id).some(a => a.run === job.run && a.status === 'generating'))
      throw new ScanError('BUSY', '请先暂停审核或等待回答生成后再继续搜索');
    if (job.research && job.status === 'finished_unverified') throw new ScanError('INPUT', '这个问题的搜索已完成');
    const session = this.requireSession();
    if (!sameForumAccount(session, job.session))
      throw new ScanError('ACCOUNT', '请在 CC98 官网或浙大 WebVPN 中登录创建该任务的同一 CC98 账号，再重新连接');
    const selected = topicIds ? [...new Set(topicIds)] : undefined;
    this.launch(this.store.resume(job, selected));
    return this.store.get(id);
  }

  /* 暂停或取消任务；活动任务先中止并等待协程落盘，非活动任务直接改状态。 */
  async cancel(id: string, paused = false) {
    const active = this.active.get(id);
    if (active?.job.id === id) {
      active.job.status = paused ? 'paused' : 'cancelled';
      active.job.desiredRunning = false;
      active.job.message = paused ? '任务已暂停，可以恢复' : '任务已取消，可以恢复';
      this.store.save(active.job);
      active.abort.abort();
      await active.done;
    } else {
      const job = this.store.get(id);
      this.waiting.delete(id);
      if (['queued', 'running', 'waiting_connection', 'waiting_login', 'paused'].includes(job.status)) {
        delete job.queuedAt;
        job.status = paused ? 'paused' : 'cancelled';
        job.desiredRunning = false;
        job.message = paused ? '任务已暂停，可以恢复' : '任务已取消，可以恢复';
        this.store.save(job);
      }
    }
    return this.store.get(id);
  }

  /* 服务关闭时保留运行意图，使同账号扩展重连后继续当前轮次。 */
  async shutdown() {
    this.closing = true;
    this.preparations.abort();
    this.unsubscribe();
    for (const job of this.waiting.values()) {
      job.status = 'paused';
      this.store.save(job);
    }
    this.waiting.clear();
    for (const { job, abort } of this.active.values()) {
      if (job.desiredRunning) {
        job.status = 'paused';
        job.message = '服务已停止，等待原账号的 Chrome 扩展连接';
        this.store.save(job);
      }
      abort.abort();
    }
    await this.settled();
    if (this.ownsTransport) this.transport.close();
  }

  /* 等待当前后台任务结束；测试和服务关闭流程使用。 */
  async settled() {
    while (this.active.size) await Promise.all([...this.active.values()].map(task => task.done));
  }

  /* 建立本轮取消控制器并保存完成 Promise，结束后仅清理同一个活动记录。 */
  private launch(job: Job) {
    if (this.active.size >= this.capacity || this.waiting.size) {
      job.status = 'queued';
      job.queuedAt ??= Math.max(Date.now(), this.lastQueueTime + 1);
      this.lastQueueTime = Math.max(this.lastQueueTime, job.queuedAt);
      job.message = '等待空闲搜索位置';
      this.waiting.set(job.id, job);
      this.store.save(job);
      if (this.active.size < this.capacity) this.drain();
      return;
    }
    this.execute(job);
  }

  private execute(job: Job) {
    if (job.status === 'queued' || job.queuedAt !== undefined) {
      job.status = 'running';
      delete job.message;
      delete job.queuedAt;
      this.store.save(job);
    }
    const abort = new AbortController();
    const active = { job, abort, done: Promise.resolve() };
    this.active.set(job.id, active);
    active.done = this.run(job, abort, job.selectedTopics).finally(() => {
      this.active.delete(job.id);
      this.drain();
    });
  }

  private drain() {
    const session = this.transport.session();
    if (!session || this.closing || this.collecting()) return;
    for (const job of this.waiting.values()) {
      if (!sameForumAccount(session, job.session)) {
        this.waiting.delete(job.id);
        job.status = 'paused';
        job.desiredRunning = false;
        delete job.queuedAt;
        job.message = '浏览器账号或站点已改变，任务保持暂停';
        this.store.save(job);
      } else if (this.active.size < this.capacity) {
        this.waiting.delete(job.id);
        this.execute(job);
      }
    }
  }

  /* 服务重启后只恢复仍有运行意图的同账号任务，不创建新轮次。 */
  private resumeDesired(session: ReturnType<Transport['session']>) {
    if (!session || this.closing || this.collecting()) return;
    this.drain();
    const jobs = this.store.list().filter(job => job.desiredRunning && job.status === 'paused')
      .sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0) || a.startedAt.localeCompare(b.startedAt));
    for (const job of jobs) {
      if (this.active.has(job.id) || this.waiting.has(job.id)) continue;
      if (!sameForumAccount(session, job.session)) {
        job.desiredRunning = false;
        job.message = '浏览器账号或站点与待恢复任务不一致，任务保持暂停';
        this.store.save(job);
        continue;
      }
      this.launch(this.store.continueRun(job));
    }
  }

  /* 所有工作协程共享一个会话等待，恢复后继续原请求和原扫描轮次。 */
  private waitForRecovery(job: Job, error: ScanError, signal: AbortSignal) {
    const waiting = this.recovery.get(job.id);
    const login = ['AUTH', 'AUTH_REQUIRED'].includes(error.code);
    if (waiting) {
      // 排队请求可能先收到断线通知，随后在途请求才返回更准确的登录错误。
      if (login && job.status === 'waiting_connection') {
        job.status = 'waiting_login';
        job.message = error.message;
        this.store.save(job);
      }
      return waiting;
    }
    job.status = login ? 'waiting_login' : 'waiting_connection';
    job.desiredRunning = true;
    job.message = error.message;
    this.store.save(job);
    let unsubscribe = () => {};
    const promise = new Promise<void>((resolve, reject) => {
      const finish = (action: () => void) => {
        signal.removeEventListener('abort', aborted);
        unsubscribe();
        action();
      };
      const aborted = () => finish(() => reject(signal.reason));
      const connected = (session: ReturnType<Transport['session']>) => {
        if (!session || signal.aborted) return;
        if (!sameForumAccount(session, job.session)) {
          job.status = 'paused';
          job.desiredRunning = false;
          job.message = '浏览器账号或站点已改变，任务保持暂停';
          this.store.save(job);
          finish(() => reject(new ScanError('ACCOUNT', job.message!, true)));
          return;
        }
        if (!job.desiredRunning) {
          finish(() => reject(new ScanError('CANCELLED', '任务已停止')));
          return;
        }
        job.status = 'running';
        delete job.message;
        this.store.save(job);
        finish(resolve);
      };
      signal.addEventListener('abort', aborted, { once: true });
      unsubscribe = this.transport.onSession(connected);
    });
    const shared = promise.finally(() => {
      this.recovery.delete(job.id);
    });
    this.recovery.set(job.id, shared);
    return shared;
  }

  /* 并行运行目录发现和主题工作协程，最后根据问题项决定任务结束状态。 */
  private async run(job: Job, abort: AbortController, topicIds?: readonly number[]) {
    const signal = abort.signal;
    const started = Date.now(), previousMs = job.research?.elapsedMs ?? 0, previousRequests = job.requests;
    const query = compileQuery(job.options);
    const pool = new RequestPool(this.transport, job.options.concurrency, job.options.requestsPerSecond, signal);
    const site = new Site(async (r, fresh) => {
      while (true) {
        signal.throwIfAborted();
        try {
          /* 每个实际请求前核对账号和站点，避免任务跨会话继续读取。 */
          const session = this.requireSession();
          if (!sameForumAccount(session, job.session))
            throw new ScanError('SESSION_CHANGED', '浏览器账号或标签页已改变', true);
          const data = await pool.read(r, fresh);
          signal.throwIfAborted();
          return data;
        } catch (error) {
          const info = errorInfo(error);
          if (!(error instanceof ScanError) ||
              !['AUTH', 'AUTH_REQUIRED', 'DISCONNECTED'].includes(info.code)) throw error;
          signal.throwIfAborted();
          job.requests = previousRequests + pool.requests;
          await this.waitForRecovery(job, error, signal);
        }
      }
    });
    let discovering = !topicIds;
    let nativeSearching = !!job.research && !job.research.native.done;
    /* 将请求数和任务状态同步到数据库，页面轮询可看到最新进度。 */
    const persist = () => {
      job.requests = previousRequests + pool.requests;
      if (job.research) {
        job.research.updatedAt = Date.now();
        job.research.elapsedMs = previousMs + job.research.updatedAt - started;
      }
      this.store.save(job);
    };
    if (job.research) persist();
    if (job.research && !job.research.plan) {
      try {
        if (!this.employment?.enabled) throw new ScanError('SUMMARY_DISABLED', '请配置 DeepSeek API Key 后继续搜索');
        const plan = await this.employment.plan(job.options.keyword, signal, job.options.models?.plan);
        signal.throwIfAborted();
        job.research.plan = plan;
        persist();
      } catch (error) {
        if (!signal.aborted) {
          job.status = 'paused';
          job.desiredRunning = false;
          job.message = `生成检索计划失败。${errorInfo(error).message}`;
        }
        job.endedAt = new Date().toISOString();
        persist();
        return;
      }
    }

    /* 处理会影响整轮扫描的错误：登录类错误暂停，其余错误结束为 partial。 */
    const fatal = (error: unknown) => {
      if (signal.aborted) return;
      const info = errorInfo(error);
      job.status = info.pause ? 'paused' : 'partial';
      job.desiredRunning = false;
      job.message = info.message;
      abort.abort();
    };

    /* 记录单个目录或置顶资源的问题；需人工恢复的错误继续上抛。 */
    const issue = (resource: string, error: unknown) => {
      const info = errorInfo(error);
      if (info.pause) throw error;
      job.issues.push({ resource, code: info.code, message: info.message });
      persist();
    };

    /* 正文与延迟核对共用错误处理，中断项始终可恢复。 */
    const topicFailed = (topic: Topic, error: unknown) => {
      const info = errorInfo(error);
      const state = signal.aborted || info.pause ? 'pending' : 'error';
      if (job.research) this.store.releaseEmploymentPage(job, topic.id, state, info.message);
      else this.store.finishTopic(job, topic, state, undefined, info.message);
      if (info.pause) fatal(error);
      persist();
    };
    const verifier = new TopicVerifier<TopicConclusion>(site, signal, job.options.concurrency,
      (topic, conclusion) => {
        this.finishConclusion(job, topic, conclusion);
        persist();
      },
      async (topic, conclusion) => {
        await this.verifyTopic(job, topic, site, signal, query, true, conclusion);
        persist();
      },
      topicFailed);
    let activeBodies = 0;
    const addDirectoryTopic = (topic: Topic) =>
      this.store.add(job, topic, job.research?.plan ? titlePriority(topic, job.research.plan) : 0);

    /* 两遍读取各版面目录，并将发现的主题持续写入待处理队列。 */
    const discover = async () => {
      if (topicIds) return;
      const initial = job.directoryCursor ?? { pass: job.directoryPasses, boardIndex: 0, from: 0 };
      job.directoryCursor = initial;
      try {
        /* 第二遍复查用于降低扫描期间顶帖、删帖或移帖造成的目录遗漏。 */
        for (let pass = initial.pass; pass < 2; pass++) {
          const firstBoard = pass === initial.pass ? initial.boardIndex : 0;
          for (let boardIndex = firstBoard; boardIndex < job.boards.length; boardIndex++) {
            const selected = job.boards[boardIndex]!;
            signal.throwIfAborted();
            try {
              const board = await site.board(selected.id);
              Object.assign(selected, board);
              try {
                for (const topic of await site.pinned(board.id)) addDirectoryTopic(topic);
              } catch (error) {
                signal.throwIfAborted();
                issue(`board/${board.id}/pinned`, error);
                if (!job.research) return;
                job.research.retryDirectory ??= { pass, boardIndex, from: 0 };
              }
              const count = board.topicCount!;
              const seen = new Set<number>();
              let from = pass === initial.pass && boardIndex === initial.boardIndex ? initial.from : 0;
              let bufferedPage: { from: number; topics: Topic[] } | undefined;
              for (; from < count;) {
                signal.throwIfAborted();
                /* 限制待处理积压，避免目录过快写入导致内存和数据库压力持续增长。 */
                while (this.store.pendingCount(job) > job.options.concurrency * 4) await wait(50, signal);
                const size = Math.min(20, count - from);
                const topics = bufferedPage?.from === from
                  ? bufferedPage.topics
                  : await site.topics(board.id, from, size);
                bufferedPage = undefined;
                if (!topics.length || topics.length > size) throw new ScanError('PAGINATION', `主题目录 ${from} 返回异常页`);
                let fresh = 0;
                /* seen 只判断本次版面遍历能否前进；Store 负责跨页和跨遍去重。 */
                for (const topic of topics) {
                  if (!seen.has(topic.id)) fresh++;
                  seen.add(topic.id);
                  addDirectoryTopic({ ...topic, directoryPage: { boardId: board.id, from, size } });
                }
                if (!fresh) throw new ScanError('PAGINATION', `主题目录 ${from} 重复，未能继续翻页`);
                if (topics.length < size) {
                  /*
                   * topicCount 可能包含当前账号不可见的主题。短页后从实际末尾探测，
                   * 下一页为空才确认尾部；非空探测页留给下一轮直接处理。
                   */
                  const tailFrom = from + topics.length;
                  const tailSize = Math.min(20, count - tailFrom);
                  const tailTopics = await site.topics(board.id, tailFrom, tailSize);
                  if (!tailTopics.length) {
                    if (job.research) job.research.retryDirectory ??= { pass, boardIndex, from };
                    issue(`board/${board.id}/pass/${pass + 1}`,
                      new ScanError('PAGINATION', `主题目录实际在 ${tailFrom} 结束，版面统计为 ${count}，已继续后续版面`));
                    break;
                  }
                  bufferedPage = { from: tailFrom, topics: tailTopics };
                  from = tailFrom;
                  job.directoryCursor = { pass, boardIndex, from };
                  persist();
                  continue;
                }
                if (from + topics.length >= count) break;
                /* 每页回退两个主题形成重叠，降低翻页过程中目录移动造成的漏项。 */
                from += Math.max(1, topics.length - 2);
                job.directoryCursor = { pass, boardIndex, from };
                persist();
              }
              job.directoryCursor = { pass, boardIndex: boardIndex + 1, from: 0 };
              persist();
            } catch (error) {
              signal.throwIfAborted();
              issue(`board/${selected.id}/pass/${pass + 1}`, error);
              if (!job.research) return;
              job.research.retryDirectory ??= { pass, boardIndex, from: job.directoryCursor?.from ?? 0 };
              job.directoryCursor = { pass, boardIndex: boardIndex + 1, from: 0 };
              persist();
            }
          }
          job.directoryPasses = pass + 1;
          job.directoryCursor = { pass: pass + 1, boardIndex: 0, from: 0 };
          persist();
        }
      } catch (error) { fatal(error); }
      finally { discovering = false; }
    };

    /* 不断领取持久化候选并扫描；目录尚未结束且暂时无任务时短暂等待。 */
    const worker = async () => {
      try {
        while (!signal.aborted) {
          /* 暂停领取以限制未核对积压，当前在读正文仍可进入下一批。 */
          if (verifier.full()) { await verifier.waitForRoom(); continue; }
          const candidate = this.store.claim(job, topicIds);
          if (!candidate) {
            if (!discovering && !nativeSearching && activeBodies === 0) {
              if (!verifier.pending()) break;
              await verifier.flush();
              continue;
            }
            await wait(30, signal);
            continue;
          }
          activeBodies++;
          try {
            if (job.research) await readEmploymentPage(job, candidate, site, this.store, signal);
            else await this.scanTopic(job, candidate, site, signal, query, verifier);
          }
          catch (error) { topicFailed(candidate, error); }
          finally { activeBodies--; }
          persist();
        }
      } catch (error) { fatal(error); }
    };

    /* 目录发现与工作协程同时运行，所有请求共用同一个并发和限速池。 */
    const nativePage = async () => { await nextNativePage(job, site, this.store, signal); persist(); };
    const discoverNative = async () => {
      try {
        while (nativeSearching && !job.research!.native.done) {
          signal.throwIfAborted();
          while (this.store.pendingCount(job) > job.options.concurrency * 4) await wait(50, signal);
          await nativePage();
        }
      } catch (error) { fatal(error); }
      finally { nativeSearching = false; }
    };
    if (nativeSearching) {
      try { await nativePage(); } catch (error) { fatal(error); }
    }
    await Promise.all([discoverNative(), discover(), ...Array.from({ length: job.options.concurrency }, worker)]);
    await verifier.settled().catch(fatal);
    verifier.release(topic => this.store.finishTopic(job, topic, 'pending'));
    if (job.status === 'running') {
      const counts = this.store.counts(job);
      job.status = job.issues.length || counts.error || counts.pending || counts.working ? 'partial' : 'finished_unverified';
      job.desiredRunning = false;
      job.message = job.status === 'partial' ? '扫描结束，仍有读取失败项' : '已处理已发现的主题；目录完整性未验证';
    }
    job.endedAt = new Date().toISOString();
    persist();
    if (job.research && ['finished_unverified', 'partial'].includes(job.status)) this.employment?.answer(job);
  }

  /* 字段齐全的短帖复用目录基线，省去首次详情；其他主题仍先读取最新详情。 */
  private async scanTopic(job: Job, candidate: Topic, site: Site, signal: AbortSignal, query: CompiledQuery, verifier: TopicVerifier<TopicConclusion>) {
    const title = query.createState();
    title.feed(candidate.title, 'plain');
    const fromDirectory = Number.isSafeInteger(candidate.replyCount) && candidate.replyCount >= 0 &&
      candidate.replyCount < 10 && job.boards.some(board => board.id === candidate.boardId) &&
      Number.isFinite(Date.parse(candidate.lastPostTime ?? '')) &&
      !title.satisfied();
    const topic = fromDirectory ? candidate : await site.topic(candidate.id);
    await this.scanTopicWithMetadata(job, topic, site, signal, query, fromDirectory, verifier);
  }

  /* 使用已有元数据扫描主题；目录基线下的结论必须先经过批量或详情核对。 */
  private async scanTopicWithMetadata(
    job: Job, topic: Topic, site: Site, signal: AbortSignal, query: CompiledQuery, fromDirectory = false, verifier?: TopicVerifier<TopicConclusion>,
  ): Promise<void> {
    signal.throwIfAborted();
    const board = job.boards.find(b => b.id === topic.boardId);
    /* 置顶主题可能来自其他版面，以主题详情中的实际 boardId 为准。 */
    if (!board) { this.store.finishTopic(job, topic, 'out_of_scope'); return; }

    /* 构造统一命中结果；楼层命中附带分页路径和页内锚点。 */
    const makeMatch = (snippet: string, floor?: number, postId?: number): Match => ({
      topicId: topic.id, boardId: board.id, boardName: board.name, title: topic.title,
      kind: floor === undefined ? 'title' : 'post', floor, postId, snippet,
      url: topicUrl(job.session.forumBase, topic.id, floor),
    });

    const state = query.createState(board.id), evidence: MatchEvidence[] = [];
    const possible = new Map<string, MatchEvidence>();
    const learned = new Map<string, CommunityAlias>();
    const companies = job.options.includeCommunityAliases ? queryCompanies(job.options.query) : [];
    let firstMatch: Match | undefined;
    /* 每个主题独立累计证据，只有整个表达式成立才交给核对与持久化。 */
    const matchSegment = (source: string, format: 'plain' | 'ubb' | 'markdown', floor?: number, postId?: number): Match | undefined => {
      const content = visibleText(source, format);
      if (companies.length && learned.size < 12) {
        /* 引用仍可搜索。别称依据只从当前作者的文本学习。 */
        const unquoted = format === 'ubb' ? source.replace(/\[(quote|quotex)(?:[=\s][^\]]*)?\][\s\S]*?\[\/\1\]/gi, '\n')
          : format === 'markdown' ? source.replace(/^(?: {0,3}>.*(?:\r?\n|$))+/gm, '\n')
            .replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, '\n') : source;
        for (const alias of extractCommunityAliases(source === unquoted ? content : visibleText(unquoted, format), companies)) {
          const key = JSON.stringify([alias.company, queryKey(alias.alias)]);
          if (!learned.has(key)) learned.set(key, { ...alias, boardId: board.id, url: topicUrl(job.session.forumBase, topic.id, floor) });
          if (learned.size >= 12) break;
        }
      }
      for (const hit of state.feedVisible(content)) {
        const match = makeMatch(hit.snippet, floor, postId);
        const item: MatchEvidence = { ...hit, kind: match.kind, floor, postId, url: match.url };
        const key = hit.groupIndex + ':' + hit.termIndex;
        if (hit.communityAlias) {
          const previous = possible.get(key);
          if (!previous || (!previous.context && item.context)) possible.set(key, item);
          continue;
        }
        possible.delete(key);
        firstMatch ??= match;
        if (job.options.query) evidence.push(item);
      }
      if (state.satisfied() && firstMatch) return { ...firstMatch, ...(job.options.query ? { evidence } : {}) };
    };
    /* 最新标题已满足整个条件时无需读取正文，部分满足的交集继续读取楼层。 */
    const title = matchSegment(topic.title, 'plain');
    if (title) { this.finishConclusion(job, topic, { match: title, aliases: [...learned.values()] }); return; }
    const seen = new Map<number, number>();
    let lastFloor = 0;
    let pendingMatch: Match | undefined;
    const expected = topic.replyCount + 1;
    pages: for (let from = 0;;) {
      signal.throwIfAborted();
      const posts = await site.posts(topic.id, from, false, !verifier);
      signal.throwIfAborted();
      if (!posts.length) {
        if (from === 0) throw new ScanError('PAGINATION', `主题 ${topic.id} 未返回可读楼层`);
        break;
      }
      /*
       * 删除或隐藏楼层会让可读数量少于 replyCount，楼层号也可能不连续。
       * 只要求响应持续前进。隐藏楼层可能不在响应中，但仍占用接口偏移，
       * 因此下一页同时参考实际返回数和最后楼层号，避免再次读到短页末项。
       */
      for (const post of posts) {
        const previousFloor = seen.get(post.id);
        if (previousFloor !== undefined)
          throw new ScanError('PAGINATION',
            `主题 ${topic.id} 在偏移 ${from} 返回帖子 ID ${post.id}，此前楼层 ${previousFloor}，本次楼层 ${post.floor}`);
        if (post.floor <= lastFloor)
          throw new ScanError('PAGINATION', `主题 ${topic.id} 在楼层 ${lastFloor} 后返回楼层 ${post.floor}，需要复查`);
        seen.set(post.id, post.floor);
        lastFloor = post.floor;
        if (post.isDeleted) continue;
        if (post.contentType !== undefined && post.contentType !== 0 && post.contentType !== 1)
          throw new ScanError('FORMAT', '该楼层的文本格式尚不支持');
        /* contentType=1 为 Markdown；缺失或 0 按 CC98 的 UBB 正文处理。 */
        const match = matchSegment(post.content, post.contentType === 1 ? 'markdown' : 'ubb', post.floor, post.id);
        if (match) {
          /* 多条件可能依赖旧标题或先前楼层；提交前核对基线，避免混合变化前后的证据。 */
          if (fromDirectory || job.options.query) {
            pendingMatch = match;
            break pages;
          }
          this.store.finishTopic(job, topic, 'matched', match);
          return;
        }
      }
      from = Math.max(from + posts.length, lastFloor);
      if (from >= expected) break;
    }

    signal.throwIfAborted();
    if (!pendingMatch && possible.size && state.satisfied(true)) {
      const weak = [...possible.values()].sort((a, b) => Number(!!b.context) - Number(!!a.context));
      const primary = weak[0]!;
      pendingMatch = { ...makeMatch(primary.snippet, primary.floor, primary.postId), candidate: true,
        candidatePriority: Number(!!primary.context), evidence: [...evidence, ...weak] };
    }
    const conclusion = { match: pendingMatch, aliases: [...learned.values()] };
    if (fromDirectory && verifier?.add(topic, conclusion)) return;
    await this.verifyTopic(job, topic, site, signal, query, fromDirectory, conclusion);
  }

  private finishConclusion(job: Job, topic: Topic, conclusion?: TopicConclusion) {
    const match = conclusion?.match;
    this.store.finishTopic(job, topic, match?.candidate ? 'candidate' : match ? 'matched' : 'no_match',
      match, undefined, conclusion?.aliases);
  }

  /* 单条、来源不明或目录异常时逐帖核对；有变化只回退重扫一次。 */
  private async verifyTopic(
    job: Job, topic: Topic, site: Site, signal: AbortSignal, query: CompiledQuery, fromDirectory: boolean, conclusion: TopicConclusion | undefined,
  ) {
    const after = await site.topic(topic.id, true);
    signal.throwIfAborted();
    if (!sameTopic(topic, after)) {
      /* 目录可能已经过期，复用最新详情重扫一次；回退不再走目录优化路径。 */
      if (fromDirectory) return this.scanTopicWithMetadata(job, after, site, signal, query);
      throw new ScanError('CHANGED', '主题在读取期间发生变化，需要恢复复查');
    }
    this.finishConclusion(job, after, conclusion);
  }
}
