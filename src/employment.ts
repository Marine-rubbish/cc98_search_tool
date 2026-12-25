import { visibleText } from './matcher.js';
import { dictionary } from './dictionary.js';
import { queryKey } from './query.js';
import { topicUrl, type Site } from './site.js';
import type { Store } from './store.js';
import { sameTopic } from './topic-verifier.js';
import { forumDay, groupHint, researchScope, scopeInstruction, type ResearchScope } from './research-constraints.js';
import { errorInfo, ScanError, type DirectoryCursor, type Job, type Match, type Topic } from './types.js';

interface Facet { role: 'subject' | 'detail' | 'location'; terms: string[] }
export interface EmploymentPlan { facets: Facet[]; searches: string[]; note?: string; scope?: ResearchScope; grouped?: true }
export interface EmploymentResearch {
  plan?: EmploymentPlan;
  excludedByDate?: number;
  retryDirectory?: DirectoryCursor;
  native: { index: number; offsets: number[]; previous: Record<number, string>; done: boolean; note?: string };
  elapsedMs: number;
  updatedAt: number;
}
export interface EmploymentFloor {
  floor: number; postId: number; snippet: string; score: number; supplemental?: boolean;
  createdAt?: string; topicCreatedAt?: string;
}
export interface EmploymentProgress {
  from: number; lastFloor: number; floors: EmploymentFloor[]; restarted?: boolean;
}

export const planInstruction = '把用户的就业问题改写为 CC98 检索计划，只返回 JSON 对象。'
  + 'facets 是 1–5 个不同概念，每个包含 role 和字符串数组 terms。role 只用英文小写 subject、detail 或 location。'
  + '第一个分组必须是 subject，填写用户关注的公司、岗位或事项。detail 是待遇、职级等具体事项；'
  + '同组词任选其一，不同 subject 组必须同时满足。对比多家公司放同一组，同时拿到多家 offer 才分组。'
  + '指定公司时 subject 只放公司名和别称，问题中的事项原词必须放在 detail。多个分析维度命中任一即可。'
  + '例如苹果面试，subject 为苹果、Apple，detail 为面试、面经、一面、二面。禁止把面经作为公司别称。'
  + 'location 是地区，实际工作地区限制必须写入 scope.requirements。terms 放 1–6 个简短表达，保留原词、数字/中文写法，避免单个泛字。'
  + '没有相关词的分组直接省略。searches 是字符串数组，给 2–5 个适合站内主题搜索的短查询，每条用一到两个关键词，含宽窄不同的写法。'
  + '例如事业编岗位等级问题可用事业编、事业单位等主体词，以及专技、十一级、11级等细节。'
  + '勿预设答案。'
  + scopeInstruction;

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
function companiesIn(question: string) {
  const text = queryKey(question);
  return dictionary.filter(entry => entry.facet === 'company'
    && [entry.keyword, ...entry.aliases].some(name => text.includes(queryKey(name))));
}

function questionFacets(question: string): Facet[] {
  const companies = companiesIn(question);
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

// 即使模型把“面经”放在公司别称中，也不能让泛词独立满足主体条件。
function normalizeFacets(input: Facet[], question: string): Facet[] {
  const companies = companiesIn(question);
  const subjects = input.filter(f => f.role === 'subject');
  const rest = input.filter(f => f.role !== 'subject');
  const interview = /面试|面经|技术面|一面|二面|三面|终面|HR面/i;
  const interviewTerms = ['面试', '面经', '技术面', '一面', '二面', '三面', '终面', 'HR面'];
  if (companies.length && !/排除|不看|除了|不要|以外|不限公司/.test(question)) {
    const groups = companies.map(c => [c.keyword, ...c.aliases]);
    const together = /同时.{0,6}(?:拿|获|收到|入职|满足)|都拿到|双offer/i.test(question);
    const names = together ? groups : [groups.flat()];
    const activity = /面试|面经|笔试|技术面|薪资|工资|待遇|开奖|年包|工作强度|加班|offer/i;
    const extra = subjects.flatMap(f => f.terms).filter(t => !companiesIn(t).length);
    // 词典不覆盖所有公司。比较时保留问题中明确写出的其他对象。
    if (/和|与|、|或|对比|比较|vs/i.test(question)) {
      for (const term of extra) {
        if (term.length < 2 || activity.test(term) || interview.test(term) || !queryKey(question).includes(queryKey(term))) continue;
        if (together) names.push([term]);
        else names[0]!.push(term);
      }
    }
    const details = [...rest.filter(f => f.role === 'detail').flatMap(f => f.terms), ...extra.filter(t => activity.test(t))];
    const terms = planWords([...(interview.test(question) ? interviewTerms : []),
      ...details.filter(t => !(/笔试/.test(t) && interview.test(question) && !/笔试/.test(question)))], 24, 40);
    return [...names.map(terms => ({ role: 'subject' as const, terms })),
      ...rest.filter(f => f.role === 'location'), ...(terms.length ? [{ role: 'detail' as const, terms }] : [])];
  }
  if (interview.test(question)) {
    for (const subject of subjects) {
      const names = subject.terms.filter(t => !interview.test(t));
      if (names.length && names.length < subject.terms.length) {
        subject.terms = names;
        rest.push({ role: 'detail', terms: interviewTerms });
      }
    }
  }
  return [...subjects, ...rest];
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
  const facets = normalizeFacets([subject, ...parsed.filter(facet => facet !== subject)].slice(0, 5), question);
  let searches = planWords(raw?.searches, 5, 80);
  if (!searches.length) {
    searches = searchesFromFacets(facets);
    note ??= 'AI 计划缺少可用的短查询，已用分组中的词组合检索。';
  }
  const scope = question ? researchScope(question, (value as { scope?: unknown } | null)?.scope ?? value) : undefined;
  if (scope?.groups.length && /公务员/.test(question)) {
    const terms = ['省直', '市直', '县直', '乡镇'].filter(term => scope.groups.some(group => groupHint(term, group)));
    if (terms.length) {
      const subject = facets[0]!;
      subject.terms = planWords([...subject.terms, ...terms], 10, 40);
      const detail = facets.find(facet => facet.role === 'detail')?.terms[0];
      const missing = terms.filter(term => !searches.some(search => search.includes(term)));
      searches = planWords([...searches, ...missing.map(term => detail ? term + ' ' + detail : term)], 9, 80);
    }
  }
  return { facets, searches, grouped: true, ...(note && { note }), ...(scope && { scope }) };
}

function relevance(text: string, plan: EmploymentPlan) {
  const comparable = queryKey(text);
  const matched = new Set<Facet>();
  let score = 0;
  for (const facet of plan.facets) {
    if (!facet.terms.some(term => comparable.includes(queryKey(term)))) continue;
    score += facet.role === 'location' ? 4 : 6;
    matched.add(facet);
  }
  return { score, matched };
}

const policyTitle = /版规|板规|版务公告|板务公告|发帖规范|发帖须知/;

// 只合并同一片段与明确的标题。其他楼层出现过的主体不能传递到本楼。
function floorContext(plan: EmploymentPlan, title: ReturnType<typeof relevance>) {
  const subjects = plan.facets.filter(f => f.role === 'subject');
  const locations = plan.facets.filter(f => f.role === 'location');
  const details = plan.facets.filter(f => f.role === 'detail');
  const named = subjects.some(f => title.matched.has(f));
  const target = companiesIn(subjects.flatMap(f => f.terms).join(' '));
  return { plan, title, subjects, locations, details, named, target };
}

function matchFloor(text: string, context: ReturnType<typeof floorContext>, classified: boolean, first: boolean) {
  const { plan, title, subjects, locations, details, named, target } = context;
  let best: { score: number; snippet: string; supplemental: boolean } | undefined;
  // 长楼层用重叠窗口，避免远隔多个段落的词共同命中，或片段中看不到主体。
  for (let offset = 0; offset < text.length; offset += 300) {
    const chunk = text.slice(offset, offset + 440);
    const hit = relevance(chunk, plan);
    const covers = (f: Facet) => hit.matched.has(f) || title.matched.has(f);
    if (!subjects.every(covers)) continue;
    if (!hit.score && !classified && !(named && (chunk.length >= 8 || (first && target.length)))) continue;
    const otherCompany = target.length > 0 && companiesIn(chunk).some(c => !target.includes(c));
    if (otherCompany && !subjects.some(f => hit.matched.has(f))) continue;
    // 多公司同楼时，至少有一个分句能够独立证明事项归属，否则降为候选。
    const ambiguous = otherCompany && details.length > 0 && !chunk.split(/[。！？；\n]/).some(sentence => {
      const { matched } = relevance(sentence, plan);
      return subjects.every(f => matched.has(f)) && details.some(f => matched.has(f))
        && companiesIn(sentence).every(c => target.includes(c));
    });
    const supplemental = ambiguous || !locations.every(covers) || (details.length > 0 && !details.some(covers));
    const score = hit.score * 2 + title.score + (classified ? 4 : 0);
    if (!best || (best.supplemental && !supplemental) || (best.supplemental === supplemental && score > best.score)) {
      best = { score, supplemental, snippet: (offset ? '…' : '') + chunk + (offset + 440 < text.length ? '…' : '') };
    }
    if (offset + 440 >= text.length) break;
  }
  return best;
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
  const scope = plan.scope;
  const saved = candidate.employmentPage;
  if (policyTitle.test(candidate.title) && !policyTitle.test(job.options.keyword)) {
    store.finishTopic(job, candidate, 'out_of_scope');
    return;
  }
  const excludeDate = (excluded: Topic) => {
    store.finishTopic(job, excluded, 'out_of_scope');
    job.research!.excludedByDate = (job.research!.excludedByDate ?? 0) + 1;
  };
  const outside = (day: string) => (scope?.from && day < scope.from) || (scope?.to && day > scope.to);
  const lastDay = forumDay(candidate.lastPostTime);
  const firstDay = forumDay(candidate.createdAt);
  if (!saved && ((firstDay && outside(firstDay)) || (scope?.from && lastDay && lastDay < scope.from)))
    return excludeDate(candidate);
  const topic = saved?.from ? candidate : await site.topic(candidate.id, !!saved?.restarted);
  signal.throwIfAborted();
  const board = job.boards.find(b => b.id === topic.boardId);
  if (!board) { store.finishTopic(job, topic, 'out_of_scope'); return; }
  const published = forumDay(topic.createdAt);
  if (published && outside(published)) return excludeDate(topic);
  const title = relevance(topic.title, plan);
  const context = floorContext(plan, title);
  const page: EmploymentProgress = saved ?? { from: 0, lastFloor: 0, floors: [] };
  const posts = await site.posts(topic.id, page.from, !!scope, !!page.restarted);
  signal.throwIfAborted();
  if (!page.from && !posts.length) throw new ScanError('PAGINATION', '主题未返回可读楼层');
  if (!page.from && scope) {
    if (!published) topic.createdAt = posts.find(post => post.floor === 1)?.createdAt;
    const day = forumDay(topic.createdAt);
    if ((scope.from || scope.to) && (!day || outside(day)))
      return excludeDate(topic);
  }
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
    const hit = matchFloor(text, context, !!scope?.groups.some(group => groupHint(text, group)), post.floor === 1);
    if (!hit) continue;
    const score = hit.score + Number(post.floor > 1) - (/[?？]|请问|求问/.test(hit.snippet) ? 3 : 0);
    page.floors.push({ floor: post.floor, postId: post.id, ...hit, score,
      createdAt: post.createdAt, topicCreatedAt: topic.createdAt });
  }
  page.floors.sort((a, b) => Number(!!a.supplemental) - Number(!!b.supplemental) || b.score - a.score || a.floor - b.floor);
  page.floors = page.floors.slice(0, scope ? 8 : 4);
  page.from = Math.max(page.from + posts.length, page.lastFloor);
  const done = !posts.length || page.from >= topic.replyCount + 1;
  const best = page.floors[0];
  if (best || done) {
    const after = await site.topic(topic.id, true);
    signal.throwIfAborted();
    if (!sameTopic(topic, after)) {
      // 版本变化时连同旧片段一起撤回，最多从新基线重读一次。
      if (!job.boards.some(board => board.id === after.boardId)) { store.finishTopic(job, after, 'out_of_scope'); return; }
      if (page.restarted) { store.finishTopic(job, after, 'error', undefined, '主题持续变化，可以继续搜索以复查'); return; }
      after.employmentPage = { from: 0, lastFloor: 0, floors: [], restarted: true };
      store.saveEmploymentPage(job, after, 'pending', undefined, titlePriority(after, plan));
      return;
    }
  }
  const match: Match | undefined = best && { topicId: topic.id, boardId: board.id, boardName: board.name, title: topic.title,
    kind: 'post', floor: best.floor, postId: best.postId, snippet: best.snippet,
    url: topicUrl(job.session.forumBase, topic.id, best.floor),
    ...(best.supplemental ? { candidate: true as const, candidatePriority: best.score } : { relevance: best.score }),
    floors: page.floors.filter(f => !!f.supplemental === !!best.supplemental) };
  const next = { ...topic };
  if (done) delete next.employmentPage;
  else next.employmentPage = page;
  const state = !match ? 'no_match' : match.candidate ? 'candidate' : 'matched';
  store.saveEmploymentPage(job, next, done ? state : 'pending', match, title.score - 1);
}
