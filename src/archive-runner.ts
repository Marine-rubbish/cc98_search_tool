import { createHmac } from 'node:crypto';
import { visibleText } from './matcher.js';
import { RequestPool } from './pool.js';
import { Site, topicUrl } from './site.js';
import type { Store } from './store.js';
import { sameTopic } from './topic-verifier.js';
import { errorInfo, ScanError, type Job, type Post, type Transport } from './types.js';

export class ArchiveRunner {
  private active?: { id: string; controller: AbortController; done: Promise<void> };
  private closing = false;
  private get data() { return this.store.archives; }

  constructor(private store: Store, private transport: Transport, private secret: string,
    private scannerBusy: () => boolean) {}

  busy() { return !!this.active; }

  private checkSession(job: Job) {
    const session = this.transport.session();
    if (!session || session.accountId !== job.session.accountId || session.forumBase !== job.session.forumBase)
      throw new ScanError('ACCOUNT', '请连接创建搜索任务时使用的账号和站点，再继续采集', true);
  }

  private ready(job: Job) {
    if (this.closing || this.busy() || this.scannerBusy() || job.desiredRunning)
      throw new ScanError('BUSY', '请先暂停正在运行的搜索或采集任务');
    this.checkSession(job);
  }

  start(job: Job, run: unknown) {
    if (run !== job.run) throw new ScanError('INPUT', '搜索轮次已变化，请刷新页面');
    const existing = this.data.list(job.id).find(task => task.run === run);
    if (existing) return existing;
    this.ready(job);
    return this.launch(this.data.create(job), job);
  }

  resume(id: string, retry: boolean) {
    const task = this.data.status(id);
    const job = this.store.get(task.jobId);
    this.ready(job);
    if (retry ? !task.failed : !['paused', 'cancelled'].includes(task.status))
      throw new ScanError('INPUT', '当前采集状态不支持此操作');
    this.data.prepareResume(id, retry);
    return this.launch(id, job);
  }

  async stop(id: string, cancel = false) {
    const active = this.active;
    if (active?.id === id) {
      active.controller.abort();
      await active.done;
    }
    if (cancel && this.data.status(id).status === 'paused') this.data.setState(id, 'cancelled');
    return this.data.status(id);
  }

  async close() {
    this.closing = true;
    if (this.active) await this.stop(this.active.id);
  }

  private launch(id: string, job: Job) {
    const controller = new AbortController();
    const active = { id, controller, done: Promise.resolve() };
    this.active = active;
    active.done = this.collect(id, job, controller).catch(error => {
      this.data.setState(id, 'paused', errorInfo(error).message);
    }).finally(() => { this.active = undefined; });
    return this.data.status(id);
  }

  private async collect(id: string, job: Job, controller: AbortController) {
    const { signal } = controller;
    const { concurrency, requestsPerSecond } = job.options;
    const pool = new RequestPool(this.transport, concurrency, requestsPerSecond, signal);
    const site = new Site(async resource => {
      this.checkSession(job);
      const result = await pool.read(resource);
      signal.throwIfAborted();
      this.checkSession(job);
      return result;
    });
    const unsubscribe = this.transport.onSession(() => {
      try { this.checkSession(job); } catch (error) { controller.abort(error); }
    });
    // 单线程同步领取，暂停时尚未完成的主题仍是 pending。
    let cursor = 0;
    const worker = async () => {
      while (!signal.aborted) {
        const entry = this.data.next(id, cursor);
        if (!entry) return;
        cursor = entry.id;
        try {
          await this.readTopic(id, job, site, entry, signal);
          signal.throwIfAborted();
          this.data.finish(id, entry.id);
        } catch (error) {
          if (signal.aborted) return;
          if (!(error instanceof ScanError) || error.pause) throw error;
          this.data.finish(id, entry.id, error.message);
        }
      }
    };
    try {
      const workers = Math.min(concurrency, this.data.status(id).total);
      await Promise.all(Array.from({ length: workers }, () => worker().catch(error => controller.abort(error))));
      if (signal.aborted) {
        this.data.setState(id, 'paused', signal.reason?.name === 'AbortError' ? null : errorInfo(signal.reason).message);
      } else {
        this.data.setState(id, this.data.status(id).failed ? 'partial' : 'completed');
      }
    } finally { unsubscribe(); }
  }

  private async readTopic(id: string, job: Job, site: Site,
    entry: NonNullable<ReturnType<Store['archives']['next']>>, signal: AbortSignal) {
    let { offset, baseline } = entry;
    for (let attempt = 0; attempt < 2; attempt++) {
      const topic = await site.topic(entry.id);
      if (!job.boards.some(board => board.id === topic.boardId))
        throw new ScanError('OUT_OF_SCOPE', '主题已移出所选版面');
      // 本轮目录可能比上轮归档更早，详情与已存版本相同时无需重读楼层。
      if (job.run > 1 && this.data.reuse(id, topic)) return;
      if (!baseline || !sameTopic(baseline, topic)) {
        this.data.reset(id, topic);
        offset = 0;
      }
      while (offset < topic.replyCount + 1) {
        const page = await site.posts(topic.id, offset, true);
        signal.throwIfAborted();
        if (!page.length || page.length > 10 || page.some((post, i) => post.floor !== offset + i + 1))
          throw new ScanError('PAGINATION', `第 ${offset + 1} 楼起分页缺失或错位，请重试`);
        this.data.savePage(id, topic.id, page.map(post => this.formatPost(job, topic.id, post)));
        offset += page.length;
      }
      const after = await site.topic(entry.id);
      if (sameTopic(topic, after) && offset === topic.replyCount + 1) return;
      baseline = topic;
      this.data.reset(id, topic);
      offset = 0;
    }
    throw new ScanError('CHANGED', '采集期间主题持续变化，请重试');
  }

  private formatPost(job: Job, topic: number, post: Post) {
    const type = post.contentType ?? 0;
    const format = type === 0 ? 'ubb' : type === 1 ? 'markdown' : 'plain';
    const authorId = post.authorId ? createHmac('sha256', this.secret)
      .update(JSON.stringify([job.session.forumBase, job.session.accountId, post.authorId])).digest('hex').slice(0, 32) : null;
    return {
      postId: post.id, floor: post.floor, url: topicUrl(job.session.forumBase, topic, post.floor),
      createdAt: post.createdAt ?? null, editedAt: post.editedAt ?? null, replyTo: post.replyTo ?? null,
      isDeleted: post.isDeleted, isAuthor: post.floor === 1 || (post.isAuthor ?? null),
      isAnonymous: post.isAnonymous ?? null, authorId, contentType: type,
      contentRaw: post.content, contentText: visibleText(post.content, format),
    };
  }
}
