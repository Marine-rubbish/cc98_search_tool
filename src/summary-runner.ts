import { createHash } from 'node:crypto';
import type { Store } from './store.js';
import { limitJsonText, summaryBatchSize, summaryInputLimit, summaryQuery, summaryStatuses, type createSummarizer, type SummaryFindings,
  type SummaryItem, type SummarySource, type SummaryUsage } from './summarizer.js';
import { errorInfo, ScanError, type Job } from './types.js';

interface TopicOutcome { topicId: number; failedPages: number; outcome: 'included' | 'empty' | 'failed' }

export interface SummaryReport {
  job: Job;
  topicIds: number[];
  status: 'running' | 'paused' | 'completed';
  processed: number;
  included: number;
  empty: number;
  failed: number;
  usedFloors: number;
  readFailures: number;
  batches: number;
  droppedItems?: number;
  usage?: SummaryUsage;
  inFlight?: { step: string; inputHash: string };
  mergePlanVersion?: 2;
  message?: string;
}

export interface SummaryStep {
  result: SummaryFindings;
  outcomes?: TopicOutcome[];
  inputHash?: string;
}

/* 将多个批次的引用映射到同一组编号。 */
function combine(findings: SummaryFindings[]): SummaryFindings {
  const sources: SummarySource[] = [];
  const items: SummaryItem[] = [];
  const byUrl = new Map<string, number>();
  for (const batch of findings) {
    const ids = new Map<number, number>();
    for (const source of batch.sources) {
      let id = byUrl.get(source.url);
      if (id === undefined) {
        id = sources.length + 1;
        byUrl.set(source.url, id);
        sources.push({ ...source, id });
      }
      ids.set(source.id, id);
    }
    items.push(...batch.items.map(item => ({ ...item, sourceIds: item.sourceIds.map(id => ids.get(id)!) })));
  }
  return { items, sources, insufficientEvidence: !items.length || findings.every(batch => batch.insufficientEvidence) };
}

function addUsage(total: SummaryUsage | undefined, usage: SummaryUsage | undefined) {
  if (!usage) return total;
  return { cacheHit: (total?.cacheHit ?? 0) + usage.cacheHit, cacheMiss: (total?.cacheMiss ?? 0) + usage.cacheMiss,
    output: (total?.output ?? 0) + usage.output };
}

const legacyMergeSize = 12;
const noFindings: SummaryFindings = { items: [], sources: [], insufficientEvidence: true };

function packFindings(query: string, items: SummaryItem[]): SummaryItem[][] {
  const unique = new Map<string, SummaryItem>();
  for (const { heading, text, sourceIds } of items) {
    const cleanHeading = heading?.replace(/\s+/g, ' ').trim();
    const cleanText = text.replace(/\s+/g, ' ').trim();
    const key = JSON.stringify([cleanHeading, cleanText]);
    const existing = unique.get(key);
    if (existing) existing.sourceIds = [...new Set([...existing.sourceIds, ...sourceIds])].slice(0, 3);
    else unique.set(key, { heading: cleanHeading, text: cleanText, sourceIds: sourceIds.slice(0, 3) });
  }
  const baseLength = JSON.stringify({ query, findings: [] }).length;
  // 每组至少能装下 12 条发现，每次归并最多返回 8 条，因此层数会收敛。
  const rowBudget = Math.floor((summaryInputLimit - baseLength) / 12) - 1;
  const groups: SummaryItem[][] = [];
  let group: SummaryItem[] = [], length = baseLength;
  for (const item of unique.values()) {
    const heading = item.heading ? limitJsonText(item.heading, 64) : undefined;
    const row = { ...item, heading };
    const overhead = JSON.stringify({ ...row, text: '' }).length - 2;
    row.text = limitJsonText(row.text, rowBudget - overhead);
    const size = JSON.stringify(row).length;
    if (group.length === 32 || length + size + Number(group.length > 0) > summaryInputLimit) {
      groups.push(group);
      group = [];
      length = baseLength;
    }
    length += size + Number(group.length > 0);
    group.push(row);
  }
  if (group.length) groups.push(group);
  return groups;
}

export class SummaryRunner {
  private active?: { report: SummaryReport; abort: AbortController; done: Promise<void> };
  private closing = false;

  constructor(private store: Store, private summarizer: Omit<ReturnType<typeof createSummarizer>, 'review'>) {}

  status(jobId: string, run: number) {
    const report = this.store.summaryReport(jobId, run);
    if (!report) return null;
    const { status, processed, included, empty, failed, usedFloors, readFailures, batches, usage, message, droppedItems } = report;
    return { run, status, total: report.topicIds.length, processed, included, empty, failed, usedFloors,
      readFailures, batches, usage, message, droppedItems, needsRetry: !!report.inFlight };
  }

  result(jobId: string, run: number) {
    const report = this.store.summaryReport(jobId, run);
    if (!report || report.status !== 'completed') throw new ScanError('NOT_FOUND', '全量报告尚未完成');
    const batches = this.store.summaryBatches(report.job);
    const detailed = combine(batches.map(batch => batch.result));
    const short = this.store.summaryStep(report.job, 'final')?.result ?? noFindings;
    const coverage = { totalMatchedTopics: report.topicIds.length, usedTopics: report.included, usedFloors: report.usedFloors,
      readFailures: report.readFailures, failed: report.failed, empty: report.empty, droppedItems: report.droppedItems,
      scanStatus: report.job.status, partial: report.job.status !== 'finished_unverified' || report.included < report.topicIds.length };
    return { run, summary: { ...short, coverage, usage: report.usage }, detailed: { ...detailed, coverage },
      failures: batches.flatMap(batch => batch.outcomes?.filter(row => row.outcome !== 'included' || row.failedPages) ?? []) };
  }

  start(job: Job, run: number, retry: boolean) {
    if (this.closing) throw new ScanError('SUMMARY_DISABLED', '本地服务正在关闭');
    let report = this.store.summaryReport(job.id, run);
    if (report?.status === 'completed') return this.status(job.id, run);
    if (this.active) {
      if (this.active.report.job.id === job.id && this.active.report.job.run === run) return this.status(job.id, run);
      throw new ScanError('BUSY', '已有全量摘要正在生成，请稍后重试');
    }
    if (!this.summarizer.enabled) throw new ScanError('SUMMARY_DISABLED', '请先配置 DeepSeek API Key');
    if (!report) {
      if (job.run !== run || !summaryStatuses.has(job.status))
        throw new ScanError('BUSY', '任务轮次已更新或仍在扫描，请刷新结果后再生成摘要');
      const topicIds = this.store.summaryTopicIds(job);
      if (!topicIds.length) throw new ScanError('SUMMARY_NO_EVIDENCE', '当前轮次没有命中主题');
      report = { job, topicIds, status: 'running', mergePlanVersion: 2, processed: 0, included: 0, empty: 0, failed: 0,
        usedFloors: 0, readFailures: 0, batches: 0 };
    }
    if (report.inFlight && !retry)
      throw new ScanError('BUSY', '上次模型请求的结果未确认，请确认是否重试这一批');
    if (report.processed < report.topicIds.length) this.summarizer.checkSession(report.job);
    report.status = 'running';
    delete report.message;
    this.store.saveSummaryReport(report);
    const abort = new AbortController();
    const activeReport = report;
    const done = Promise.resolve().then(() => this.run(activeReport, abort.signal)).finally(() => { this.active = undefined; });
    this.active = { report, abort, done };
    return this.status(job.id, run);
  }

  async pause(jobId: string, run: number) {
    if (this.active?.report.job.id === jobId && this.active.report.job.run === run) {
      this.active.abort.abort(new ScanError('SUMMARY_PAUSED', '全量摘要已暂停'));
      await this.active.done;
    }
    return this.status(jobId, run);
  }

  async close() {
    this.closing = true;
    if (!this.active) return;
    this.active.abort.abort(new ScanError('SUMMARY_PAUSED', '本地服务已停止，可以继续生成'));
    await this.active.done;
  }

  private markRequest(report: SummaryReport, step: string, prompt: string) {
    report.inFlight = { step, inputHash: createHash('sha256').update(prompt).digest('hex') };
    this.store.saveSummaryReport(report);
  }

  private commit(report: SummaryReport, step: string, data: SummaryStep, changes: Partial<SummaryReport> = {}) {
    const updated = { ...report, ...changes, inFlight: undefined, usage: addUsage(report.usage, data.result.usage),
      droppedItems: (report.droppedItems ?? 0) + (data.result.droppedItems ?? 0) };
    this.store.commitSummaryStep(updated, step, { ...data, inputHash: report.inFlight?.inputHash });
    Object.assign(report, updated);
  }

  private async run(report: SummaryReport, signal: AbortSignal) {
    try {
      const { job, topicIds } = report;
      while (report.processed < topicIds.length) {
        signal.throwIfAborted();
        const ids = topicIds.slice(report.processed, report.processed + summaryBatchSize);
        const matches = this.store.summaryMatches(job, ids);
        if (matches.length !== ids.length) throw new ScanError('SUMMARY_SOURCE_CHANGED', '本轮的命中记录已变化，暂时无法继续');
        const step = `batch/${report.processed}`;
        const { result, outcomes, usedFloors } = await this.summarizer.extract(job, matches, signal,
          prompt => this.markRequest(report, step, prompt));
        this.commit(report, step, { result, outcomes }, {
          processed: report.processed + outcomes.length,
          included: report.included + outcomes.filter(row => row.outcome === 'included').length,
          empty: report.empty + outcomes.filter(row => row.outcome === 'empty').length,
          failed: report.failed + outcomes.filter(row => row.outcome === 'failed').length,
          usedFloors: report.usedFloors + usedFloors,
          readFailures: report.readFailures + outcomes.reduce((sum, row) => sum + row.failedPages, 0),
          batches: report.batches + 1,
        });
      }

      const batches = this.store.summaryBatches(job);
      let combined = combine(batches.map(batch => batch.result));
      const packed = report.mergePlanVersion === 2;
      const query = summaryQuery(job);
      for (let level = 0; combined.items.length; level++) {
        const groups = packed ? packFindings(query, combined.items)
          : Array.from({ length: Math.ceil(combined.items.length / legacyMergeSize) },
            (_, index) => combined.items.slice(index * legacyMergeSize, (index + 1) * legacyMergeSize));
        if (groups.length === 1) {
          await this.merge(report, combined, groups[0]!, 'final', signal);
          break;
        }
        const next: SummaryFindings[] = [];
        for (const [index, items] of groups.entries()) {
          if (items.length <= (packed ? 8 : 5)) { next.push({ ...combined, items }); continue; }
          const step = `merge/${level}/${packed ? index : index * legacyMergeSize}`;
          next.push(await this.merge(report, combined, items, step, signal));
        }
        combined = combine(next);
      }
      signal.throwIfAborted();
      report.status = 'completed';
      this.store.saveSummaryReport(report);
    } catch (error) {
      report.status = 'paused';
      report.message = errorInfo(error).message;
      this.store.saveSummaryReport(report);
    }
  }

  private async merge(report: SummaryReport, combined: SummaryFindings, items: SummaryItem[], step: string, signal: AbortSignal) {
    const cached = this.store.summaryStep(report.job, step);
    if (cached) return cached.result;
    const ids = new Set(items.flatMap(item => item.sourceIds));
    const sources = combined.sources.filter(source => ids.has(source.id));
    const remap = new Map(sources.map((source, index) => [source.id, index + 1]));
    const packed = report.mergePlanVersion === 2;
    const input = { query: summaryQuery(report.job), findings: items.map(item => ({
      heading: packed ? item.heading : undefined, text: packed ? item.text : '', sourceIds: item.sourceIds.map(id => remap.get(id)),
    })) };
    if (!packed) {
      const textBudget = 2 + Math.floor((summaryInputLimit - JSON.stringify(input).length) / items.length);
      for (const [index, item] of items.entries()) {
        input.findings[index]!.text = limitJsonText(item.text.replace(/\s+/g, ' '), textBudget);
      }
    }
    const result = await this.summarizer.summarize(JSON.stringify(input),
      sources.map(source => ({ ...source, id: remap.get(source.id)! })), signal,
      prompt => this.markRequest(report, step, prompt), packed && step !== 'final' ? 'merge' : 'short');
    this.commit(report, step, { result });
    return result;
  }
}
