import type { Board, Post, Topic, Resource, Session } from './types.js';
import { ScanError } from './types.js';

/* 浙大 WebVPN 为多个站点共用域名，只有 CC98 的完整映射路径与官网等价。 */
const cc98Bases = new Set([
  'https://www.cc98.org/',
  'https://cc98.org/',
  'https://webvpn.zju.edu.cn/https/77726476706e69737468656265737421e7e056d22433310830079bab/',
]);

export function sameForumAccount(current: Session, saved: Session) {
  return current.accountId === saved.accountId && (current.forumBase === saved.forumBase ||
    (cc98Bases.has(current.forumBase) && cc98Bases.has(saved.forumBase)));
}

/* 仅在展示时切换历史主题链接的入口，保留原任务及归档的站点记录。 */
export function currentTopicUrl(url: string, base: string) {
  if (!cc98Bases.has(base)) return url;
  for (const source of cc98Bases) {
    if (url.startsWith(source + 'topic/')) return base + url.slice(source.length);
  }
  return url;
}

export function topicUrl(forumBase: string, topicId: number, floor?: number) {
  const page = floor === undefined ? '1' : `${Math.ceil(floor / 10)}#${floor % 10}`;
  return new URL(`topic/${topicId}/${page}`, forumBase).href;
}

/* 校验接口值为非空、非数组的对象，避免将登录页或异常响应当成论坛数据。 */
function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ScanError('SCHEMA', '接口未返回预期对象');
  return v as Record<string, unknown>;
}
/* 校验安全整数和最小值；用于 ID、主题数、回复数和楼层号。 */
function integer(v: unknown, min = 0): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) throw new ScanError('SCHEMA', '接口返回了无效数字');
  return v;
}
/* 校验必需文本字段，缺失时抛出 SCHEMA，避免被当成空内容继续扫描。 */
function text(v: unknown): string {
  if (typeof v !== 'string') throw new ScanError('SCHEMA', '接口缺少文本字段');
  return v;
}
/* 校验列表响应；格式不符时保留读取问题，不当成空列表。 */
function array(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new ScanError('SCHEMA', '接口未返回预期列表，可能已跳转登录页');
  return v;
}
/* 提取并校验版面字段；列表允许省略权限标志和主题数，详情再检查。 */
export function parseBoard(v: unknown, groupName?: string): Board {
  const b = object(v);
  return { id: integer(b.id, 1), name: text(b.name),
    groupName,
    canEntry: typeof b.canEntry === 'boolean' ? b.canEntry : undefined,
    topicCount: b.topicCount === undefined ? undefined : integer(b.topicCount) };
}
/* 提取并校验主题字段；列表允许省略所属版面，扫描前会重新读取详情。 */
export function parseTopic(v: unknown): Topic {
  const t = object(v);
  return { id: integer(t.id, 1), title: text(t.title), replyCount: integer(t.replyCount),
    ...(typeof t.createTime === 'string' && { createdAt: t.createTime }),
    boardId: t.boardId === undefined ? undefined : integer(t.boardId, 1),
    lastPostTime: typeof t.lastPostTime === 'string' ? t.lastPostTime : undefined };
}

/* 将论坛原始响应转换成扫描器使用的类型，并集中检查必需字段。 */
export class Site {
  /* 注入只读资源请求函数，使接口解析与浏览器传输、限速策略分离。 */
  constructor(private read: (r: Resource, fresh?: boolean) => Promise<unknown>) {}

  /* 展开“分类 -> 版面”目录，供界面选择具体扫描范围。 */
  async boards() {
    const result: Board[] = [];
    /* 递归兼容分类节点和直接版面节点，并把最近一级分类名传给版面。 */
    const flatten = (values: unknown[], groupName?: string) => {
      for (const value of values) {
        const item = object(value);
        if (Array.isArray(item.boards)) {
          flatten(item.boards, text(item.name));
        } else {
          result.push(parseBoard(item, groupName));
        }
      }
    };
    flatten(array(await this.read({ kind: 'boards' })));
    return [...new Map(result.map(board => [board.id, board])).values()];
  }

  private async boardDetails(id: number) {
    const b = parseBoard(await this.read({ kind: 'board', id }));
    if (b.id !== id || b.topicCount === undefined) throw new ScanError('SCHEMA', '版面信息缺少主题数或 ID 不一致');
    return b;
  }

  /* 未登录时版面详情也可能返回 200 和 canEntry=false，先确认账号再判断权限。 */
  async board(id: number) {
    const details = await this.boardDetails(id);
    if (details.canEntry !== false) return details;
    integer(object(await this.read({ kind: 'identity' })).id, 1);
    const confirmed = await this.boardDetails(id);
    if (confirmed.canEntry === false) throw new ScanError('FORBIDDEN', `当前登录账号无权访问版面 ${confirmed.name}`);
    return confirmed;
  }

  /* 读取主题详情，确认 ID 和实际所属版面，避免跨版置顶扩大搜索范围。 */
  async topic(id: number, fresh = false) {
    const t = parseTopic(await this.read({ kind: 'topic', id }, fresh));
    if (t.id !== id || !t.boardId) throw new ScanError('SCHEMA', '主题所属版面或 ID 无效');
    return t;
  }

  /* 按主题偏移量读取一页目录；from 从 0 开始，size 由调用方指定。 */
  async topics(id: number, from: number, size: number, fresh = false) {
    return array(await this.read({ kind: 'topics', id, from, size }, fresh)).map(parseTopic);
  }

  async searchTopics(id: number, keyword: string, from: number) {
    const rows = array(await this.read({ kind: 'topicSearch', id, keyword, from, size: 20 }));
    if (rows.length > 20) throw new ScanError('PAGINATION', '主题搜索返回了超出页大小的结果');
    return rows.map(value => {
      const topic = object(value);
      return parseTopic({ ...topic, replyCount: topic.replyCount ?? 0 });
    });
  }

  /* 单独读取置顶主题，随后由存储层与普通目录去重。 */
  async pinned(id: number) { return array(await this.read({ kind: 'pinned', id })).map(parseTopic); }

  /* 从指定偏移量读取最多 10 个楼层，校验楼层字段及可选的所属主题 ID。 */
  async posts(id: number, from: number, includeMetadata = false, fresh = false): Promise<Post[]> {
    return array(await this.read({ kind: 'posts', id, from, size: 10 }, fresh)).map(value => {
      const p = object(value);
      if (p.topicId !== undefined && p.topicId !== id) throw new ScanError('SCHEMA', '楼层所属主题不一致');
      /* 删除楼层可能没有正文，仍保留 ID 和楼层号供扫描器检查分页连续性。 */
      return { id: integer(p.id, 1), floor: integer(p.floor, 1), isDeleted: p.isDeleted === true,
        content: p.isDeleted === true ? '' : text(p.content),
        contentType: typeof p.contentType === 'number' ? p.contentType : undefined,
        ...(includeMetadata && postMetadata(p)) };
    });
  }
}

function postMetadata(p: Record<string, unknown>) {
  const time = p.time ?? p.postTime ?? p.createdAt;
  const edited = p.lastUpdateTime ?? p.editTime;
  const author = p.isTopicAuthor ?? p.isAuthor;
  const reply = p.parentId ?? p.replyTo;
  return {
    createdAt: typeof time === 'string' ? time : undefined,
    editedAt: typeof edited === 'string' ? edited : undefined,
    isAnonymous: typeof p.isAnonymous === 'boolean' ? p.isAnonymous : undefined,
    isAuthor: typeof author === 'boolean' ? author : undefined,
    authorId: p.isAnonymous === false && Number.isSafeInteger(p.userId) && Number(p.userId) > 0 ? String(p.userId) : undefined,
    replyTo: Number.isSafeInteger(reply) && Number(reply) > 0 ? Number(reply) : undefined,
  };
}
