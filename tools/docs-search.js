/**
 * simpfun_docs_search 工具定义（在线-only 文档源）。
 * 检索只走在线简幻欢社区维基 llms.txt 索引；
 * 网络层经 DSH web 能力缝（ctx.web.fetch），刷新失败时降级返回缓存并标注原因。
 * 回答用户关于简幻欢的问题时，先用本工具检索，再引用来源文档作答。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  DEFAULT_DOCS_ONLINE_INDEX_URL,
  DEFAULT_DOCS_ONLINE_TTL_MS,
  fetchOnlineIndex,
  readDocsToolValue,
  searchOnlineIndex,
} from '../src/docs-online.js';

const SEARCH_LIMIT_MAX = 10;
const SEARCH_LIMIT_DEFAULT = 5;

/**
 * 渲染在线索引检索结果；不含正文，并给出读全文指引与署名。
 * 降级缓存时头部标注抓取时间与本次刷新失败原因。
 */
function renderOnlineSearch(args, index, searchResult) {
  const lines = [
    '来源：简幻欢社区维基（CC BY-NC-SA 4.0）',
    `索引：${index.url}`,
  ];
  if (index.stale) {
    lines.push(`缓存内容（抓取时间：${index.fetchedAt}）；本次在线刷新失败（原因：${index.staleReason}）。`);
  } else {
    lines.push(`抓取时间：${index.fetchedAt}`);
  }
  if (index.truncated) lines.push('注意：索引内容被截断，检索结果可能不完整。');
  lines.push('');
  lines.push(`检索“${args.query}”${args.category ? `（分类=${args.category}）` : ''}：在线维基命中 ${searchResult.total} 条${searchResult.truncated ? `，以下显示前 ${searchResult.results.length} 条` : ''}。`);
  if (!searchResult.results.length) {
    lines.push('在线维基索引未命中；可换更具体的关键词（中文可直接使用自然词或短语）后重试，如指定了 category 可尝试去掉。');
    return lines.join('\n');
  }
  searchResult.results.forEach((result, i) => {
    lines.push('');
    lines.push(`${i + 1}. [在线维基] ${result.title}（分类：${result.section}）`);
    lines.push(`   页面：${index.base}/llms.mdx/${result.path}`);
    lines.push('   需要全文时用 simpfun_docs_read 获取（slug 可直接使用上方页面路径）。');
  });
  lines.push('');
  lines.push('引用在线维基内容时请注明：简幻欢社区维基（CC BY-NC-SA 4.0）和页面地址。');
  return lines.join('\n');
}

/** 构造 simpfun_docs_search 工具（供 index.js 注册）。 */
export function docsSearchTool(deps) {
  const resolveWeb = () => readDocsToolValue(deps?.readWeb, undefined);
  const readConfig = () => ({
    docsOnlineBase: readDocsToolValue(deps?.docsOnlineBase, DEFAULT_DOCS_ONLINE_INDEX_URL),
    docsOnlineTtlMs: readDocsToolValue(deps?.docsOnlineTtlMs, DEFAULT_DOCS_ONLINE_TTL_MS),
  });

  return defineTool({
    name: 'simpfun_docs_search',
    description: '在简幻欢文档源中按关键词检索（在线简幻欢社区维基 llms.txt 索引）。结果只含标题/路径/分类与来源标注，需要全文时调用 simpfun_docs_read。在线刷新失败时自动降级返回最近缓存并标注原因。',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: '检索关键词，支持中英文混排（如“签到 积分”“Geyser 跨版本”）。',
      },
      category: {
        type: 'string',
        description: '可选；按索引 section 精确过滤。',
      },
      limit: {
        type: 'number',
        description: `返回条数上限，默认 ${SEARCH_LIMIT_DEFAULT}，最大 ${SEARCH_LIMIT_MAX}。`,
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const signal = exec?.signal;
      const index = await fetchOnlineIndex(resolveWeb(), readConfig(), {
        now: deps?.now,
        signal,
      });
      const searchResult = searchOnlineIndex(index.entries, args.query, {
        category: args.category,
        limit: args.limit === undefined ? SEARCH_LIMIT_DEFAULT : args.limit,
        max: SEARCH_LIMIT_MAX,
      });
      return renderOnlineSearch(args, index, searchResult);
    },
  });
}
