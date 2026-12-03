/**
 * 预设内提示词段插件：注册 simpfun-agent 的英文操作指引段。
 * 由 cordis.patch.yml 的 preset-simpfun 子行挂载，运行在 agent 作用域——
 * 该段只对使用「简幻欢助手」预设的会话生效。
 */

import { systemPromptText } from './system-prompt.js';

/** 注入的宿主服务。 */
export const inject = ['systemPrompt'];

/** 在 agent 作用域注册系统提示词段（段名 simpfun-agent，order 100）。 */
export function apply(ctx) {
  ctx.systemPrompt.section({ name: 'simpfun-agent', order: 100, text: systemPromptText() });
}
