import { topicUrl } from './site.js';
import type { Store } from './store.js';
import { summaryInputLimit, type createSummarizer, type SummaryFindings } from './summarizer.js';
import { candidates, publicEvidence, reviewEvidence, type Evidence, type ReviewStats } from './evidence-reviewer.js';
import { conflictsWithCohort, type ResearchScope } from './research-constraints.js';
import { defaultModels, errorInfo, ScanError, type Job, type Match } from './types.js';

export interface EmploymentAnswer {
  run: number;
  status: 'generating' | 'ready' | 'failed';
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
  const matches = store.results(job, 0, scope ? 200 : 8);
  const counts = store.counts(job);
  const evidence: Evidence[] = [];
  let length = JSON.stringify({ question: job.options.keyword, evidence: [] }).length;
  function append(rows: Match[], rank: number) {
    for (const match of rows) {
      const floor = match.floors?.[rank];
      if (!floor) continue;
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
  if (scope && counts.candidate && evidence.length < 12) append(store.candidates(job, 0, 12 - evidence.length), 0);
  return { run: job.run, scanStatus: job.status, status: 'generating', createdAt: new Date().toISOString(),
    matchedTopics: store.employmentMatchCount(job), discoveredTopics: counts.total,
    readIssues: counts.error + job.issues.length, evidence: scope ? candidates(evidence, scope) : evidence };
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
    const scope = job.research?.plan?.scope;
    try {
      if (scope && !answer.reviewed) {
        answer.evidence = await reviewEvidence(this.store, this.model, job, scope, answer.evidence, signal, stats => {
          answer.review = stats;
          this.store.saveEmploymentAnswer(job.id, answer);
        });
        answer.reviewed = true;
        this.store.saveEmploymentAnswer(job.id, answer);
      }
      if (!answer.evidence.length) {
        answer.findings = { items: [], sources: [], insufficientEvidence: true };
      } else {
        const sources = answer.evidence.map(({ id, title, floor, url }) => ({ id, title, floor, url }));
        const prompt = JSON.stringify({ question: job.options.keyword, scope, evidence: answer.evidence.map(publicEvidence) });
        const setting = job.options.models?.answer ?? defaultModels.answer;
        const complex = !!scope && (scope.groups.length > 1 || scope.requirements.length >= 3 || scope.dimensions.length >= 3);
        answer.thinking = setting.thinking === 'auto' ? complex : setting.thinking === 'enabled';
        answer.findings = await this.model.summarize(prompt, sources, signal, () => {}, 'answer', answer.thinking, setting.model);
        if (scope) validateAnswer(answer.findings, answer.evidence, scope);
      }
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
