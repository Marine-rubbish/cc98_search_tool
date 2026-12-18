import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sameTopic } from './topic-verifier.js';
import { ScanError, type Job, type Topic } from './types.js';

export type ArchiveState = 'running' | 'paused' | 'cancelled' | 'completed' | 'partial';

export function archiveStatus(db: DatabaseSync, id: string) {
  const row = db.prepare(`SELECT a.*, count(*) total, sum(t.state='completed') completed,
    sum(t.state='failed') failed, sum(t.offset) posts, count(t.source_task) reused
    FROM archive_tasks a JOIN archive_topics t ON a.id=t.task WHERE a.id=? GROUP BY a.id`).get(id);
  if (!row) throw new ScanError('NOT_FOUND', '采集任务不存在');
  return { id, jobId: String(row.job), run: Number(row.run), status: row.status as ArchiveState,
    createdAt: String(row.created), message: row.message as string | null,
    total: Number(row.total), completed: Number(row.completed), failed: Number(row.failed), posts: Number(row.posts),
    reused: Number(row.reused) };
}

export class ArchiveStore {
  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS archive_tasks (
        id TEXT PRIMARY KEY, job TEXT NOT NULL, run INTEGER NOT NULL, created TEXT NOT NULL,
        status TEXT NOT NULL, message TEXT, UNIQUE(job,run)
      );
      CREATE TABLE IF NOT EXISTS archive_topics (
        task TEXT, id INTEGER, state TEXT DEFAULT 'pending', offset INTEGER DEFAULT 0,
        baseline TEXT, error TEXT, source_task TEXT, PRIMARY KEY(task,id)
      );
      CREATE INDEX IF NOT EXISTS archive_queue ON archive_topics(task,state,id);
      CREATE TABLE IF NOT EXISTS archive_posts (
        task TEXT, topic INTEGER, floor INTEGER, post INTEGER, data TEXT NOT NULL,
        PRIMARY KEY(task,topic,floor), UNIQUE(task,topic,post)
      );
      UPDATE archive_tasks SET status='paused', message='服务已重启，可继续采集' WHERE status='running';
    `);
    if (!db.prepare('PRAGMA table_info(archive_topics)').all().some(row => row.name === 'source_task')) {
      this.transaction(() => {
        db.exec('ALTER TABLE archive_topics ADD COLUMN source_task TEXT');
        // 旧版本已创建的队列也可直接补齐，保留用户的暂停或取消状态。
        const tasks = db.prepare("SELECT id FROM archive_tasks WHERE run>1 AND status IN ('paused','cancelled') ORDER BY run").all();
        for (const task of tasks) this.reuse(String(task.id));
      });
    }
  }

  private transaction(write: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  status(id: string) { return archiveStatus(this.db, id); }

  list(job: string) {
    return this.db.prepare('SELECT id FROM archive_tasks WHERE job=? ORDER BY run DESC').all(job)
      .map(row => this.status(String(row.id)));
  }

  create(job: Job) {
    const id = randomUUID();
    this.transaction(() => {
      this.db.prepare("INSERT INTO archive_tasks(id,job,run,created,status) VALUES(?,?,?,?,'running')")
        .run(id, job.id, job.run, new Date().toISOString());
      // 与 Store.results 的命中条件一致，包含问答中尚未读完但已确认有证据的长帖。
      const filter = job.research ? "json_extract(result,'$.relevance') IS NOT NULL" : "state='matched'";
      const result = this.db.prepare(`INSERT INTO archive_topics(task,id)
        SELECT ?,id FROM topics WHERE job=? AND run=? AND ${filter}`).run(id, job.id, job.run);
      if (!result.changes) throw new ScanError('INPUT', '当前轮次没有可采集的命中主题');
      if (job.run > 1) this.reuse(id);
    });
    return id;
  }

  // 同一搜索任务内只引用已完成的不可变快照。直接指向存放正文的轮次，避免多轮引用成链。
  reuse(id: string, live?: Topic) {
    const candidates = this.db.prepare(`SELECT t.id, t.offset, t.baseline, s.data AS searched,
        old.baseline AS previous, old.offset AS saved, coalesce(old.source_task,old.task) AS source
      FROM archive_topics t JOIN archive_tasks a ON a.id=t.task
      JOIN topics s ON s.job=a.job AND s.run=a.run AND s.id=t.id
      JOIN archive_topics old ON old.id=t.id AND old.task=(
        SELECT b.id FROM archive_tasks b JOIN archive_topics p ON p.task=b.id AND p.id=t.id
        WHERE b.job=a.job AND b.run<a.run AND p.state='completed' ORDER BY b.run DESC LIMIT 1)
      WHERE t.task=? AND t.state='pending' ${live ? 'AND t.id=?' : ''}`).all(id, ...(live ? [live.id] : []));
    const count = this.db.prepare('SELECT count(*) n FROM archive_posts WHERE task=? AND topic=?');
    const conflict = this.db.prepare(`SELECT 1 FROM archive_posts p LEFT JOIN archive_posts old
      ON old.task=? AND old.topic=p.topic AND old.floor=p.floor
      WHERE p.task=? AND p.topic=? AND (old.post IS NULL OR old.data<>p.data) LIMIT 1`);
    const link = this.db.prepare(`UPDATE archive_topics SET state='completed',source_task=?,baseline=?,offset=?,error=NULL
      WHERE task=? AND id=?`);
    for (const row of candidates) {
      const topic: Topic = live ?? JSON.parse(String(row.baseline ?? row.searched));
      const previous: Topic | null = JSON.parse(String(row.previous));
      if (!previous || (!live && !topic.lastPostTime) || !sameTopic(topic, previous) || row.saved !== topic.replyCount + 1) continue;
      if (count.get(row.source!, row.id!)?.n !== row.saved) continue;
      if (row.offset && conflict.get(row.source!, id, row.id!)) continue;
      link.run(row.source!, row.previous!, row.saved!, id, row.id!);
      if (live) return true;
    }
    return false;
  }

  setState(id: string, status: ArchiveState, message: string | null = null) {
    this.db.prepare('UPDATE archive_tasks SET status=?,message=? WHERE id=?').run(status, message, id);
  }

  prepareResume(id: string, retry: boolean) {
    this.transaction(() => {
      if (retry) this.db.prepare("UPDATE archive_topics SET state='pending',error=NULL WHERE task=? AND state='failed'").run(id);
      this.reuse(id);
      this.setState(id, 'running');
    });
  }

  next(id: string, after: number) {
    const row = this.db.prepare(`SELECT id,baseline,offset FROM archive_topics
      WHERE task=? AND state='pending' AND id>? ORDER BY id LIMIT 1`).get(id, after);
    if (row) return { id: Number(row.id), offset: Number(row.offset),
      baseline: row.baseline ? JSON.parse(String(row.baseline)) as Topic : undefined };
  }

  reset(id: string, topic: Topic) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM archive_posts WHERE task=? AND topic=?').run(id, topic.id);
      this.db.prepare('UPDATE archive_topics SET baseline=?,offset=0 WHERE task=? AND id=?')
        .run(JSON.stringify(topic), id, topic.id);
    });
  }

  // 正文和断点必须一起提交。重复楼层、重复 post ID 均回滚整页。
  savePage(id: string, topic: number, rows: { floor: number; postId: number }[]) {
    this.transaction(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO archive_posts VALUES(?,?,?,?,?)');
      for (const row of rows) {
        if (!insert.run(id, topic, row.floor, row.postId, JSON.stringify(row)).changes)
          throw new ScanError('PAGINATION', '检测到重复楼层或帖子 ID');
      }
      this.db.prepare('UPDATE archive_topics SET offset=offset+? WHERE task=? AND id=?').run(rows.length, id, topic);
    });
  }

  finish(id: string, topic: number, error?: string) {
    this.db.prepare('UPDATE archive_topics SET state=?,error=? WHERE task=? AND id=?')
      .run(error === undefined ? 'completed' : 'failed', error ?? null, id, topic);
  }
}
