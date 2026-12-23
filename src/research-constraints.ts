import { dictionary } from './dictionary.js';

export interface ResearchScope {
  requirements: string[];
  groups: string[];
  dimensions: string[];
  cohort?: number;
  from?: string;
  to?: string;
  inferredFrom?: boolean;
}

export const scopeInstruction = '同时输出 scope 对象。requirements 为用户明确的必要条件和排除条件组成的中文短句数组，'
  + '保留否定、选择关系和数值范围，偏好不能变成必要条件。工作地点与籍贯、学校、公司总部必须区分。'
  + 'groups 为需要分别回答的类别名数组，dimensions 为分析维度名数组。不分类时 groups 为空。'
  + '例如浙江各级公务员待遇，requirements 为 ["工作地区为浙江","公务员编制"]，groups 为 ["省级机关","市级机关","县区级机关","乡镇街道"]，'
  + 'dimensions 为 ["待遇"]。分类用词和别名也要纳入 facets 和 searches。'
  + '仅当问题明确限制主题首发时间时，给 scope.from 或 scope.to，格式 YYYY-MM-DD，含边界。毕业年份不是发帖年份。'
  + '必须逐项覆盖问题中的分类要求。例如“按后端和算法分组”必须输出 groups:["后端","算法"]。'
  + '完整 JSON 结构为 {"facets":[{"role":"subject","terms":["公务员","省直","市直","县直","乡镇"]}],'
  + '"searches":["省直 待遇","市直 待遇","县直 待遇","乡镇 待遇"],'
  + '"scope":{"requirements":["公务员编制"],"groups":["省级机关","市级机关","县区级机关","乡镇街道"],"dimensions":["薪资","工作强度"]}}。数组元素均为字符串。';

function phrases(input: unknown, limit: number) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter((v): v is string => typeof v === 'string')
    .map(v => v.trim()).filter(v => v && v.length <= 100))].slice(0, limit);
}

function cohorts(text: string) {
  return [...new Set(Array.from(text.normalize('NFKC').matchAll(/(?<!\d)(?:20)?(\d{2})\s*届/g),
    m => 2000 + Number(m[1])))];
}

function date(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return;
  const ms = Date.parse(value);
  if (Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value) return value;
}

export function researchScope(question: string, input: unknown): ResearchScope {
  const raw = input as Partial<ResearchScope> | undefined;
  const requirements = phrases(raw?.requirements, 12);
  const explicit = question.match(/按(?:照)?([^。！？；\n]{1,64}?)(?:进行)?(?:分组|分类|分别分析)/)?.[1];
  const named = phrases(explicit?.split(/、|，|,|和|以及|与/), 8);
  const groups = named.length >= 2 ? named : phrases(raw?.groups, 8);
  const dimensions = phrases(raw?.dimensions, 8);
  const years = cohorts(question);
  const cohort = years.length === 1 && !/不限届|历届|往届对比|历年|除\s*\d+届外|(?:排除|不要看?|不看|非)\s*\d+届|(?:\d{2}[、和与/])+\d{2}届/.test(question)
    ? years[0] : undefined;
  if (/各级公务员|各层级公务员|公务员各层级/.test(question) && !groups.length)
    groups.push('省级机关', '市级机关', '县区级机关', '乡镇街道');
  const cities = dictionary.filter(entry => entry.facet === 'location' && question.includes(entry.keyword));
  if (cities.length === 1 && !/排除|不要|不限|或|对比|比较|籍贯|大学|总部|老家|毕业于/.test(question)) {
    const city = cities[0]!.keyword;
    if (!requirements.some(rule => rule.includes(city)) &&
        [city + '就业', city + '的就业', '在' + city + '工作', city + '求职', '工作地点在' + city].some(term => question.includes(term)))
      requirements.push('实际工作地点在' + city);
  }
  const earliest = question.match(/(?:排除|过滤|不看|跳过|不要|不搜)\s*(20\d{2})年?之?前|(?:从|最早发布(?:时间)?为?)\s*(20\d{2})年(?:起|开始)/);
  const startYear = earliest?.[1] ?? earliest?.[2];
  const unrestricted = /不限时间|时间不限|不限发布时间|不限制时间/.test(question);
  const from = unrestricted ? undefined : (startYear && startYear + '-01-01') ?? date(raw?.from);
  const to = unrestricted ? undefined : date(raw?.to);
  const inferredFrom = !!cohort && !from && !to && !unrestricted;
  return { requirements, groups, dimensions, cohort, from: inferredFrom ? (cohort! - 2) + '-01-01' : from, to, inferredFrom };
}

// 无时区的论坛时间按北京时间处理，带时区的时间统一换算成北京时间。
export function forumDay(value?: string) {
  if (!value) return;
  if (!/(?:Z|[+-]\d\d:?\d\d)$/i.test(value)) return date(value.slice(0, 10));
  const ms = Date.parse(value);
  if (Number.isFinite(ms)) return new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
}

export function conflictsWithCohort(text: string, year?: number) {
  return !!year && cohorts(text).some(value => value !== year);
}

export function supportsCohort(title: string, text: string, quote: string, year?: number) {
  if (!year) return true;
  if (conflictsWithCohort(quote, year)) return false;
  if (cohorts(quote).includes(year)) return true;
  if (conflictsWithCohort(text, year)) return false;
  return cohorts(text).includes(year) || (cohorts(title).includes(year) && !conflictsWithCohort(title, year));
}

export function groupHint(text: string, group: string) {
  if (text.includes(group)) return true;
  if (group.startsWith('省级')) return /省直|省厅|省级/.test(text);
  if (group.startsWith('市级')) return /市直|市局|市级/.test(text);
  if (/县|区级/.test(group)) return /县直|区直|县局|区局|县级|区级/.test(text);
  if (/乡镇|街道/.test(group)) return /乡镇|街道办|镇政府/.test(text);
  return false;
}
