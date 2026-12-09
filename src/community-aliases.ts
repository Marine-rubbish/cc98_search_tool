import { dictionary } from './dictionary.js';
import { queryKey } from './query.js';
import type { CommunityAlias, SearchOptions, SearchQuery } from './types.js';

const companies = dictionary.filter(entry => entry.facet === 'company');
const companyNames = new Map(companies.flatMap(entry => [entry.keyword, ...entry.aliases].map(word => [queryKey(word), entry] as const)));
const seeds: CommunityAlias[] = [
  { company: '华为', alias: '华子', source: '牛客公开讨论', url: 'https://www.nowcoder.com/feed/main/detail/da906b36b43947acabc9b43af725a607' },
  { company: '华为', alias: '菊花厂', source: '牛客公开讨论', url: 'https://www.nowcoder.com/feed/main/detail/da906b36b43947acabc9b43af725a607' },
  { company: '华为', alias: '菊厂', source: '潮新闻对企业昵称的报道', url: 'https://tidenews.com.cn/news.html?id=2421184' },
  { company: '华为', alias: '菊花', source: '企业标识联想，待核验', url: 'https://tidenews.com.cn/news.html?id=2421184' },
  { company: '华为', alias: '🌹', source: '待核验的表情代称' },
];

export function companyQuery(options: SearchOptions): SearchQuery | undefined {
  if (options.query || !options.includeCommunityAliases) return options.query;
  const entry = companyNames.get(queryKey(options.keyword));
  if (!entry) return;
  const aliases = [entry.keyword, ...entry.aliases].filter(word => queryKey(word, options.caseSensitive) !== queryKey(options.keyword, options.caseSensitive));
  return { operator: 'and', groups: [{ facet: 'company', operator: 'or', terms: [{ keyword: options.keyword, aliases }] }] };
}

export function companyForWord(word: string) {
  return companyNames.get(queryKey(word))?.keyword;
}

export function queryCompanies(query: SearchQuery | undefined) {
  return [...new Set(query?.groups.filter(group => group.facet === 'company')
    .flatMap(group => group.terms.flatMap(term => companyForWord(term.keyword) ?? [])))];
}

const name = '[\\p{Script=Han}A-Za-z0-9]{2,16}';
const alias = '(?:[\\p{Script=Han}A-Za-z0-9]{1,12}|\\p{Extended_Pictographic}\\uFE0F?)';
const forward = new RegExp('^(?:这里说的|这里的|本文所说的|文中的)?\\s*[「“"]?(' + alias +
  ')[」”"]?\\s*(?:就是|指的是|指代)\\s*[「“"]?(' + name + ')[」”"]?(?=$|[，,：:\\s])', 'u');
const reverse = new RegExp('^(' + name + ')\\s*(?:也叫|又称|又叫|俗称|简称)\\s*[「“"]?(' +
  alias + ')[」”"]?(?=$|[，,：:\\s])', 'u');

/* 只接受明确指代句式，先保留原样，搜索时仍按社区候选处理。 */
export function extractCommunityAliases(content: string, targets: readonly string[]) {
  const found = new Map<string, Pick<CommunityAlias, 'company' | 'alias' | 'source'>>();
  for (const sentence of content.split(/[。！？；;!?\r\n]+/)) {
    if (sentence.length > 300) continue;
    const text = sentence.trim();
    const first = forward.exec(text);
    const second = first ? null : reverse.exec(text);
    if (!first && !second) continue;
    const company = companyForWord(first?.[2] ?? second![1]!);
    const word = first?.[1] ?? second![2]!;
    if (!company || !targets.includes(company) || /^\d+$/.test(word)) continue;
    const key = JSON.stringify([company, queryKey(word)]);
    found.set(key, { company, alias: word, source: (first ?? second)![0] });
    if (found.size >= 12) break;
  }
  return [...found.values()];
}

export function snapshotAliases(companies: string[], learned: CommunityAlias[]) {
  return companies.flatMap(company => {
    const unique = new Map<string, CommunityAlias>();
    for (const entry of [...seeds, ...learned].filter(entry => entry.company === company)) {
      const key = JSON.stringify([entry.boardId, queryKey(entry.alias)]);
      if (!unique.has(key)) unique.set(key, entry);
    }
    const entries = [...unique.values()];
    return [...entries.filter(entry => entry.boardId === undefined).slice(0, 8),
      ...entries.filter(entry => entry.boardId !== undefined).slice(0, 12)];
  });
}

/* 有配置时查询公开片段；固定端点和时间预算，所有正文字段留在本机。 */
export function createPublicAliasSearch(apiKey = process.env.BRAVE_SEARCH_API_KEY?.trim(), request = fetch) {
  const cache = new Map<string, { expires: number; aliases: CommunityAlias[] }>();
  return async (targets: string[]): Promise<CommunityAlias[]> => {
    if (!apiKey) return [];
    const batches = await Promise.all(targets.slice(0, 3).map(async company => {
      const cached = cache.get(company);
      if (cached && cached.expires > Date.now()) return cached.aliases;
      const endpoint = new URL('https://api.search.brave.com/res/v1/web/search');
      endpoint.search = new URLSearchParams({
        q: '"' + company + '" 校招 别称 黑话', count: '8', search_lang: 'zh-hans', text_decorations: 'false',
      }).toString();
      try {
        const response = await request(endpoint, {
          headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey },
          signal: AbortSignal.timeout(2200), redirect: 'error',
        });
        if (!response.ok) return [];
        const { web } = await response.json() as { web?: { results?: unknown } };
        const results = Array.isArray(web?.results) ? web.results.slice(0, 8) : [];
        const aliases: CommunityAlias[] = [];
        for (const result of results) {
          if (typeof result?.url !== 'string' || typeof result.description !== 'string') continue;
          const url = URL.parse(result.url);
          if (!url || url.protocol !== 'https:' || url.username || url.password) continue;
          const snippet = (typeof result.title === 'string' ? result.title.slice(0, 300) + '\n' : '') + result.description.slice(0, 1000);
          aliases.push(...extractCommunityAliases(snippet, [company]).map(entry => ({ ...entry, url: url.href })));
        }
        cache.set(company, { aliases, expires: Date.now() + 15 * 60_000 });
        return aliases;
      } catch { return []; }
    }));
    return batches.flat();
  };
}
