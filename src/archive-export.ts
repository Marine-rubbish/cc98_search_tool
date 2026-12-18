import type { ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { archiveStatus } from './archive-store.js';
import { topicUrl } from './site.js';
import { ScanError, type Job, type Topic } from './types.js';

// 独立 WAL 读事务固定导出时刻，后台写入不会改变导出统计或混入后续页。
export async function exportArchive(path: string, id: string, format: string, res: ServerResponse) {
  if (format !== 'json' && format !== 'jsonl') throw new ScanError('INPUT', '请选择 JSON 或 JSONL');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const task = archiveStatus(db, id);
    const job = JSON.parse(String(db.prepare('SELECT data FROM jobs WHERE id=?').get(task.jobId)!.data)) as Job;
    const metadata = { schemaVersion: 1, source: 'CC98', query: job.options.keyword, jobId: job.id, run: task.run,
      createdAt: task.createdAt, exportedAt: new Date().toISOString(), status: task.status,
      totalTopics: task.total, completedTopics: task.completed, failedTopics: task.failed,
      totalPosts: task.posts, reusedTopics: task.reused, complete: task.status === 'completed' };
    res.setHeader('Content-Disposition', `attachment; filename="cc98-full-${id}.${format}"`);
    res.setHeader('Content-Type', format === 'json' ? 'application/json; charset=utf-8' : 'application/x-ndjson; charset=utf-8');
    const source = chunks(db, id, job, metadata, format === 'jsonl');
    await pipeline(Readable.from(buffers(source), { objectMode: false }), res);
  } finally { db.close(); }
}

function* buffers(parts: Iterable<string>) {
  let batch = '';
  for (const part of parts) {
    batch += part;
    if (batch.length >= 32768) {
      yield Buffer.from(batch);
      batch = '';
    }
  }
  if (batch) yield Buffer.from(batch);
}

function* chunks(db: DatabaseSync, id: string, job: Job, metadata: object, lines: boolean) {
  if (!lines) yield `{"metadata":${JSON.stringify(metadata)},"topics":[`;
  const topics = db.prepare(`SELECT t.*, coalesce(t.source_task,t.task) AS postTask, json_extract(p.data,'$.createdAt') createdAt
    FROM archive_topics t LEFT JOIN archive_posts p ON p.task=coalesce(t.source_task,t.task) AND p.topic=t.id AND p.floor=1
    WHERE t.task=? ORDER BY t.id`);
  const posts = db.prepare('SELECT data FROM archive_posts WHERE task=? AND topic=? ORDER BY floor');
  let separator = '';
  for (const row of topics.iterate(id)) {
    const topicId = Number(row.id);
    const topic = JSON.parse(String(row.baseline)) as Topic | null;
    const header = { topicId, boardId: topic?.boardId, boardName: job.boards.find(b => b.id === topic?.boardId)?.name,
      title: topic?.title, url: topicUrl(job.session.forumBase, topicId), replyCount: topic?.replyCount,
      createdAt: row.createdAt, lastPostTime: topic?.lastPostTime, crawlStatus: row.state, error: row.error };
    if (!lines) yield separator + JSON.stringify(header).slice(0, -1) + ',"posts":[';
    let comma = '';
    for (const post of posts.iterate(String(row.postTask), topicId)) {
      if (lines) {
        const { url, createdAt, ...fields } = header;
        yield JSON.stringify({ ...fields, topicUrl: url, topicCreatedAt: createdAt, ...JSON.parse(String(post.data)) }) + '\n';
      } else {
        yield comma + String(post.data);
        comma = ',';
      }
    }
    if (!lines) yield ']}';
    separator = ',';
  }
  if (lines) return;
  yield '],"failures":[';
  separator = '';
  for (const row of db.prepare("SELECT id AS topicId,error FROM archive_topics WHERE task=? AND state='failed'").iterate(id)) {
    yield separator + JSON.stringify(row);
    separator = ',';
  }
  yield ']}';
}
