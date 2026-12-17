import { visibleText } from './matcher.js';
import { dictionary } from './dictionary.js';
import { queryKey } from './query.js';
import { topicUrl, type Site } from './site.js';
import type { Store } from './store.js';
import { sameTopic } from './topic-verifier.js';
import { errorInfo, ScanError, type DirectoryCursor, type Job, type Match, type Topic } from './types.js';

interface Facet { role: 'subject' | 'detail' | 'location'; terms: string[] }
export interface EmploymentPlan { facets: Facet[]; searches: string[]; note?: string }
export interface EmploymentResearch {
  plan?: EmploymentPlan;
  retryDirectory?: DirectoryCursor;
  native: { index: number; offsets: number[]; previous: Record<number, string>; done: boolean; note?: string };
  elapsedMs: number;
  updatedAt: number;
}
export interface EmploymentFloor { floor: number; postId: number; snippet: string; score: number }
export interface EmploymentProgress {
  from: number; lastFloor: number; subjectSeen: boolean; floors: EmploymentFloor[]; restarted?: boolean;
}

export const planInstruction = '把用户的就业问题改写为 CC98 检索计划，只返回 JSON 对象。'
  + 'facets 是 1–5 个不同概念，每个包含 role 和字符串数组 terms。role 只用英文小写 subject、detail 或 location。'
  + '第一个分组必须是 subject，填写用户关注的公司、岗位或事项。detail 是待遇、职级等具体事项；'
  + 'location 是地区，只起加权作用，可列出省名及相关城市作为线索。terms 放 1–6 个简短表达，保留原词、数字/中文写法，避免单个泛字。'
  + '没有相关词的分组直接省略。searches 是字符串数组，给 2–5 个适合站内主题搜索的短查询，每条用一到两个关键词，含宽窄不同的写法。'
  + '例如事业编岗位等级问题可用事业编、事业单位等主体词，以及专技、十一级、11级等细节。'
  + '只提取检索词，勿预设答案。格式 {"facets":[{"role":"subject","terms":["事业编","事业单位"]}],"searches":["事业编 定级","事业单位"]}。';

function planWords(value: unknown, limit: number, maxLength: number): string[] {
  const unique = new Map<string, string>();
  const entries = typeof value === 'string' ? value.split(/[,，、;；\r\n]+/u) : value;
  if (!Array.isArray(entries)) return [];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const word = entry.normalize('NFC').trim().replace(/\s+/gu, ' ');
    if (word.length > maxLength || !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(word)) continue;
    const key = queryKey(word);
    if (!unique.has(key)) unique.set(key, word);
    if (unique.size === limit) break;
  }
  return [...unique.values()];
}

const questionFillers = new Set('请问 请教 一下 想问 我想 了解 想了解 关于 情况 如何 是否 正常 怎么 怎么样 什么 有没有 最近 的 了 吗 呢 是 在 我 想'.split(' '));
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

/* 模型漏掉主体时，从原问题取词。公司词复用已有词典，别名共用同一个主体分组。 */
function questionFacets(question: string): Facet[] {
  const text = queryKey(question);
  const companies = dictionary.filter(entry => entry.facet === 'company'
    && [entry.keyword, ...entry.aliases].some(name => text.includes(queryKey(name))));
  const names = planWords(companies.flatMap(entry => [entry.keyword, ...entry.aliases]), 6, 40);
  const phrases: string[] = [], words: string[] = [];
  let phrase = '';
  for (const { segment, isWordLike } of segmenter.segment(question)) {
    if ((!isWordLike && !/\p{Extended_Pictographic}/u.test(segment)) || questionFillers.has(segment)
      || names.some(name => queryKey(name).includes(queryKey(segment)))) {
      if (phrase) phrases.push(phrase);
      phrase = '';
      continue;
    }
    phrase += segment;
    words.push(segment);
  }
  if (phrase) phrases.push(phrase);
  // 分词器可能把“开奖”拆成“开”“奖”，短的连续原文优先于单字。
  const terms = planWords([...phrases.filter(word => word.length <= 12), ...words.filter(word => word.length > 1), ...phrases], 6, 40);
  if (!names.length) return terms.length ? [{ role: 'subject', terms }] : [];
  const facets: Facet[] = [{ role: 'subject', terms: names }];
  if (terms.length) facets.push({ role: 'detail', terms });
  return facets;
}

function searchesFromFacets(facets: Facet[]): string[] {
  const subjects = facets.filter(facet => facet.role === 'subject').flatMap(facet => facet.terms);
  const modifiers = facets.filter(facet => facet.role !== 'subject').map(facet => facet.terms[0]!);
  const first = subjects[0]!;
  return planWords([...modifiers.map(word => first + ' ' + word), first,
    ...subjects.slice(1).map(word => modifiers.length ? word + ' ' + modifiers[0] : word), ...subjects], 5, 80);
}

export function parseEmploymentPlan(value: unknown, question = ''): EmploymentPlan {
  const raw = value as { facets?: unknown; searches?: unknown } | null;
  const parsed: Facet[] = [];
  const seenFacets = new Set<string>();
  for (const facet of Array.isArray(raw?.facets) ? raw.facets : []) {
    const role = typeof facet?.role === 'string' ? facet.role.trim().toLowerCase() : undefined;
    if (role !== 'subject' && role !== 'detail' && role !== 'location') continue;
    const terms = planWords(facet.terms, 6, 40);
    const key = JSON.stringify([role, terms.map(word => queryKey(word)).sort()]);
    if (terms.length && !seenFacets.has(key)) {
      seenFacets.add(key);
      parsed.push({ role, terms });
    }
  }
  let note: string | undefined;
  let subject = parsed.find(facet => facet.role === 'subject');
  if (!subject) {
    const [localSubject, detail] = questionFacets(question);
    if (!localSubject) throw new ScanError('SUMMARY_OUTPUT', '检索计划和原问题都缺少可用的主体词，请在问题里写明公司、岗位或具体事项');
    subject = localSubject;
    if (detail && !parsed.some(facet => facet.role === 'detail')) parsed.push(detail);
    note = 'AI 计划缺少可用的主体词，已从原问题补充。';
  }
  const facets = [subject, ...parsed.filter(facet => facet !== subject)].slice(0, 5);
  let searches = planWords(raw?.searches, 5, 80);
  if (!searches.length) {
    searches = searchesFromFacets(facets);
    note ??= 'AI 计划缺少可用的短查询，已用分组中的词组合检索。';
  }
  return { facets, searches, ...(note && { note }) };
}

function relevance(text: string, plan: EmploymentPlan) {
  const comparable = queryKey(text);
  let score = 0, subject = false, detail = false, index = -1;
  for (const facet of plan.facets) {
    const positions = facet.terms.map(term => comparable.indexOf(queryKey(term))).filter(pos => pos >= 0);
    if (!positions.length) continue;
    const first = Math.min(...positions);
    if (index < 0 || first < index) index = first;
    score += facet.role === 'location' ? 4 : 6;
    if (facet.role === 'subject') subject = true;
    if (facet.role === 'detail') detail = true;
  }
  return { score, subject, detail, index };
}

export function titlePriority(topic: Topic, plan: EmploymentPlan) { return relevance(topic.title, plan).score; }

/* 各查询、版面轮流取一页，实际读取楼层与目录补扫可以同时推进。 */
export async function nextNativePage(job: Job, site: Site, store: Store, signal: AbortSignal) {
  const { native, plan } = job.research!;
  if (native.done || !plan) return;
  const index = native.index, total = plan.searches.length * job.boards.length;
  const board = job.boards[index % job.boards.length]!;
  const keyword = plan.searches[Math.floor(index / job.boards.length)]!;
  const from = native.offsets[index] ?? 0;
  try {
    const topics = await site.searchTopics(board.id, keyword, from);
    signal.throwIfAborted();
    const signature = topics.map(topic => topic.id).sort((a, b) => a - b).join(',');
    for (const topic of topics) store.add(job, topic, 24 + titlePriority(topic, plan));
    const repeated = signature !== '' && native.previous[index] === signature;
    if (repeated) native.note = '站内搜索返回重复页，剩余主题由版面目录补查。';
    native.offsets[index] = topics.length === 20 && !repeated ? from + topics.length : -1;
    if (native.offsets[index] === -1) delete native.previous[index];
    else native.previous[index] = signature;
  } catch (error) {
    signal.throwIfAborted();
    const info = errorInfo(error);
    if (info.pause) throw error;
    // 站内检索是候选来源。限流或接口不可用时直接使用同版目录。
    native.note = `站内检索「${keyword}」未能读取（${info.message}），已用版面目录补查。`;
    native.offsets[index] = -1;
    if (info.code !== 'HTTP_404') native.done = true;
  }
  do { native.index = (native.index + 1) % total; }
  while (native.index !== index && native.offsets[native.index] === -1);
  if (native.offsets[native.index] === -1) native.done = true;
}

/* 每核实一页便原子保存片段与下一偏移。长帖先让出队列给相关主题的首屏。 */
export async function readEmploymentPage(job: Job, candidate: Topic, site: Site, store: Store, signal: AbortSignal) {
  const plan = job.research!.plan!;
  const saved = candidate.employmentPage;
  const topic = saved?.from ? candidate : await site.topic(candidate.id);
  signal.throwIfAborted();
  const board = job.boards.find(b => b.id === topic.boardId);
  if (!board) { store.finishTopic(job, topic, 'out_of_scope'); return; }
  const title = relevance(topic.title, plan);
  const page: EmploymentProgress = saved ?? { from: 0, lastFloor: 0, subjectSeen: title.subject, floors: [] };
  page.subjectSeen ||= title.subject;
  const posts = await site.posts(topic.id, page.from);
  signal.throwIfAborted();
  if (!page.from && !posts.length) throw new ScanError('PAGINATION', '主题未返回可读楼层');
  const ids = new Set<number>();
  for (const post of posts) {
    if (ids.has(post.id) || post.floor <= page.lastFloor) throw new ScanError('PAGINATION', '楼层分页未能前进');
    ids.add(post.id);
    page.lastFloor = post.floor;
    if (post.isDeleted) continue;
    if (post.contentType !== undefined && post.contentType !== 0 && post.contentType !== 1)
      throw new ScanError('FORMAT', '该楼层的文本格式尚不支持');
    const text = visibleText(post.content, post.contentType === 1 ? 'markdown' : 'ubb').trim();
    if (!text) continue;
    const hit = relevance(text, plan);
    page.subjectSeen ||= hit.subject;
    // 标题已明确问题时保留有内容的直接答复，即使它省略了主题词。
    if (!hit.subject && !hit.detail && !(title.subject && title.score > 6 && text.length >= 8)) continue;
    const start = Math.max(0, hit.index - 140);
    const snippet = (start ? '…' : '') + text.slice(start, start + 440) + (text.length > start + 440 ? '…' : '');
    const score = hit.score * 2 + title.score + Number(post.floor > 1) - (/[?？]|请问|求问/.test(text) ? 3 : 0);
    page.floors.push({ floor: post.floor, postId: post.id, snippet, score });
  }
  page.floors.sort((a, b) => b.score - a.score || a.floor - b.floor);
  page.floors = page.floors.slice(0, 4);
  page.from = Math.max(page.from + posts.length, page.lastFloor);
  const done = !posts.length || page.from >= topic.replyCount + 1;
  const best = page.subjectSeen ? page.floors[0] : undefined;
  if (best || done) {
    const after = await site.topic(topic.id);
    signal.throwIfAborted();
    if (!sameTopic(topic, after)) {
      // 版本变化时连同旧片段一起撤回，最多从新基线重读一次。
      if (!job.boards.some(board => board.id === after.boardId)) { store.finishTopic(job, after, 'out_of_scope'); return; }
      if (page.restarted) { store.finishTopic(job, after, 'error', undefined, '主题持续变化，可以继续搜索以复查'); return; }
      after.employmentPage = { from: 0, lastFloor: 0, subjectSeen: false, floors: [], restarted: true };
      store.saveEmploymentPage(job, after, 'pending', undefined, titlePriority(after, plan));
      return;
    }
  }
  const match: Match | undefined = best && { topicId: topic.id, boardId: board.id, boardName: board.name, title: topic.title,
    kind: 'post', floor: best.floor, postId: best.postId, snippet: best.snippet,
    url: topicUrl(job.session.forumBase, topic.id, best.floor), relevance: best.score, floors: page.floors };
  const next = { ...topic };
  if (done) delete next.employmentPage;
  else next.employmentPage = page;
  store.saveEmploymentPage(job, next, done ? (match ? 'matched' : 'no_match') : 'pending', match, title.score - 1);
}
