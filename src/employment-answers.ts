import { topicUrl } from './site.js';
import type { Store } from './store.js';
import { summaryInputLimit, type createSummarizer, type SummaryFindings } from './summarizer.js';
import { candidates, publicEvidence, reviewEvidence, type Evidence, type ReviewStats } from './evidence-reviewer.js';
import { conflictsWithCohort, type ResearchScope } from './research-constraints.js';
import { defaultModels, errorInfo, ScanError, type Job, type Match } from './types.js';

export interface EmploymentAnswer {
  run: number;
  status: 'generating' | 'ready' | 'failed' | 'paused';
  cachedOnly?: boolean;
  stage?: string;
  scanStatus: Job['status'];
  createdAt: string;
  matchedTopics: number;
  discoveredTopics: number;
  readIssues: number;
  evidence: Evidence[];
  review?: ReviewStats;
  reviewed?: boolean;
  thinking?: boolean;
  findings?: SummaryFindings;
  message?: string;
}

function snapshot(store: Store, job: Job): EmploymentAnswer {
  const scope = job.research?.plan?.scope;
  const policy = job.options.review ?? { mode: 'quick' };
  const limit = policy.mode === 'quick' ? 48 : policy.limit ?? Number.MAX_SAFE_INTEGER;
  const matches = store.results(job, 0, scope ? -1 : 8);
  const counts = store.counts(job);
  const evidence: Evidence[] = [];
  const seen = new Set<string>();
  let length = JSON.stringify({ question: job.options.keyword, evidence: [] }).length;
  function append(rows: Match[], rank: number) {
    for (const match of rows) {
      const floor = match.floors?.[rank];
      if (!floor) continue;
      const key = match.topicId + '/' + floor.snippet.trim().replace(/\s+/g, ' ');
      if (seen.has(key)) continue;
      seen.add(key);
      const item = { id: evidence.length + 1, title: match.title.slice(0, 180), board: match.boardName.slice(0, 80),
        floor: floor.floor, text: floor.snippet, createdAt: floor.createdAt, topicCreatedAt: floor.topicCreatedAt };
      const size = JSON.stringify(item).length + 1;
      if (!scope && length + size > summaryInputLimit) continue;
      length += size;
      evidence.push({ ...item, topicId: match.topicId, url: topicUrl(job.session.forumBase, match.topicId, floor.floor) });
    }
  }
  // 先覆盖不同主题，再补同一主题的其他楼层。主结果不足一批才从候选各取一条。
  for (let rank = 0; rank < (scope ? 8 : 4); rank++) append(matches, rank);
  if (scope && counts.candidate && policy.mode === 'full') {
    const extra = store.candidates(job, 0, -1);
    for (let rank = 0; rank < 8; rank++) append(extra, rank);
  } else if (scope && counts.candidate && evidence.length < 12) append(store.candidates(job, 0, 12 - evidence.length), 0);
  return { run: job.run, scanStatus: job.status, status: 'generating', createdAt: new Date().toISOString(),
    matchedTopics: store.employmentMatchCount(job), discoveredTopics: counts.total,
    readIssues: counts.error + job.issues.length, evidence: scope ? candidates(evidence, scope, limit) : evidence };
}

function validateAnswer(findings: SummaryFindings, evidence: Evidence[], scope: ResearchScope) {
  const covered = new Set<string>();
  const items = findings.items.filter(item => {
    if (conflictsWithCohort(item.text, scope.cohort)) return false;
    if (!scope.groups.length) return true;
    const group = evidence[item.sourceIds[0]! - 1]?.group;
    if (!group || item.sourceIds.some(id => evidence[id - 1]?.group !== group)) return false;
    item.heading = group;
    covered.add(group);
    return true;
  });
  if (items.length !== findings.items.length || scope.groups.some(group => !covered.has(group)))
    findings.insufficientEvidence = true;
  const cited = new Set(items.flatMap(item => item.sourceIds));
  findings.sources = findings.sources.filter(source => cited.has(source.id));
  findings.items = items.sort((a, b) => scope.groups.indexOf(a.heading!) - scope.groups.indexOf(b.heading!));
}

// 每层模型只看本批局部编号，引用始终回溯到审核通过的原始楼层。
async function compose(model: ReturnType<typeof createSummarizer>, job: Job, answer: EmploymentAnswer,
  signal: AbortSignal, progress: (stage: string) => void): Promise<SummaryFindings> {
  const scope = job.research?.plan?.scope;
  const setting = job.options.models?.answer ?? defaultModels.answer;
  const complex = !!scope && (scope.groups.length > 1 || scope.requirements.length >= 3 || scope.dimensions.length >= 3);
  answer.thinking = setting.thinking === 'auto' ? complex : setting.thinking === 'enabled';
  type Row = { data: Partial<ReturnType<typeof publicEvidence>>; refs: number[] };
  let rows: Row[] = answer.evidence.map(row => ({ data: publicEvidence(row), refs: [row.id] }));
  const prompt = (batch: Row[]) => JSON.stringify({ question: job.options.keyword, scope,
    evidence: batch.map(({ data }, i) => ({ ...data, id: i + 1 })) });
  const sources = answer.evidence.map(({ id, title, floor, url }) => ({ id, title, floor, url }));
  let layer = 0;
  while (rows.length) {
    const batches: Row[][] = [];
    let batch: Row[] = [];
    for (const row of rows) {
      if (batch.length && (batch.length >= 20 || prompt([...batch, row]).length > summaryInputLimit)) {
        batches.push(batch);
        batch = [];
      }
      batch.push(row);
    }
    batches.push(batch);
    const final = batches.length === 1;
    const next: Row[] = [];
    layer++;
    for (const [index, part] of batches.entries()) {
      signal.throwIfAborted();
      progress(final ? '正在生成最终回答' : `第 ${layer} 层汇总 · ${index + 1} / ${batches.length} 批`);
      const local = part.map((row, i) => ({ ...sources[row.refs[0]! - 1]!, id: i + 1 }));
      const result = await model.summarize(prompt(part), local, signal, () => {}, final ? 'answer' : 'digest',
        answer.thinking, setting.model);
      for (const item of result.items) {
        item.sourceIds = [...new Set(item.sourceIds.flatMap(id => part[id - 1]!.refs))];
      }
      if (scope) validateAnswer(result, answer.evidence, scope);
      if (final) {
        const cited = new Set(result.items.flatMap(item => item.sourceIds));
        result.sources = sources.filter(source => cited.has(source.id));
        return result;
      }
      for (const item of result.items) next.push({ data: { text: item.text, group: item.heading }, refs: item.sourceIds });
    }
    if (next.length >= rows.length) throw new ScanError('SUMMARY_OUTPUT', '材料未能压缩，请重试回答');
    rows = next;
  }
  return { items: [], sources: [], insufficientEvidence: true };
}

export class EmploymentAnswers {
  private active = new Map<string, { abort: AbortController; done: Promise<void> }>();

  constructor(private store: Store, private model: ReturnType<typeof createSummarizer>) {}

  async control(job: Job, run: number, action: unknown) {
    if (action === undefined || action === 'resume') return this.start(job, run);
    if (action !== 'pause' && action !== 'finish') throw new ScanError('INPUT', '未知的审核操作');
    const current = this.store.employmentAnswers(job.id).find(a => a.run === run);
    if (job.run !== run || !current?.review || current.reviewed || current.status === 'ready')
      throw new ScanError('BUSY', '当前没有可操作的审核任务');
    const active = this.active.get(job.id + '/' + run);
    active?.abort.abort('pause');
    await active?.done;
    if (action === 'finish') return this.start(this.store.get(job.id), run, true);
    return this.store.employmentAnswers(job.id).find(a => a.run === run)!;
  }

  start(job: Job, run: number, cachedOnly = false): EmploymentAnswer {
    if (!job.research) throw new ScanError('INPUT', '请选择 AI 问就业任务');
    if (run !== job.run || job.desiredRunning || !['paused', 'partial', 'finished_unverified', 'cancelled'].includes(job.status))
      throw new ScanError('BUSY', '请先暂停搜索，或等待搜索完成后回答');
    const previous = this.store.employmentAnswers(job.id).find(answer => answer.run === run);
    if (previous && previous.status !== 'failed' && previous.status !== 'paused') return previous;
    const answer = previous ?? snapshot(this.store, job);
    delete answer.stage;
    if (previous?.review && !previous.evidence.length) {
      if (previous.reviewed) {
        answer.cachedOnly = true;
        answer.reviewed = false;
      }
      answer.evidence = snapshot(this.store, job).evidence;
    }
    if (cachedOnly) answer.cachedOnly = true;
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
    const abort = new AbortController(), key = `${job.id}/${run}`;
    const done = this.generate(job, answer, abort.signal).finally(() => this.active.delete(key));
    this.active.set(key, { abort, done });
    return answer;
  }

  private async generate(job: Job, answer: EmploymentAnswer, signal: AbortSignal) {
    const scope = job.research?.plan?.scope;
    try {
      if (scope && !answer.reviewed) {
        const rows = answer.evidence;
        // 轮次内搜索结果固定，进度只存计数，重试时从该轮记录重建队列。
        answer.evidence = [];
        answer.evidence = await reviewEvidence(this.store, this.model, job, scope, rows, signal, stats => {
          answer.review = stats;
          this.store.saveEmploymentAnswer(job.id, answer);
        }, answer.cachedOnly);
        answer.reviewed = true;
        this.store.saveEmploymentAnswer(job.id, answer);
      }
      if (!answer.evidence.length) {
        answer.findings = { items: [], sources: [], insufficientEvidence: true };
      } else {
        answer.findings = await compose(this.model, job, answer, signal, stage => {
          answer.stage = stage;
          // 进度更新不反复写入整份证据。中断后根据缓存恢复本轮已通过的片段。
          this.store.saveEmploymentAnswer(job.id, answer.reviewed ? { ...answer, evidence: [] } : answer);
        });
      }
      answer.status = 'ready';
    } catch (error) {
      answer.status = signal.aborted && !answer.reviewed && answer.review ? 'paused' : 'failed';
      answer.message = answer.status === 'paused' ? '审核已暂停，已完成的审核可复用。'
        : signal.aborted ? '回答生成中断，可以使用同一份证据重试。' : errorInfo(error).message;
    }
    this.store.saveEmploymentAnswer(job.id, answer);
  }

  async close() {
    const active = [...this.active.values()];
    for (const entry of active) entry.abort.abort();
    await Promise.all(active.map(entry => entry.done));
  }
}
