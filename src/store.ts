import { DatabaseSync } from 'node:sqlite';
import { ArchiveStore } from './archive-store.js';
import { randomUUID } from 'node:crypto';
import type { Board, CommunityAlias, Counts, DirectoryCursor, Job, Match, SearchOptions, Session, Topic, TopicState } from './types.js';
import { queryKey } from './query.js';
import { ScanError } from './types.js';
import type { SummaryReport, SummaryStep } from './summary-runner.js';
import type { EmploymentAnswer } from './employment-answers.js';

/*
 * 用 SQLite 保存任务、每轮扫描记录和主题处理状态。
 * jobs 保存任务的最新状态，runs 保留各轮记录，topics 保存候选主题和命中片段。
 * 主题按任务、轮次、主题 ID 唯一，避免置顶和重叠分页产生重复结果。
 */
export class Store {
  readonly archives: ArchiveStore;
  private db: DatabaseSync;

  /* 打开数据库并建表；默认使用内存库，重启时将未结束的任务改为暂停。 */
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.archives = new ArchiveStore(this.db);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (job TEXT, run INTEGER, data TEXT NOT NULL, PRIMARY KEY(job, run));
      CREATE TABLE IF NOT EXISTS board_lists (account TEXT, site TEXT, data TEXT NOT NULL, PRIMARY KEY(account,site));
      CREATE TABLE IF NOT EXISTS topics (
        job TEXT, run INTEGER, id INTEGER, data TEXT NOT NULL, state TEXT NOT NULL,
        result TEXT, error TEXT, priority INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(job, run, id)
      );
      CREATE INDEX IF NOT EXISTS topic_state ON topics(job, run, state);
      CREATE TABLE IF NOT EXISTS community_alias_evidence (
        account TEXT NOT NULL, site TEXT NOT NULL, board INTEGER NOT NULL, company TEXT NOT NULL,
        alias_key TEXT NOT NULL, topic INTEGER NOT NULL, alias TEXT NOT NULL, source TEXT NOT NULL, url TEXT NOT NULL,
        PRIMARY KEY(account, site, board, company, alias_key, topic)
      );
      CREATE TABLE IF NOT EXISTS summary_reports (job TEXT, run INTEGER, data TEXT NOT NULL, PRIMARY KEY(job, run));
      CREATE TABLE IF NOT EXISTS employment_answers (job TEXT, run INTEGER, data TEXT NOT NULL, PRIMARY KEY(job, run));
      CREATE TABLE IF NOT EXISTS employment_reviews (
        job TEXT, fingerprint TEXT, data TEXT NOT NULL, PRIMARY KEY(job, fingerprint)
      );
      CREATE TABLE IF NOT EXISTS summary_steps (
        job TEXT, run INTEGER, step TEXT, data TEXT NOT NULL, PRIMARY KEY(job, run, step)
      );
    `);
    if (!this.db.prepare('PRAGMA table_info(topics)').all().some(column => column.name === 'priority'))
      this.db.exec('ALTER TABLE topics ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
    this.db.exec("CREATE INDEX IF NOT EXISTS topic_priority ON topics(job,run,priority DESC,id) WHERE state='pending'");
    this.db.exec(`CREATE INDEX IF NOT EXISTS employment_ranking ON topics(job,run,json_extract(result,'$.relevance') DESC,id)
      WHERE json_extract(result,'$.relevance') IS NOT NULL`);
    this.db.exec(`UPDATE employment_answers SET data=json_set(data,'$.status','failed','$.message','回答生成中断，可以使用同一份证据重试。')
      WHERE json_extract(data,'$.status')='generating'`);
    this.db.prepare(`UPDATE summary_reports SET data=json_set(data, '$.status', 'paused', '$.message', '服务已重启，可以继续生成')
      WHERE json_extract(data, '$.status')='running'`).run();
    /* 旧进程的请求已丢失；保留运行意图，等待同账号扩展连接后继续原轮次。 */
    for (const job of this.list()) {
      const interrupted = ['queued', 'running', 'waiting_connection', 'waiting_login'].includes(job.status);
      let changed = false;
      if (job.desiredRunning === undefined) {
        job.desiredRunning = interrupted;
        changed = true;
      }
      if (interrupted) {
        job.status = 'paused';
        job.message = '服务已重启，连接 Chrome 后可恢复';
        changed = true;
      }
      if (changed) this.save(job);
    }
  }

  /* 创建第一轮任务，固定搜索范围和账号；目录覆盖始终标记为未验证。 */
  create(options: SearchOptions, session: Session, boards: Board[]): Job {
    const job: Job = {
      id: randomUUID(), run: 1, status: 'running', desiredRunning: true, options, session, boards,
      startedAt: new Date().toISOString(), requests: 0, directoryPasses: 0,
      directoryCursor: { pass: 0, boardIndex: 0, from: 0 }, issues: [],
      ...(options.mode === 'employment' && { research: {
        native: { index: 0, offsets: [], previous: {}, done: false }, elapsedMs: 0, updatedAt: Date.now(),
      } }),
      coverage: {
        directoryVerified: false, snapshotConsistent: false,
        note: '目录完整性未验证：已采用重叠分页和两遍目录复查；扫描期间的顶帖、编辑、删除或移帖仍可能影响结果。',
      },
    };
    this.save(job);
    return job;
  }

  /* 同时更新任务最新状态和本轮历史记录，供页面查询与恢复使用。 */
  save(job: Job) {
    this.db.prepare('INSERT OR REPLACE INTO jobs VALUES (?, ?)').run(job.id, JSON.stringify(job));
    this.db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?, ?)').run(job.id, job.run, JSON.stringify(job));
  }

  /* 按任务 ID 读取最新状态；找不到时抛出 NOT_FOUND，交由接口层处理。 */
  get(id: string): Job {
    const row = this.db.prepare('SELECT data FROM jobs WHERE id=?').get(id);
    if (!row) throw new ScanError('NOT_FOUND', '任务不存在');
    return JSON.parse(String(row.data));
  }

  cachedBoards(session: Session): Board[] | undefined {
    const row = this.db.prepare('SELECT data FROM board_lists WHERE account=? AND site=?').get(session.accountId, session.forumBase);
    return row && JSON.parse(String(row.data));
  }

  saveBoards(session: Session, boards: Board[]) {
    this.db.prepare('INSERT OR REPLACE INTO board_lists VALUES(?,?,?)').run(session.accountId, session.forumBase, JSON.stringify(boards));
  }

  /* 按 jobs 表的 rowid 倒序读取任务；save 使用替换写入，因此会影响顺序。 */
  list(): Job[] {
    return this.db.prepare('SELECT data FROM jobs ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.data)));
  }

  /*
   * 旧任务没有精确游标。按已发现的版面主题数估算位置并回退 100 个主题，
   * 让首次迁移只重读一小段，同时给目录移动和置顶变化留下重叠空间。
   */
  private legacyDirectoryCursor(job: Job): DirectoryCursor {
    const pass = Math.max(0, Math.min(2, job.directoryPasses));
    if (pass !== 0) return { pass, boardIndex: 0, from: 0 };
    for (let boardIndex = 0; boardIndex < job.boards.length; boardIndex++) {
      const board = job.boards[boardIndex]!;
      const known = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM topics
        WHERE job=? AND run=? AND json_extract(data,'$.boardId')=?`).get(job.id, job.run, board.id)!.n);
      if (board.topicCount === undefined || known < board.topicCount)
        return { pass: 0, boardIndex, from: Math.max(0, known - 100) };
    }
    return { pass: 1, boardIndex: 0, from: 0 };
  }

  /*
   * 在原任务上开启新一轮扫描。默认只重试未完成项；指定主题时仅重置这些主题，
   * 其余主题的状态、结果和错误原样复制，旧轮次始终保留。
   */
  resume(job: Job, topicIds?: readonly number[]): Job {
    const previous = job.run;
    const selected = topicIds ? [...new Set(topicIds)] : undefined;
    if (selected && (!selected.length || selected.some(id => !Number.isSafeInteger(id) || id <= 0)))
      throw new ScanError('INPUT', '请提供有效的主题 ID');
    if (selected) {
      const placeholders = selected.map(() => '?').join(',');
      const found = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM topics
        WHERE job=? AND run=? AND id IN (${placeholders})`).get(job.id, previous, ...selected)!.n);
      if (found !== selected.length) throw new ScanError('NOT_FOUND', '指定主题不在该任务的当前轮次中');
    }
    if (!selected && !job.directoryCursor) job.directoryCursor = this.legacyDirectoryCursor(job);
    if (job.research?.retryDirectory && job.directoryCursor?.pass === 2) {
      job.directoryCursor = job.research.retryDirectory;
      job.directoryPasses = job.directoryCursor.pass;
      delete job.research.retryDirectory;
    }
    job.run++;
    job.selectedTopics = selected;
    job.status = 'running';
    job.desiredRunning = true;
    job.startedAt = new Date().toISOString();
    delete job.endedAt;
    delete job.message;
    if (!selected && !job.research?.retryDirectory) job.issues = [];
    if (!job.research) job.requests = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO topics(job,run,id,data,state,result,error,priority)
        SELECT job,?,id,data,state,result,error,priority FROM topics WHERE job=? AND run=?`)
        .run(job.run, job.id, previous);
      /* 进程中断时遗留的 working 没有仍在执行的请求，应恢复为 pending。 */
      this.db.prepare(`UPDATE topics SET state='pending',error=NULL
        WHERE job=? AND run=? AND state='working'`).run(job.id, job.run);
      if (selected) {
        const placeholders = selected.map(() => '?').join(',');
        this.db.prepare(`UPDATE topics SET state='pending',result=NULL,error=NULL
          WHERE job=? AND run=? AND id IN (${placeholders})`).run(job.id, job.run, ...selected);
      } else {
        this.db.prepare(`UPDATE topics SET state='pending',error=NULL
          WHERE job=? AND run=? AND state='error'`).run(job.id, job.run);
      }
      this.save(job);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return job;
  }

  /* 服务或连接恢复时继续当前轮次，只放回遗留 working，不重试已完成或错误主题。 */
  continueRun(job: Job): Job {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`UPDATE topics SET state='pending',result=NULL,error=NULL
        WHERE job=? AND run=? AND state='working'`).run(job.id, job.run);
      job.status = 'running';
      job.desiredRunning = true;
      delete job.endedAt;
      delete job.message;
      this.save(job);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return job;
  }

  /* 加入待扫描主题；同一轮重复发现时忽略，保留已有处理状态。 */
  add(job: Job, topic: Topic, priority = 0) {
    this.db.prepare(`INSERT INTO topics(job,run,id,data,state,priority) VALUES(?,?,?,?,'pending',?)
      ON CONFLICT(job,run,id) DO UPDATE SET priority=excluded.priority
      WHERE excluded.priority > topics.priority AND topics.state='pending' AND json_extract(topics.data,'$.employmentPage') IS NULL`)
      .run(job.id, job.run, topic.id, JSON.stringify(topic), priority);
  }

  /* 返回本轮尚未领取的主题数，供目录发现流程判断是否应等待工作协程。 */
  pendingCount(job: Job): number {
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM topics WHERE job=? AND run=? AND state='pending'`)
      .get(job.id, job.run)!.n);
  }

  /*
   * 问答任务优先领取高相关主题，普通扫描仍按主题 ID 领取。
   * 查询和更新均为同步操作且中间没有 await，在当前单进程内不会被其他协程插入。
   */
  claim(job: Job, topicIds?: readonly number[]): Topic | undefined {
    const selected = topicIds?.length ? ` AND id IN (${topicIds.map(() => '?').join(',')})` : '';
    const row = this.db.prepare(`SELECT id,data FROM topics
      WHERE job=? AND run=? AND state='pending'${selected} ORDER BY ${job.research ? 'priority DESC,' : ''} id LIMIT 1`)
      .get(job.id, job.run, ...(topicIds ?? []));
    if (!row) return;
    this.db.prepare(`UPDATE topics SET state='working' WHERE job=? AND run=? AND id=?`).run(job.id, job.run, row.id!);
    return JSON.parse(String(row.data));
  }

  saveEmploymentPage(job: Job, topic: Topic, state: TopicState, match: Match | undefined, priority: number) {
    this.db.prepare('UPDATE topics SET data=?, state=?, result=?, error=NULL, priority=? WHERE job=? AND run=? AND id=?')
      .run(JSON.stringify(topic), state, match ? JSON.stringify(match) : null, priority, job.id, job.run, topic.id);
  }

  releaseEmploymentPage(job: Job, id: number, state: 'pending' | 'error', message: string) {
    this.db.prepare('UPDATE topics SET state=?,error=? WHERE job=? AND run=? AND id=?').run(state, message, job.id, job.run, id);
  }

  employmentMatchCount(job: Job): number {
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM topics WHERE job=? AND run=? AND json_extract(result,'$.relevance') IS NOT NULL`)
      .get(job.id, job.run)!.n);
  }

  employmentAnswers(jobId: string): EmploymentAnswer[] {
    return this.db.prepare('SELECT data FROM employment_answers WHERE job=? ORDER BY run DESC').all(jobId)
      .map(row => JSON.parse(String(row.data)));
  }

  employmentReview(job: string, fingerprint: string) {
    const row = this.db.prepare('SELECT data FROM employment_reviews WHERE job=? AND fingerprint=?').get(job, fingerprint);
    return row ? String(row.data) : undefined;
  }

  saveEmploymentReview(job: string, fingerprint: string, data: string) {
    this.db.prepare('INSERT OR REPLACE INTO employment_reviews VALUES(?,?,?)').run(job, fingerprint, data);
  }

  saveEmploymentAnswer(jobId: string, answer: EmploymentAnswer) {
    this.db.prepare('INSERT OR REPLACE INTO employment_answers VALUES(?,?,?)').run(jobId, answer.run, JSON.stringify(answer));
  }

  /* 写回主题信息、处理结论和可选命中或错误；中断时也可放回 pending。 */
  finishTopic(job: Job, topic: Topic, state: TopicState, result?: Match, error?: string, aliases: CommunityAlias[] = []) {
    if (aliases.length) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE topics SET data=?,state=?,result=?,error=? WHERE job=? AND run=? AND id=?')
        .run(JSON.stringify(topic), state, result ? JSON.stringify(result) : null, error ?? null, job.id, job.run, topic.id);
      if (aliases.length) {
        const insert = this.db.prepare(`INSERT OR IGNORE INTO community_alias_evidence
          (account,site,board,company,alias_key,topic,alias,source,url) VALUES(?,?,?,?,?,?,?,?,?)`);
        for (const alias of aliases) insert.run(job.session.accountId, job.session.forumBase, topic.boardId!, alias.company,
          queryKey(alias.alias), topic.id, alias.alias, alias.source, alias.url!);
        this.db.exec('COMMIT');
      }
    } catch (error) {
      if (aliases.length) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  communityAliases(session: Session, boards: number[], companies: string[]): CommunityAlias[] {
    if (!companies.length) return [];
    const rows = this.db.prepare(`WITH ranked AS (
      SELECT board,company,alias,source,url,
        COUNT(*) OVER (PARTITION BY board,company,alias_key) AS support,
        ROW_NUMBER() OVER (PARTITION BY board,company,alias_key ORDER BY topic DESC) AS position
      FROM community_alias_evidence WHERE account=? AND site=?
        AND board IN (${boards.map(() => '?').join(',')}) AND company IN (${companies.map(() => '?').join(',')})
    ) SELECT board,company,alias,source,url FROM ranked WHERE position=1 ORDER BY support DESC, board, company, alias`)
      .all(session.accountId, session.forumBase, ...boards, ...companies);
    return rows.map(row => ({ boardId: Number(row.board), company: String(row.company), alias: String(row.alias),
      source: String(row.source), url: String(row.url) }));
  }

  /* 统计本轮各状态的主题数；未出现的状态补零，方便页面直接显示。 */
  counts(job: Job): Counts {
    const counts: Counts = { total: 0, pending: 0, working: 0, matched: 0, candidate: 0, no_match: 0, error: 0, out_of_scope: 0 };
    const rows = this.db.prepare('SELECT state,COUNT(*) AS n FROM topics WHERE job=? AND run=? GROUP BY state').all(job.id, job.run);
    for (const row of rows) {
      counts[row.state as TopicState] = Number(row.n);
      counts.total += Number(row.n);
    }
    return counts;
  }

  /* 按主题 ID 分页读取命中；默认当前轮，指定 run 可查历史，limit=-1 导出全部。 */
  results(job: Job, from = 0, limit = 100, run = job.run): Match[] {
    if (job.research) return this.db.prepare(`SELECT result FROM topics WHERE job=? AND run=? AND json_extract(result,'$.relevance') IS NOT NULL
      ORDER BY json_extract(result,'$.relevance') DESC,id LIMIT ? OFFSET ?`).all(job.id, run, limit, from)
      .map(row => JSON.parse(String(row.result)));
    return this.db.prepare(`SELECT result FROM topics WHERE job=? AND run=? AND state='matched' ORDER BY id LIMIT ? OFFSET ?`)
      .all(job.id, run, limit, from).map(row => JSON.parse(String(row.result)));
  }

  candidates(job: Job, from = 0, limit = 100): Match[] {
    return this.db.prepare(`SELECT result FROM topics WHERE job=? AND run=? AND state='candidate'
      ORDER BY json_extract(result,'$.candidatePriority') DESC, id LIMIT ? OFFSET ?`)
      .all(job.id, job.run, limit, from).map(row => JSON.parse(String(row.result)));
  }

  summaryTopicIds(job: Job): number[] {
    return this.db.prepare("SELECT id FROM topics WHERE job=? AND run=? AND state='matched' ORDER BY id")
      .all(job.id, job.run).map(row => Number(row.id));
  }

  summaryMatches(job: Job, topicIds: number[]): Match[] {
    return this.db.prepare(`SELECT result FROM topics WHERE job=? AND run=? AND state='matched'
      AND id IN (${topicIds.map(() => '?').join(',')}) ORDER BY id`)
      .all(job.id, job.run, ...topicIds).map(row => JSON.parse(String(row.result)));
  }

  summaryReport(jobId: string, run: number): SummaryReport | undefined {
    const row = this.db.prepare('SELECT data FROM summary_reports WHERE job=? AND run=?').get(jobId, run);
    return row && JSON.parse(String(row.data));
  }

  saveSummaryReport(report: SummaryReport) {
    this.db.prepare('INSERT OR REPLACE INTO summary_reports VALUES (?, ?, ?)')
      .run(report.job.id, report.job.run, JSON.stringify(report));
  }

  summaryStep(job: Job, step: string): SummaryStep | undefined {
    const row = this.db.prepare('SELECT data FROM summary_steps WHERE job=? AND run=? AND step=?').get(job.id, job.run, step);
    return row && JSON.parse(String(row.data));
  }

  summaryBatches(job: Job): SummaryStep[] {
    return this.db.prepare("SELECT data FROM summary_steps WHERE job=? AND run=? AND step LIKE 'batch/%' ORDER BY rowid")
      .all(job.id, job.run).map(row => JSON.parse(String(row.data)));
  }

  commitSummaryStep(report: SummaryReport, step: string, result: SummaryStep) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO summary_steps VALUES (?, ?, ?, ?)')
        .run(report.job.id, report.job.run, step, JSON.stringify(result));
      this.saveSummaryReport(report);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /* 返回本轮读取失败的主题及原因；版面级问题另存于 job.issues。 */
  failures(job: Job) {
    return this.db.prepare(`SELECT id AS topicId,error FROM topics WHERE job=? AND run=? AND state='error' ORDER BY id`)
      .all(job.id, job.run);
  }

  /* 按轮次读取任务历史状态；各轮的命中结果仍由 results 查询。 */
  history(job: Job): Job[] {
    return this.db.prepare('SELECT data FROM runs WHERE job=? ORDER BY run').all(job.id).map(row => JSON.parse(String(row.data)));
  }

  /* 释放 SQLite 连接；调用前应先等待扫描协程结束。 */
  close() { this.db.close(); }
}
