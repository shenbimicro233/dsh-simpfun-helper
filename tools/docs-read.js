/**
 * simpfun_docs_read 工具定义（在线-only 文档源）。
 * 按在线索引白名单读取单页（docs/...md 路径、/llms.mdx/ 前缀
 * 或索引标题）；网络层经 DSH web 能力缝，刷新失败时降级返回缓存并标注原因。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { windowLines, WINDOW_MAX_CHARS } from '../src/read-format.js';
import {
  DEFAULT_DOCS_ONLINE_INDEX_URL,
  DEFAULT_DOCS_ONLINE_TTL_MS,
  readDocsToolValue,
  readOnlineDoc,
} from '../src/docs-online.js';

const READ_LIMIT_DEFAULT = 120;
const READ_LIMIT_MAX = 400;

/** 收敛读取行数：非法回默认；超过 max 按上限夹取。 */
function clampReadLimit(value, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return READ_LIMIT_DEFAULT;
  const v = Math.floor(n);
  if (v < 1) return 1;
  return v > max ? max : v;
}

/** 收敛起始行。 */
function clampReadOffset(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return n < 1 ? 1 : Math.floor(n);
}

/** 渲染在线单页：来源 URL / 抓取时间 / 署名 + 行号窗口 + 权威提示。降级时头部标注。 */
function renderOnlineRead(page, args) {
  const offset = clampReadOffset(args?.offset);
  const limit = clampReadLimit(args?.limit, READ_LIMIT_MAX);
  const body = windowLines(page.text, { offset, limit, maxChars: WINDOW_MAX_CHARS });
  const lines = [
    '来源：简幻欢社区维基（CC BY-NC-SA 4.0）',
    `页面：${page.url}`,
  ];
  if (page.stale) {
    lines.push(`缓存内容（抓取时间：${page.fetchedAt}）；本次在线刷新失败（原因：${page.staleReason}）。`);
  } else {
    lines.push(`抓取时间：${page.fetchedAt}`);
  }
  if (page.truncated) lines.push('注意：页面内容被截断，如需完整内容可稍后重试或分段读取。');
  lines.push('');
  lines.push(body || '（该页面清洗后没有可显示的文本。）');
  lines.push('');
  lines.push('说明：在线维基只补充平台使用文档；插件内置的 API 契约与审批门是安全规则权威。');
  return lines.join('\n');
}

/** 构造 simpfun_docs_read 工具（供 index.js 注册）。 */
export function docsReadTool(deps) {
  const resolveWeb = () => readDocsToolValue(deps?.readWeb, undefined);
  const readConfig = () => ({
    docsOnlineBase: readDocsToolValue(deps?.docsOnlineBase, DEFAULT_DOCS_ONLINE_INDEX_URL),
    docsOnlineTtlMs: readDocsToolValue(deps?.docsOnlineTtlMs, DEFAULT_DOCS_ONLINE_TTL_MS),
  });

  return defineTool({
    name: 'simpfun_docs_read',
    description: '分窗口读取简幻欢文档原文（在线简幻欢社区维基：索引白名单中的单页路径、/llms.mdx/ 前缀、完整页面 URL 或索引标题）。输出附页面 URL、抓取时间与署名；刷新失败时降级返回最近缓存并标注原因。',
    parameters: {
      slug: {
        type: 'string',
        required: true,
        description: 'simpfun_docs_search 返回的 docs/...md 路径、/llms.mdx/...、完整页面 URL（搜索结果"页面："行可直接复制）或索引标题。',
      },
      offset: {
        type: 'number',
        description: '起始行号（从 1 起），默认 1。',
      },
      limit: {
        type: 'number',
        description: `本次读取行数，默认 ${READ_LIMIT_DEFAULT}，上限 ${READ_LIMIT_MAX}。`,
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const signal = exec?.signal;
      const page = await readOnlineDoc(resolveWeb(), readConfig(), args.slug, {
        now: deps?.now,
        signal,
      });
      return renderOnlineRead(page, args);
    },
  });
}
