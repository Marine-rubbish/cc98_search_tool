import { topicUrl } from './site.js';
import type { Store } from './store.js';
import { summaryInputLimit, type createSummarizer, type SummaryFindings, type SummarySource } from './summarizer.js';
import { errorInfo, ScanError, type Job } from './types.js';

interface Evidence extends SummarySource { topicId: number; board: string; text: string }
export interface EmploymentAnswer {
  run: number;
  status: 'generating' | 'ready' | 'failed';
  scanStatus: Job['status'];
  createdAt: string;
  matchedTopics: number;
  discoveredTopics: number;
  readIssues: number;
  evidence: Evidence[];
  findings?: SummaryFindings;
  message?: string;
}

function snapshot(store: Store, job: Job): EmploymentAnswer {
  const matches = store.results(job, 0, 8);
  const counts = store.counts(job);
  const evidence: Evidence[] = [];
  let length = JSON.stringify({ question: job.options.keyword, evidence: [] }).length;
  // 先覆盖不同主题，再补同一主题的其他楼层。
  for (let rank = 0; rank < 4; rank++) {
    for (const match of matches) {
      const floor = match.floors?.[rank];
      if (!floor) continue;
      const item = { id: evidence.length + 1, title: match.title.slice(0, 180), board: match.boardName.slice(0, 80),
        floor: floor.floor, text: floor.snippet };
      const size = JSON.stringify(item).length + 1;
      if (length + size > summaryInputLimit) continue;
      length += size;
      evidence.push({ ...item, topicId: match.topicId, url: topicUrl(job.session.forumBase, match.topicId, floor.floor) });
    }
  }
  return { run: job.run, scanStatus: job.status, status: 'generating', createdAt: new Date().toISOString(),
    matchedTopics: store.employmentMatchCount(job), discoveredTopics: counts.total,
    readIssues: counts.error + job.issues.length, evidence };
}

export class EmploymentAnswers {
  private active = new Map<string, { abort: AbortController; done: Promise<void> }>();

  constructor(private store: Store, private model: ReturnType<typeof createSummarizer>) {}

  start(job: Job, run: number): EmploymentAnswer {
    if (!job.research) throw new ScanError('INPUT', '请选择 AI 问就业任务');
    if (run !== job.run || job.desiredRunning || !['paused', 'partial', 'finished_unverified', 'cancelled'].includes(job.status))
      throw new ScanError('BUSY', '请先暂停搜索，或等待搜索完成后回答');
    const previous = this.store.employmentAnswers(job.id).find(answer => answer.run === run);
    if (previous && previous.status !== 'failed') return previous;
    const answer = previous ?? snapshot(this.store, job);
    delete answer.message;
    if (!answer.evidence.length) {
      answer.status = 'ready';
      answer.findings = { items: [], sources: [], insufficientEvidence: true };
      this.store.saveEmploymentAnswer(job.id, answer);
      return answer;
    }
    if (!this.model.enabled) {
      answer.status = 'failed';
      answer.message = '请配置 DeepSeek API Key 后重试回答';
      this.store.saveEmploymentAnswer(job.id, answer);
      return answer;
    }
    answer.status = 'generating';
    this.store.saveEmploymentAnswer(job.id, answer);
    const abort = new AbortController(), key = `${job.id}/${run}`;
    const done = this.generate(job, answer, abort.signal).finally(() => this.active.delete(key));
    this.active.set(key, { abort, done });
    return answer;
  }

  private async generate(job: Job, answer: EmploymentAnswer, signal: AbortSignal) {
    const evidence = answer.evidence.map(({ id, title, board, floor, text }) => ({ id, title, board, floor, text }));
    const sources = answer.evidence.map(({ id, title, floor, url }) => ({ id, title, floor, url }));
    try {
      const prompt = JSON.stringify({ question: job.options.keyword, evidence });
      answer.findings = await this.model.summarize(prompt, sources, signal, () => {}, 'answer');
      answer.status = 'ready';
    } catch (error) {
      answer.status = 'failed';
      answer.message = signal.aborted ? '回答生成中断，可以使用同一份证据重试。' : errorInfo(error).message;
    }
    this.store.saveEmploymentAnswer(job.id, answer);
  }

  async close() {
    const active = [...this.active.values()];
    for (const entry of active) entry.abort.abort();
    await Promise.all(active.map(entry => entry.done));
  }
}
