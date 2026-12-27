/**
 * dsh-simpfun-helper — Web 客户端模块：侧栏「简幻欢」桌面主页。
 */

window.__ModuleLoader__.load({
  id: 'dsh-simpfun-helper',
  factory(require) {
    const React = require('react');
    const { useState, useEffect, useRef, createElement: h } = React;

    /** locale 命名空间与服务注入声明。 */
    const NS = 'simpfun';
    const inject = ['slots', 'locale', 'configForms'];

    /** Host 侧端点（src/ui-routes.js 经 ctx.connection.fetch 注册；共享 /api 通道，同源相对路径）。 */
    const STATUS_URL = '/api/simpfun.status';
    const LOGIN_URL = '/api/simpfun.login';
    const LOGOUT_URL = '/api/simpfun.logout';
    /** 登录桥接端点（src/login-web.js 内核；表单模式轮询与提交同源相对路径）。 */
    const AUTH_STATE_URL = '/api/simpfun.authstate';
    const AUTH_SUBMIT_URL = '/api/simpfun.auth';
    /** 终端授权组的实例列表端点（src/ui-routes.js 第六条端点）。 */
    const INSTANCES_URL = '/api/simpfun.instances';
    /** 实例详情弹窗端点（src/ui-routes.js 总览只读端点）。 */
    const DETAIL_URL = '/api/simpfun.overview.ins-detail';
    const INSTANCES_TTL_MS = 60000;

    /** 首访引导卡的 localStorage 标记（仅一次性提示标记，非业务状态）。 */
    const ONBOARD_KEY = 'dsh-simpfun-helper.onboarded';

    /** 读取首访标记；localStorage 不可用降级为未标记（引导卡每次显示，不抛错）。 */
    function readOnboarded() {
      try {
        return window.localStorage.getItem(ONBOARD_KEY) === '1';
      } catch {
        return false;
      }
    }

    /** 写入首访标记；localStorage 不可用时静默降级（下次仍显示引导卡）。 */
    function markOnboarded() {
      try {
        window.localStorage.setItem(ONBOARD_KEY, '1');
      } catch {
        // 降级：localStorage 不可用，不持久化、下次仍显示。
      }
    }

    /** 授权列表缓存随设置页换号重建，旧请求只会更新旧缓存。 */
    async function loadInstances(cache, force) {
      const now = Date.now();
      if (cache.pending) return cache.pending;
      if (!force && cache.data && now - cache.at < INSTANCES_TTL_MS) return cache.data;
      cache.pending = (async () => {
        try {
          const { body } = await fetchJsonWithTimeout(INSTANCES_URL, { headers: { accept: 'application/json' } });
          if (body && body.ok && Array.isArray(body.instances)) {
            return { status: 'ready', instances: body.instances, pruned: Number(body.pruned) || 0 };
          }
          return { status: 'unavailable', reason: body?.reason === 'auth' ? 'auth' : 'api',
            msg: typeof body?.msg === 'string' ? body.msg : '' };
        } catch {
          return { status: 'unavailable', reason: 'network', msg: '' };
        }
      })();
      try {
        cache.data = await cache.pending;
        cache.at = now;
        return cache.data;
      } finally {
        cache.pending = null;
      }
    }

    const zh = {
      nav: '简幻欢', overview: '简幻欢主页', welcome: '简幻欢助手',
      onbTitle: '三步开始使用',
      onbStep1: '登录简幻欢账号，查看实例并管理文件。',
      onbStep2: '新建对话，在 Agent 预设中选择「简幻欢助手」。仅此预设可使用插件工具。',
      onbStep3: '在对话中描述需求，例如「帮我排查服务器启动失败的原因」。',
      onbDone: '我已理解',
      tabInstances: '实例', tabTransfer: '文件传输', tabOther: '设置',
      refresh: '刷新', updated: '更新于', search: '搜索实例名称或 ID',
      filterState: '全部状态', sort: '排序', sortName: '按名称', sortId: '按实例 ID',
      unknown: '未知', emptyInstances: '没有符合条件的实例', cooldown: '请求过于频繁，请稍后刷新。',
      detailEntry: '详情', detailId: '实例 ID', detailUuid: '故障排错 ID',
      detailDisk: '磁盘已用', detailTraffic: '上行流量剩余', detailImage: '镜像类型', detailKind: '实例类型',
      detailPorts: '实例端口', detailAccess: '访问地址', detailAccessPort: '访问端口', detailPortDefault: '（默认）',
      detailLoading: '加载中…', detailFailed: '获取失败',
      detailCopy: '复制', detailCopied: '已复制', detailCopyError: '复制失败',
      accountTitle: '简幻欢账号',
      login: '登录简幻欢',
      logout: '退出登录',
      logoutConfirm: '再点一次确认登出',
      stateValid: '已登录',
      stateAbsent: '未登录',
      stateInvalid: '凭据已失效',
      stateBlocked: '凭据被平台拒绝',
      stateUnknown: '凭据状态未知',
      stateLoading: '读取中…',
      stateUnavailable: '状态读取失败，正在重试…',
      lastChecked: '上次校验',
      never: '—',
      loginHint: '登录后可管理文件、执行终端命令。',
      loginInProgress: '已有登录流程在等待输入：请在下方表单完成提交。',
      fUsername: '账号（用户名）',
      fPasswd: '密码',
      submitLogin: '登录',
      cancelLogin: '取消',
      waitingFlow: '正在等待登录流程就绪…',
      credentialRotation: '请重新输入账号和密码。',
      alreadyLoggedIn: '已经登录，无需重复操作。',
      logoutDone: '已退出登录并清除本机凭据、SFTP 缓存与免审批授权名单。',
      reqFailed: '请求失败，请稍后重试。',
      opLogin: '正在登录…',
      opSubmit: '正在提交凭据…',
      opCancel: '正在取消登录…',
      opLogout: '正在退出登录…',
      opSave: '正在保存配置…',
      opReset: '正在重置配置…',
      opWaiting: '正在等待登录完成…',
      cfgUnavailable: '配置编辑不可用：当前设置页未提供配置表单服务。',
      cfgFormUnavailable: '配置表单不可用：未找到简幻欢助手的配置表单。',
      cfgLoading: '配置读取中…',
      cfgSnapshotUnavailable: '配置暂不可读：无法取得有效配置快照，请刷新设置页后重试。',
      cfgReadonly: '当前环境为只读配置。',
      save: '保存',
      saved: '已保存。',
      saveRefused: '保存被拒绝：配置可能已被并发修改，草稿已保留，请刷新后重试。',
      resetField: '恢复默认',
      resetRefused: '重置被拒绝：配置可能已被并发修改，草稿已保留，请刷新后重试。',
      noChanges: '没有需要保存的修改。',
      badNumber: '数值字段格式不正确：',
      badNumberRange: '数值超出允许范围：',
      fDocsOnlineBase: '在线维基地址',
      fRequestTimeoutMs: 'API 请求超时',
      fCheckIntervalMs: '登录检查间隔',
      fAutoApprovedOperations: '免审批操作',
      fSftpMaxConcurrentTransfers: '并发传输上限',
      fSftpBatchMaxFiles: '单批文件数上限',
      fSftpBatchMaxMB: '单批大小上限',
      fSftpReadMaxKB: '读回内容上限',
      fSftpUploadWriteConcurrency: '单文件上传并发数',
      fSftpUploadChunkSizeBytes: '上传分块大小',
      fSftpDownloadReadConcurrency: '单文件下载并发数',
      fSftpWalkCap: '目录展开条目上限',
      fLocalFileRoots: '本地文件根目录',
      gActionOps: '实例操作', gSftpOps: 'SFTP 文件操作', gTerminalOps: '终端实例',
      gPruneDone: '已自动移除 {n} 项失效授权。',
      gPruneHint: '打开设置时自动移除失效实例的授权。',
      gPruneHintAuth: '登录后再次打开设置，系统将自动移除失效实例的授权。',
      gExtraOps: '其他授权',
      gGrantPlaceholder: '输入操作 ID，如 terminal:exec:12345',
      gGrantAdd: '添加', gInstRefresh: '刷新列表', gInstLoading: '正在获取实例…',
      gInstAuth: '登录后可查看实例。', gInstApi: '无法获取实例，可手动添加 ID。',
      gInstNetwork: '网络不可用，可手动添加 ID。', gInstUnsupported: '当前环境无法获取实例，可手动添加 ID。',
      gInstEmpty: '当前账号暂无实例。', gInstStale: '不在当前列表，取消勾选可撤销',
      hDocsOnlineBase: '填写索引文件的完整 HTTPS 地址，不包含账号或密码。',
      hRequestTimeoutMs: '设为 0 或负数时，请求不设超时。',
      hCheckIntervalMs: '设为 0 或负数时，停止定期检查登录状态。',
      hAutoApprovedOperations: '勾选并保存后，以下操作在受限模式下无需再次审批，所有会话共享。取消勾选并保存即可撤销。',
      hSftpMaxConcurrentTransfers: '上传、下载和删除共享连接，超出时排队。建议设置为 1–4。',
      hSftpBatchMaxFiles: '受限模式下，单次传输超出此数量会在传输前停止。',
      hSftpBatchMaxMB: '受限模式下，单个文件和整批文件的总大小均受此限制。',
      hSftpReadMaxKB: '可填 1–1024。一次最多读取 1000 行，较大的文件请下载。',
      hSftpUploadWriteConcurrency: '可填 1–256。增大并发数可改善高延迟网络下的速度，也会增加资源占用。',
      hSftpUploadChunkSizeBytes: '可填 1024–1048576 字节。服务器不兼容时会回退到串行上传。',
      hSftpDownloadReadConcurrency: '可填 1–32。按 32 KiB 分块读取，并发过高可能受服务器限制。',
      hSftpWalkCap: '可填 1–1000000。目录上传或下载超限时，请缩小目录范围。',
      hLocalFileRoots: '用逗号或换行分隔路径。留空时允许访问工作区、桌面和下载目录。受限模式下，上传其他路径的文件需单次授权。Full access 不受此限制。',
    };

    // 宿主仅提供 React，图标与插画随客户端加载，不依赖外部资源。
    const icons = {
      layers: 'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
      server: 'M5 3h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 11h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2ZM7 6.5h.1M7 17.5h.1M15 6.5h2M15 17.5h2',
      transfer: 'M7 20V4m-5 5 5-5 5 5m5-5v16m-5-5 5 5 5-5',
      settings: 'M10 2h4l.7 2.5 2 .9 2.4-1.1 2.3 3.4-1.8 2 .3 2.3-.3 2.3 1.8 2-2.3 3.4-2.4-1.1-2 .9L14 22h-4l-.7-2.5-2-.9-2.4 1.1-2.3-3.4 1.8-2-.3-2.3.3-2.3-1.8-2 2.3-3.4 2.4 1.1 2-.9L10 2ZM15.3 12a3.3 3.3 0 1 0-6.6 0 3.3 3.3 0 0 0 6.6 0',
      login: 'M14 4h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5M3 12h13m-5-5 5 5-5 5',
      logout: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M8 12h13m-5-5 5 5-5 5',
      coin: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 7l1.6 3.3 3.6.5-2.6 2.5.6 3.7-3.2-1.7L8.8 17l.6-3.7-2.6-2.5 3.6-.5L12 7Z',
      gem: 'M6 4h12l4 6-10 11L2 10l4-6ZM2 10h20M10 4l-2 6 4 11 4-11-2-6',
      check: 'M5 12l4 4L19 6',
      shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5l-8-3ZM8.5 12l2.4 2.4 4.8-5',
      user: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-1a6 5 0 0 1 6-5h4a6 5 0 0 1 6 5v1',
      search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5',
      refresh: 'M21 10a9 9 0 0 0-15-5L3 8m0-5v5h5m-5 6a9 9 0 0 0 15 5l3-3m0 5v-5h-5',
      sort: 'M3 5h11M3 11h8M3 17h5M17 7v13m-4-4 4 4 4-4',
      filter: 'M3 4h18l-7 9v6l-4 2v-8L3 4Z',
      right: 'm9 5 7 7-7 7',
      close: 'M6 6l12 12M6 18 18 6',
      copy: 'M9 9h12v12H9zM15 5V3H3v12h2',
      clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 6v6l4 2',
      cpu: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
      ram: 'M2 5h20v12H2zM6 9v4m4-4v4m4-4v4m4-4v4M5 17v3m5-3v3m4-3v3m5-3v3',
      disk: 'M2 13h20v6H2zM2 13l4-9h12l4 9M6 16h.1M10 16h.1',
      reset: 'M3 5v6h6M3 11a9 9 0 1 1 2 7',
    };

    function icon(name, size = 16) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: icons[name] }));
    }

    function ServerArt() {
      return h('svg', { className: 'simpfun-art', viewBox: '0 0 310 148', 'aria-hidden': true, fill: 'none' },
        h('g', { stroke: 'currentColor', strokeWidth: 1.4, opacity: .32 },
          h('path', { d: 'M-12 62h64l91 52m-116 26 68-39 48 26m-82-94 24 14h46M177 100l82-48h61M200 88l76 43h42M212 75l42 24 64-37M213 31l38-22h57' }),
          ...[[52,62],[61,33],[259,52],[276,131],[254,99],[95,101],[251,9]].map(([cx,cy]) =>
            h('circle', { key: cx, cx, cy, r: 3.5, fill: 'currentColor' }))),
        h('path', { fill: '#487bfd', opacity: .16, d: 'm91 108 80-43 80 43-80 43z' }),
        ...[44,22,0].map((y, index) => h('g', { key: y, transform: 'translate(0 ' + y + ')' },
          h('path', { fill: '#315edf', d: 'm112 43 59 31 59-31v14q0 4-4 6l-51 27q-4 2-8 0l-51-27q-4-2-4-6Z' }),
          h('path', { fill: '#709fff', d: 'm112 43 59 31v17l-4-1-51-27q-4-2-4-6Z' }),
          h('path', { fill: index === 2 ? '#f4fbff' : '#c3dbff', d: 'm116 38 50-26q5-3 10 0l50 26q8 4 0 9l-50 26q-5 3-10 0l-50-26q-8-5 0-9Z' }),
          h('path', { stroke: '#dbeafe', strokeLinecap: 'round', strokeWidth: 3, d: 'm121 57 22 11' }),
          h('path', { stroke: '#78f3de', strokeWidth: 3.5, strokeLinecap: 'round', d: 'M212 63v1m7-5v1' }))),
        h('path', { fill: '#5587ff', d: 'm148 42 23-12 23 12-23 12Z' }),
        h('path', { stroke: '#b3d1ff', strokeWidth: 2, d: 'm144 42 27 14 27-14' }));
    }

    /** 样式只作用于插件页面。跟随 DSW 主题，按实际插槽宽度调整布局。 */
    function ensureOverlayStyle() {
      if (typeof document === 'undefined' || document.getElementById('simpfun-agent-overlay-style')) return;
      const el = document.createElement('style');
      el.id = 'simpfun-agent-overlay-style';
      el.textContent = `
.simpfun-page {
  --sf-text: var(--dsw-alias-label-primary, light-dark(#18243a, #ecf2ff));
  --sf-muted: var(--dsw-alias-label-secondary, light-dark(#596b83, #afbed3));
  --sf-base: var(--dsw-alias-bg-base, light-dark(#f6f8fc, #10151f));
  --sf-panel: var(--dsw-alias-bg-layer-2, light-dark(#fff, #1b2230));
  --sf-line: var(--dsw-alias-settings-card-stroke, light-dark(#dfe5ee, #374356));
  --sf-field: color-mix(in srgb, var(--sf-line) 84%, var(--sf-muted));
  --sf-blue: var(--dsw-alias-link, light-dark(#215adb, #8ab7ff));
  --sf-soft: color-mix(in srgb, var(--sf-blue) 8%, var(--sf-panel));
  --sf-ok: light-dark(#087655, #59e1b1);
  --sf-alert: light-dark(#a55006, #ffbf70);
  --sf-error: light-dark(#bb3434, #ff9999);
  height: 100%; overflow: auto; scroll-padding-block: 12px 88px; background: var(--sf-base); color: var(--sf-text);
  font: 14px/1.55 system-ui, "Microsoft YaHei", sans-serif; font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere; container: simpfun / inline-size;
}
.simpfun-page, .simpfun-page * { box-sizing: border-box; min-width: 0 }
.simpfun-page :is(h1,p,dl,dd,ol) { margin: 0 }
.simpfun-page svg { flex: none; vertical-align: middle }
.simpfun-home { margin: auto; max-width: 1184px; padding: clamp(14px,3cqi,36px); position: relative }
.simpfun-page :is(input,select,textarea,button):where(:not([type=checkbox])) {
  margin: 0; border: 1px solid var(--sf-field); border-radius: 9px; padding: 8px 12px; min-height: 38px;
  font: inherit; font-size: 13px; color: var(--sf-text); background: var(--sf-panel); max-width: 100%;
}
.simpfun-page :is(select,button) { cursor: pointer }
.simpfun-page button, .simpfun-inline { display: inline-flex; align-items: center; justify-content: center; gap: 6px }
.simpfun-page button { font-weight: 550; transition: background .15s, color .15s, border-color .15s }
.simpfun-page :is(input,textarea)::placeholder { color: var(--sf-muted); opacity: .9 }
.simpfun-page :is(input,textarea,select,button):hover:enabled { border-color: var(--sf-blue) }
.simpfun-page button:hover:enabled { background: var(--sf-soft); color: var(--sf-blue) }
.simpfun-page :focus-visible { outline: 2px solid var(--sf-blue); outline-offset: 2px }
.simpfun-page :disabled { cursor: not-allowed; opacity: .62 }
.simpfun-page .simpfun-primary { color: white; background: var(--dsw-alias-button-primary-fill,#2864e8); border-color: transparent; padding-inline: 17px }
.simpfun-page .simpfun-primary:hover:enabled { color: white; background: #174fc8 }
.simpfun-page .simpfun-plain, .simpfun-page .simpfun-link { color: var(--sf-muted); background: transparent; border-color: transparent; padding: 4px 7px; min-height: 32px }
.simpfun-page .simpfun-link { color: var(--sf-blue) }
.simpfun-page :is(.simpfun-plain,.simpfun-link):hover:enabled { border-color: transparent }
.simpfun-page .simpfun-danger { background: var(--sf-error); color: var(--sf-panel); border-color: transparent }
.simpfun-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center }
.simpfun-page .simpfun-end { margin-left: auto }
.simpfun-muted { color: var(--sf-muted); font-size: 13px }
.simpfun-message { padding: 10px 14px; background: var(--sf-soft); border-radius: 9px; font-size: 13px }
.simpfun-error { color: var(--sf-error) }
.simpfun-top { justify-content: space-between; margin-bottom: 20px; gap: 10px }
.simpfun-top h1 { font-size: 22px; line-height: 1.3; font-weight: 700; letter-spacing: .02em; gap: 10px }
.simpfun-logo,.simpfun-server-icon,.simpfun-avatar { display: grid; place-items: center; width: 40px; height: 40px; flex: none; border-radius: 11px; background: var(--sf-soft); color: var(--sf-blue) }
.simpfun-logo { color: white; background: linear-gradient(135deg,#568fff,#2156db); width: 35px; height: 35px; border-radius: 10px }
.simpfun-account { position: relative; display: grid; gap: 12px }
.simpfun-banner {
  position: relative; isolation: isolate; border-radius: 16px; overflow: hidden;
  display: flex; align-items: center; gap: 18px clamp(24px,5cqi,70px); flex-wrap: wrap;
  background: linear-gradient(108deg,var(--sf-soft),color-mix(in srgb,var(--sf-blue) 15%,var(--sf-panel)));
  border: 1px solid color-mix(in srgb,var(--sf-blue) 20%,var(--sf-panel));
  min-height: 148px; padding: 24px 26% 24px clamp(16px,3cqi,34px);
}
.simpfun-art { position: absolute; right: 0; top: 50%; transform: translateY(-50%); width: 28%; max-height: 92%; color: var(--sf-blue); z-index: -1 }
.simpfun-avatar { width: 54px; height: 54px; background: var(--sf-panel); border: 1px solid var(--sf-line); border-radius: 50%; color: var(--sf-blue) }
.simpfun-profile { display: flex; align-items: center; gap: 16px; flex: 1 1 225px }
.simpfun-name { font-size: 20px; font-weight: 700 }
.simpfun-profile .simpfun-muted { margin-top: 5px }
.simpfun-balances { display: flex; flex: 1 1 200px; gap: 16px }
.simpfun-balances > div { padding-left: clamp(16px,3cqi,38px); border-left: 1px solid color-mix(in srgb,var(--sf-blue) 18%,transparent); flex: 1 }
.simpfun-balances dd { font-size: 24px; font-weight: 650; line-height: 1.3; margin-top: 4px }
.simpfun-balances svg { color: var(--sf-blue) }
.simpfun-balances div:first-child svg { color: light-dark(#bb7100,#ffc15c) }
.simpfun-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 550; border-radius: 20px; padding: 4px 10px; color: var(--sf-muted); background: color-mix(in srgb,currentColor 10%,var(--sf-panel)) }
.simpfun-status:before { content: ""; width: 7px; height: 7px; flex: none; border-radius: 50%; background: currentColor }
.simpfun-status[data-state=running] { color: var(--sf-ok) }
.simpfun-status[data-state=pending] { color: var(--sf-alert) }
.simpfun-status[data-state=error] { color: var(--sf-error) }
.simpfun-login { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; flex: 1 1 100% }
.simpfun-login label { flex: 1 1 180px; display: grid; gap: 6px }
.simpfun-login p { flex-basis: 100% }
@keyframes simpfun-spin { to { transform: rotate(360deg) } }
.simpfun-spinner { width: 18px; height: 18px; border-radius: 50%; border: 2px solid var(--sf-line); border-top-color: var(--sf-blue); animation: simpfun-spin .8s linear infinite }
.simpfun-overlay { position: absolute; inset: 0; background: color-mix(in srgb,var(--sf-panel) 93%,transparent); z-index: 2; border-radius: 14px; cursor: progress }
.simpfun-tabs { display: flex; gap: 26px; border-bottom: 1px solid var(--sf-line); margin: 14px 0 20px }
.simpfun-page .simpfun-tab { position: relative; font-size: 15px; background: transparent; padding: 14px 4px; border: 0; border-radius: 0; color: var(--sf-muted); gap: 8px }
.simpfun-page .simpfun-tab:hover:enabled { background: transparent }
.simpfun-page .simpfun-tab[aria-selected=true] { color: var(--sf-blue); font-weight: 650 }
.simpfun-tab[aria-selected=true]:after { content: ""; position: absolute; height: 3px; background: currentColor; border-radius: 3px; inset: auto 0 -1px }
.simpfun-count { border-radius: 8px; background: color-mix(in srgb,currentColor 10%,transparent); font-size: 12px; padding: 0 7px }
.simpfun-panel { display: grid; gap: 16px }
.simpfun-toolbar { gap: 10px }
.simpfun-tool { position: relative; display: flex; align-items: center; color: var(--sf-muted) }
.simpfun-tool svg { position: absolute; left: 12px; pointer-events: none }
.simpfun-page .simpfun-tool :is(input,select) { padding-left: 36px; width: 100% }
.simpfun-search { flex: 0 1 245px }
.simpfun-feedback { margin-left: auto; gap: 14px }
.simpfun-empty { display: grid; justify-items: center; text-align: center; gap: 12px; padding: 48px 12px; color: var(--sf-muted); border-radius: 14px; border: 1px dashed var(--sf-field) }
.simpfun-empty svg { color: var(--sf-blue) }
.simpfun-grid { display: grid; grid-template-columns: repeat(auto-fill,minmax(min(306px,100%),1fr)); gap: 16px }
.simpfun-card,.simpfun-box { border-radius: 14px; background: var(--sf-panel); border: 1px solid var(--sf-line); box-shadow: 0 2px 5px #142c5005 }
.simpfun-card { display: flex; flex-direction: column; gap: 20px; padding: 20px 20px 12px; transition: border-color .15s,box-shadow .15s }
.simpfun-card:hover { border-color: color-mix(in srgb,var(--sf-blue) 45%,var(--sf-line)); box-shadow: 0 4px 14px #142c500a }
.simpfun-card-top { display: flex; gap: 12px; align-items: flex-start }
.simpfun-card-top strong { font-size: 16px; line-height: 1.4 }
.simpfun-card-top .simpfun-status { margin-left: auto; flex: none; max-width: 44% }
.simpfun-spec { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 10px }
.simpfun-spec dt { color: var(--sf-muted); font-size: 12px; display: flex; gap: 6px; align-items: center }
.simpfun-spec dd { margin-top: 4px; font-size: 16px; font-weight: 600 }
.simpfun-card-foot { padding-top: 10px; border-top: 1px solid var(--sf-line); margin-top: auto }
.simpfun-card-foot .simpfun-muted { flex: 1 }
.simpfun-page .simpfun-card-foot .simpfun-link { padding-right: 0 }

/* 表单与权限 */
.simpfun-fields { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 14px }
.simpfun-field,.simpfun-grants { padding: 16px 20px; display: flex; flex-direction: column; gap: 8px }
.simpfun-field label { font-weight: 600 }
.simpfun-field.simpfun-wide,.simpfun-grants { grid-column: 1 / -1 }
.simpfun-page .simpfun-field .simpfun-link { padding: 0; min-height: 24px; font-size: 12px }
.simpfun-field input,.simpfun-field textarea { width: 100% }
.simpfun-field textarea { resize: vertical; display: block; overflow-wrap: anywhere; field-sizing: content }
.simpfun-input { position: relative; display: flex; align-items: center }
.simpfun-page .simpfun-input input { padding-right: 105px }
.simpfun-input span { position: absolute; right: 12px; pointer-events: none }
.simpfun-page [aria-invalid=true] { border-color: var(--sf-error) }
.simpfun-grants { gap: 0 }
.simpfun-group { padding-block: 16px; border-top: 1px solid var(--sf-line); display: grid; gap: 12px; grid-template-columns: minmax(120px,18%) 1fr; align-items: start }
.simpfun-group > .simpfun-muted { padding-top: 7px }
.simpfun-choices { display: grid; grid-template-columns: repeat(auto-fill,minmax(min(190px,100%),1fr)); gap: 6px }
.simpfun-choice { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border-radius: 8px; cursor: pointer }
.simpfun-choice:hover,.simpfun-choice:has(:checked) { background: var(--sf-soft) }
.simpfun-choice input { flex: none; margin: 0; width: 16px; height: 16px; accent-color: #2563eb }
.simpfun-choice small { display: block; font-size: 12px; color: var(--sf-muted) }
.simpfun-custom input { flex: 1 1 220px }
.simpfun-save { position: sticky; bottom: 0; background: var(--sf-panel); padding: 12px 16px; box-shadow: 0 -4px 14px #142c5008 }
.simpfun-save > span { flex: 1 }
.simpfun-save .simpfun-primary { min-width: 100px }
.simpfun-grants .simpfun-message { margin-bottom: 16px }
/* 弹窗 */
.simpfun-modal { color: var(--sf-text); background: var(--sf-panel); margin: auto; width: min(560px,94vw); max-height: 88dvh; overflow: auto; overscroll-behavior: contain; padding: 0; border: 1px solid var(--sf-line); border-radius: 16px; box-shadow: 0 20px 80px #0b163636 }
.simpfun-modal::backdrop { background: #0e193b66; backdrop-filter: blur(3px) }
.simpfun-modal-head { background: var(--sf-panel); padding: 16px 22px; border-bottom: 1px solid var(--sf-line); position: sticky; top: 0; z-index: 1 }
.simpfun-modal-head strong { font-size: 18px; flex: 1; max-height: 20dvh; overflow: auto }
.simpfun-modal-body .simpfun-resources { gap: 10px 18px }
.simpfun-modal-body { display: grid; padding: 20px 22px; gap: 16px }
.simpfun-detail-row { display: grid; grid-template-columns: 92px minmax(0,1fr) auto; align-items: center; gap: 8px; padding: 10px 0; min-height: 44px }
.simpfun-detail-row + .simpfun-detail-row { border-top: 1px solid var(--sf-line) }
.simpfun-detail-row dt { font-size: 13px; color: var(--sf-muted) }
.simpfun-detail-row dd { white-space: pre-wrap }
.simpfun-detail-row button { font-size: 12px }
.simpfun-usage { display: grid; grid-template-columns: 1fr 1fr; gap: 16px }
.simpfun-usage > div { border-radius: 10px; background: var(--sf-soft); padding: 14px; display: grid; gap: 8px }
.simpfun-meter { height: 6px; border-radius: 4px; background: var(--sf-line); overflow: hidden }
.simpfun-meter div { height: 100%; border-radius: inherit; background: var(--sf-blue) }
.simpfun-steps { padding: 0; display: grid; gap: 20px; list-style: none }
.simpfun-steps li { display: flex; gap: 12px; align-items: center }
.simpfun-steps span { border-radius: 50%; background: var(--sf-soft); color: var(--sf-blue); font-weight: 650; width: 32px; height: 32px; flex: none; display: grid; place-items: center }
.simpfun-page:has(.simpfun-onboard) { position: relative; overflow: hidden }
.simpfun-onboard { position: absolute; inset: 0; z-index: 5; display: flex; padding: 16px; overflow: auto; background: #0e193b66; backdrop-filter: blur(3px) }
.simpfun-onboard .simpfun-modal-body { margin: auto; width: min(450px,100%); padding: clamp(18px,4cqi,26px); gap: 26px; box-shadow: 0 18px 50px #0b163622 }
@container simpfun (max-width: 880px) {
  .simpfun-feedback { flex: 1 1 auto; justify-content: flex-end }
  .simpfun-banner { gap: 18px; padding-right: 21% }
  .simpfun-art { width: 23% }
  .simpfun-balances > div { padding-left: 16px }
}
@container simpfun (max-width: 680px) {
  .simpfun-top { margin-bottom: 12px }
  .simpfun-top h1 { font-size: 19px }
  .simpfun-top .simpfun-muted { order: 3; flex-basis: 100%; justify-content: start }
  .simpfun-banner { padding: 18px; gap: 16px }
  .simpfun-art { width: 32%; top: 50px }
  .simpfun-profile { flex-basis: 100%; padding-right: 22%; gap: 10px }
  .simpfun-avatar { width: 40px; height: 40px }
  .simpfun-name { font-size: 17px }
  .simpfun-balances { flex-basis: 100%; border-top: 1px solid var(--sf-field); padding-top: 12px }
  .simpfun-balances > div { padding-left: 0; border: 0; display: flex; align-items: center; gap: 8px; flex-wrap: wrap }
  .simpfun-balances dd { font-size: 19px; margin: 0 }
  .simpfun-search { flex: 1 1 100% }
  .simpfun-feedback { justify-content: space-between; gap: 6px }
  .simpfun-tabs { justify-content: space-between; gap: 4px; margin: 6px 0 14px }
  .simpfun-page .simpfun-tab { padding: 12px 2px; gap: 5px; font-size: 14px }
  .simpfun-fields,.simpfun-group { grid-template-columns: 1fr }
  .simpfun-field,.simpfun-grants { padding: 14px }
  .simpfun-group { gap: 6px; padding-block: 12px }
  .simpfun-group > .simpfun-muted { padding-top: 0 }
  .simpfun-choices { grid-template-columns: repeat(auto-fill,minmax(min(150px,100%),1fr)) }
  .simpfun-save { padding: 10px }
}
@container simpfun (max-width: 440px) {
  .simpfun-top h1 { font-size: 17px }
  .simpfun-top .simpfun-plain { padding-inline: 2px }
  .simpfun-avatar { display: none }
  .simpfun-profile { padding-right: 0; max-width: 78% }
  .simpfun-toolbar .simpfun-tool { flex-grow: 1 }
  .simpfun-feedback { flex-basis: 100% }
  .simpfun-card { padding: 16px 14px 10px; gap: 16px }
  .simpfun-card-top { gap: 8px }
  .simpfun-detail-row { grid-template-columns: minmax(0,1fr) auto; gap: 4px }
  .simpfun-detail-row dt { grid-column: 1 / -1 }
  .simpfun-usage { grid-template-columns: 1fr }
  .simpfun-modal-body,.simpfun-modal-head { padding: 14px }
}
@container simpfun (max-width: 350px) {
  .simpfun-tab svg,.simpfun-art { display: none }
  .simpfun-profile { max-width: none }
  .simpfun-spec dd { font-size: 14px }
}
@media (prefers-reduced-motion: reduce) { .simpfun-spinner { animation: none } }
`;
      document.head.appendChild(el);
    }

    /** 带超时的 fetch（防止请求悬挂导致界面永久锁定；默认 15s）。 */
    async function fetchJsonWithTimeout(url, options, timeoutMs) {
      const controller = new AbortController();
      const signal = options && options.signal;
      const abort = () => controller.abort();
      if (signal) {
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }
      const timer = setTimeout(abort, timeoutMs || 15000);
      try {
        const response = await fetch(url, { ...(options || {}), signal: controller.signal });
        return { ok: response.ok, body: await response.json() };
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
      }
    }

    /** 账号状态轮询（3s；网络抖动保留上次值）；乐观更新使在途旧响应失效。 */
    function useAccountStatus(onStatus) {
      const [snap, updateSnap] = useState(null);
      const revision = useRef(0);
      const onStatusRef = useRef(onStatus);
      onStatusRef.current = onStatus;
      function setSnap(body) {
        revision.current++;
        if (typeof onStatusRef.current === 'function') onStatusRef.current(body);
        updateSnap(body);
      }
      useEffect(() => {
        let alive = true;
        let timer = null;
        let controller;
        const tick = async () => {
          const currentRevision = revision.current;
          controller = new AbortController();
          try {
            const { body } = await fetchJsonWithTimeout(STATUS_URL, {
              headers: { accept: 'application/json' }, signal: controller.signal,
            });
            if (body?.ok !== true) throw new Error('status');
            if (alive && currentRevision === revision.current) setSnap(body);
          } catch {
            // 已有状态时保留原值，首次请求失败时提示正在重试。
            if (alive && currentRevision === revision.current) updateSnap(old => old || { state: 'unavailable' });
          }
          if (alive) timer = setTimeout(tick, 3000);
        };
        tick();
        return () => {
          alive = false;
          controller?.abort();
          if (timer) clearTimeout(timer);
        };
      }, []);
      return { snap, setSnap };
    }

    /** 首访引导锁定的强制阅读时长（毫秒）；期间「我已理解」不可点击。 */
    const ONBOARD_LOCK_MS = 10000;

    /** 详情使用原生对话框隔离焦点，关闭后焦点回到触发按钮。 */
    function Modal({ label, onClose, children }) {
      const ref = useRef(null);
      useEffect(() => {
        const dialog = ref.current;
        dialog.showModal();
        return () => dialog.close();
      }, []);
      return h('dialog', {
        ref, className: 'simpfun-modal', 'aria-label': label,
        onCancel: event => { event.preventDefault(); onClose(); },
        onClick: event => { if (event.target === event.currentTarget) onClose(); },
      },
      h('div', { className: 'simpfun-row simpfun-modal-head' },
        h('strong', null, label),
        h('button', { type: 'button', className: 'simpfun-plain', onClick: onClose, 'aria-label': '关闭' }, icon('close', 20)),
      ),
      h('div', { className: 'simpfun-modal-body' }, children));
    }

    function OnboardingCard({ t, onClose }) {
      const [remaining, setRemaining] = useState(() => Math.ceil(ONBOARD_LOCK_MS / 1000));
      useEffect(() => {
        if (remaining <= 0) return undefined;
        const timer = setTimeout(() => setRemaining(r => r - 1), 1000);
        return () => clearTimeout(timer);
      }, [remaining]);
      return h('div', { className: 'simpfun-onboard', role: 'dialog', 'aria-label': t('onbTitle') },
        h('div', { className: 'simpfun-box simpfun-modal-body' },
          h('ol', { className: 'simpfun-steps' },
            ...[1,2,3].map(step => h('li', { key: step }, h('span', { 'aria-hidden': true }, step), t('onbStep' + step)))),
          h('button', { type: 'button', className: 'simpfun-primary', disabled: remaining > 0, onClick: onClose },
            t('onbDone') + (remaining > 0 ? '（' + remaining + ' 秒）' : ''))),
      );
    }

    function statusPill(label, state) {
      return h('span', { className: 'simpfun-status', 'data-state': state }, label);
    }

    function accountFlag(value, yes, no) {
      if (value === true || value === 1 || value === '1') return yes;
      if (value === false || value === 0 || value === '0') return no;
      return null;
    }

    function formatTime(value) {
      const date = new Date(value);
      return !value || Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
    }

    /** 账号卡：欢迎区 + 账号概览 + 状态行 + 页内登录表单（零弹窗）/登出按钮。 */
    function AccountCard({ t, op, setOp, overviewAccount, overviewStatus, onLoginStateChange }) {
      const [msg, setMsg] = useState(null);
      const [confirmLogout, setConfirmLogout] = useState(false);
      const [formMode, setFormMode] = useState(false);
      const [username, setUsername] = useState('');
      const [passwd, setPasswd] = useState('');
      const [promptMsg, setPromptMsg] = useState(null);
      const [noticeLines, setNoticeLines] = useState([]);
      /** 全局操作锁（op 非空=有操作进行中）：本卡在跑时显示覆盖层，他卡在跑时禁用本卡控件。 */
      const selfBusy = !!op && op.card === 'account';
      const anyBusy = !!op;
      const noticeSeqRef = useRef(0);
      /** 用户已取消本次失效轮换的表单：抑制自动展开，直到登录态再次变化。 */
      const skipAutoFormRef = useRef(false);
      const loginEpoch = useRef(0);
      const accountAlive = useRef(true);
      const loginController = useRef(null);
      const previousStatus = useRef(null);
      function invalidateLogin() {
        loginEpoch.current++;
        loginController.current?.abort();
        loginController.current = null;
      }
      function beginLogin() {
        invalidateLogin();
        loginController.current = new AbortController();
        return loginEpoch.current;
      }
      const { snap, setSnap } = useAccountStatus(status => {
        const previous = previousStatus.current;
        previousStatus.current = status;
        const identity = value => value.state === 'absent' ? '' : JSON.stringify([value.uid ?? null, value.username ?? null]);
        if (previous && (identity(previous) !== identity(status) || previous.state !== status.state)) {
          onLoginStateChange(status.state);
          invalidateLogin();
          setOp(old => old?.card === 'account' ? null : old);
          setConfirmLogout(false);
          setMsg(null);
          setFormMode(false);
          setUsername('');
          setPasswd('');
          setPromptMsg(null);
          setNoticeLines([]);
          noticeSeqRef.current = 0;
        }
      });
      const activeLogin = epoch => accountAlive.current && epoch === loginEpoch.current;
      useEffect(() => {
        accountAlive.current = true;
        return () => {
          accountAlive.current = false;
          invalidateLogin();
          setOp(null);
        };
      }, []);

      useEffect(() => {
        if (!confirmLogout) return undefined;
        const timer = setTimeout(() => setConfirmLogout(false), 3000);
        return () => clearTimeout(timer);
      }, [confirmLogout]);

      const state = snap ? snap.state : 'loading';

      // 登录成功（state 变 valid）即退出表单；密码即刻出组件状态。
      useEffect(() => {
        if (state === 'valid') {
          setFormMode(false);
          setPasswd('');
          setNoticeLines([]);
          noticeSeqRef.current = 0;
          skipAutoFormRef.current = false;
        }
      }, [state]);

      // 凭据自动轮换检测：status 轮询见 state=invalid 且未在表单模式 → 自动展开
      // 登录表单并提示重新登录（用户取消后抑制，直到登录态再次变化）。
      useEffect(() => {
        if (state !== 'invalid') return;
        if (!formMode && !skipAutoFormRef.current) {
          setFormMode(true);
          setPromptMsg(null);
          setMsg(t('credentialRotation'));
        }
      }, [state, formMode]);

      // 表单模式：1s 轮询桥接状态，收集登录流程通知与当前 prompt 文案。
      useEffect(() => {
        if (!formMode) return undefined;
        let alive = true;
        let timer = null;
        let controller;
        const tick = async () => {
          const epoch = loginEpoch.current;
          controller = new AbortController();
          try {
            const { body } = await fetchJsonWithTimeout(AUTH_STATE_URL, { cache: 'no-store', signal: controller.signal });
            if (alive && activeLogin(epoch) && body) {
              if (body.phase === 'prompt' && body.prompt && body.prompt.message) {
                setPromptMsg(String(body.prompt.message));
              } else if (body.phase !== 'prompt') {
                setPromptMsg(null);
              }
              const fresh = (body.notices || []).filter((n) => n.seq > noticeSeqRef.current);
              if (fresh.length) {
                noticeSeqRef.current = fresh[fresh.length - 1].seq;
                setNoticeLines((old) => fresh.map((n) => String(n.message)).concat(old).slice(0, 6));
              }
            }
          } catch {
            // 网络抖动：下轮重试
          }
          if (alive) timer = setTimeout(tick, 1000);
        };
        tick();
        return () => {
          alive = false;
          controller?.abort();
          if (timer) clearTimeout(timer);
        };
      }, [formMode]);

      const stateLabel = {
        valid: t('stateValid'),
        absent: t('stateAbsent'),
        invalid: t('stateInvalid'),
        blocked: t('stateBlocked'),
        unknown: t('stateUnknown'),
        unavailable: t('stateUnavailable'),
      }[state] || t('stateLoading');

      // 身份信息优先取状态轮询，回退到总览投影，保证顶部只展示一次。
      const identityName = (snap && snap.username) || (overviewAccount && overviewAccount.username) || '';
      const identityUid = (snap && snap.uid) || (overviewAccount ? overviewAccount.id : '');

      async function startLogin() {
        if (anyBusy) return;
        const epoch = beginLogin();
        setOp({ card: 'account', label: t('opLogin') });
        setMsg(null);
        try {
          const { body } = await fetchJsonWithTimeout(LOGIN_URL, { method: 'POST', signal: loginController.current?.signal });
          if (!activeLogin(epoch)) return;
          if (body && body.ok && body.already) {
            setMsg(t('alreadyLoggedIn'));
            return;
          }
          // ok（新流已发起）或 ATTEMPT_IN_PROGRESS（已有流在等待输入）都进表单模式。
          if ((body && body.ok) || (body && body.code === 'ATTEMPT_IN_PROGRESS')) {
            setFormMode(true);
            setPromptMsg(null);
            if (body.code === 'ATTEMPT_IN_PROGRESS') setMsg(t('loginInProgress'));
          } else {
            setMsg((body && body.error) || t('reqFailed'));
          }
        } catch {
          if (activeLogin(epoch)) setMsg(t('reqFailed'));
        } finally {
          if (activeLogin(epoch)) setOp(null);
        }
      }

      /** POST /api/simpfun.auth（JSON 体；凭据只在请求体走一次）。 */
      async function postAuth(params, epoch) {
        if (epoch !== undefined && !activeLogin(epoch)) return { ok: false, code: 'LOGIN_CANCELLED' };
        const { body } = await fetchJsonWithTimeout(AUTH_SUBMIT_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
          signal: loginController.current?.signal,
        });
        return body;
      }

      /** 提交成功后最多 3s 内轮询：下一个挂起 prompt 是密码时自动补答一次。 */
      async function chainSecretPrompt(epoch) {
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          if (!activeLogin(epoch)) return;
          try {
            const { body } = await fetchJsonWithTimeout(AUTH_STATE_URL, { cache: 'no-store', signal: loginController.current?.signal });
            if (!activeLogin(epoch)) return;
            if (!body) return;
            if (body.phase === 'prompt' && body.prompt && body.prompt.kind === 'secret') {
              await postAuth({ action: 'submit', username, passwd }, epoch);
              return;
            }
            if (body.phase !== 'prompt') return;
          } catch {
            return;
          }
        }
      }

      /** 提交成功后轮询 status 直到 state=valid；出现新通知或 20s 超时则提前返回。 */
      async function waitForValid(epoch) {
        const deadline = Date.now() + 20000;
        const noticeBaseline = noticeSeqRef.current;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          if (!activeLogin(epoch)) return 'cancelled';
          try {
            const signal = loginController.current?.signal;
            const [statusRes, bridgeRes] = await Promise.all([
              fetchJsonWithTimeout(STATUS_URL, { headers: { accept: 'application/json' }, signal }, 5000),
              fetchJsonWithTimeout(AUTH_STATE_URL, { cache: 'no-store', signal }, 5000).catch(() => null),
            ]);
            const status = statusRes && statusRes.body;
            if (!activeLogin(epoch)) return 'cancelled';
            if (status && status.ok) {
              setSnap(status); // 乐观同步：state=valid 时视图即刻切换，不等 3s 轮询
              if (status.state === 'valid') return 'valid';
            }
            const bridge = bridgeRes && bridgeRes.body;
            if (!activeLogin(epoch)) return 'cancelled';
            if (bridge && Array.isArray(bridge.notices) && bridge.notices.length) {
              const latest = bridge.notices[bridge.notices.length - 1].seq;
              if (latest > noticeBaseline) return 'notified';
            }
          } catch {
            // 网络抖动：继续轮询
          }
        }
        return 'timeout';
      }

      async function onLoginFormSubmit() {
        if (anyBusy) return;
        const epoch = beginLogin();
        setOp({ card: 'account', label: t('opSubmit') });
        setMsg(null);
        try {
          const body = await postAuth({ action: 'submit', username, passwd }, epoch);
          if (!activeLogin(epoch)) return;
          if (body && body.ok) {
            setPasswd('');
            // 提交受理后流程还要落凭据+探针校验：保持覆盖层直到状态真正收口。
            setOp({ card: 'account', label: t('opWaiting') });
            await chainSecretPrompt(epoch);
            if (activeLogin(epoch)) await waitForValid(epoch);
          } else if (body && (body.code === 'NO_PENDING_PROMPT' || (!body.code && body.error === '当前没有待回答的输入'))) {
            // 流已结束（如前次失败）：重新发起后补答一次。
            const relaunch = await fetchJsonWithTimeout(LOGIN_URL, { method: 'POST', signal: loginController.current?.signal })
              .then((result) => result.body)
              .catch(() => null);
            if (!activeLogin(epoch)) return;
            if (relaunch && (relaunch.ok || relaunch.code === 'ATTEMPT_IN_PROGRESS')) {
              await new Promise((resolve) => setTimeout(resolve, 600));
              if (!activeLogin(epoch)) return;
              const retry = await postAuth({ action: 'submit', username, passwd }, epoch);
              if (!activeLogin(epoch)) return;
              setPasswd('');
              if (retry && retry.ok) {
                setOp({ card: 'account', label: t('opWaiting') });
                await chainSecretPrompt(epoch);
                if (activeLogin(epoch)) await waitForValid(epoch);
              }
            } else {
              setMsg((relaunch && relaunch.error) || t('reqFailed'));
            }
          } else {
            setMsg((body && body.error) || t('reqFailed'));
          }
        } catch {
          if (activeLogin(epoch)) setMsg(t('reqFailed'));
        } finally {
          if (activeLogin(epoch)) setOp(null);
        }
      }

      async function onCancelLogin() {
        if (anyBusy) return;
        const epoch = beginLogin();
        setOp({ card: 'account', label: t('opCancel') });
        // 用户主动取消：抑制自动轮换展开，直到登录态再次变化。
        skipAutoFormRef.current = true;
        try {
          await postAuth({ action: 'cancel' });
        } catch {
          // 取消失败不阻塞退出表单
        }
        if (!activeLogin(epoch)) return;
        setOp(null);
        setFormMode(false);
        setPasswd('');
        setPromptMsg(null);
        setNoticeLines([]);
        noticeSeqRef.current = 0;
        setMsg(null);
      }

      async function onLogout() {
        if (anyBusy) return;
        if (!confirmLogout) {
          setConfirmLogout(true);
          return;
        }
        setConfirmLogout(false);
        const epoch = beginLogin();
        setOp({ card: 'account', label: t('opLogout') });
        setMsg(null);
        try {
          const { ok, body } = await fetchJsonWithTimeout(LOGOUT_URL, { method: 'POST', signal: loginController.current?.signal });
          if (!activeLogin(epoch)) return;
          if (ok && body && body.ok) {
            // 乐观更新：登出成功即刻回到未登录视图（不等下一轮 3s 轮询）。
            setSnap({ ok: true, state: 'absent', username: null, uid: null, statusDetail: null, lastCheckedAt: null });
            setMsg(t('logoutDone'));
          } else {
            setMsg((body && body.error) || t('reqFailed'));
          }
        } catch {
          if (activeLogin(epoch)) setMsg(t('reqFailed'));
        } finally {
          if (activeLogin(epoch)) setOp(null);
        }
      }

      const authenticated = state === 'valid';
      const profile = authenticated || state === 'unknown' ? overviewAccount : null;
      const verified = accountFlag(profile?.verified, '已验证', '未验证');
      const membership = accountFlag(profile?.is_pro, 'Pro 会员', '普通会员');
      const statusTone = authenticated ? 'running' : ['invalid', 'blocked'].includes(state) ? 'error' : 'idle';
      const announcement = profile?.announcement;
      return h('header', null,
        h('div', { className: 'simpfun-row simpfun-top' },
          h('h1', { className: 'simpfun-inline' }, h('span', { className: 'simpfun-logo' }, icon('layers', 23)), t('welcome')),
          snap?.lastCheckedAt ? h('span', { className: 'simpfun-inline simpfun-end simpfun-muted' },
            icon('shield'), t('lastChecked') + ' ' + formatTime(snap.lastCheckedAt)) : null,
          !formMode && ['valid','unknown','blocked','invalid'].includes(state) ? h('button', {
            type: 'button', className: confirmLogout ? 'simpfun-danger' : 'simpfun-plain', disabled: anyBusy, onClick: onLogout,
          }, icon('logout'), confirmLogout ? t('logoutConfirm') : t('logout')) : null,
        ),
        h('div', { className: 'simpfun-account' },
          h('div', { className: 'simpfun-banner' },
            h(ServerArt),
            h('div', { className: 'simpfun-profile' },
              h('span', { className: 'simpfun-avatar' }, icon('user', 26)),
              h('div', null,
                h('div', { className: 'simpfun-row' },
                  h('strong', { className: 'simpfun-name' }, state !== 'absent' && identityName || t('accountTitle')),
                  statusPill(stateLabel, statusTone)),
                h('div', { className: 'simpfun-row simpfun-muted' },
                  state !== 'absent' && identityUid ? h('span', null, 'UID ' + identityUid) : null,
                  profile ? h('span', null, verified || '验证状态未知') : null,
                  profile ? h('span', null, membership || '会员状态未知') : null,
                  !authenticated && !profile && state !== 'loading' && !formMode ? t('loginHint') : null),
              ),
            ),
            profile ? h('dl', { className: 'simpfun-balances' },
              ...[['point','coin','积分'],['diamond','gem','钻石']].map(([key, symbol, label]) =>
                h('div', { key }, h('dt', { className: 'simpfun-inline simpfun-muted' }, icon(symbol, 17), label),
                  h('dd', null, typeof profile[key] === 'number' ? profile[key].toLocaleString('zh-CN') : displayValue(t, profile[key])))))
              : null,
            !formMode && !authenticated && state !== 'loading' ? h('button', {
              type: 'button', className: 'simpfun-primary', disabled: anyBusy || confirmLogout, onClick: startLogin,
            }, icon('login'), t('login')) : null,
            formMode ? h('form', { className: 'simpfun-login', method: 'post',
              onSubmit: (event) => { event.preventDefault(); onLoginFormSubmit(); } },
              h('p', { className: 'simpfun-muted', role: 'status' }, promptMsg || t('waitingFlow')),
              h('label', null, t('fUsername'), h('input', { type: 'text', value: username, autoComplete: 'username',
                disabled: anyBusy, required: true, autoFocus: true, onChange: event => setUsername(event.target.value) })),
              h('label', null, t('fPasswd'), h('input', { type: 'password', value: passwd, autoComplete: 'current-password',
                disabled: anyBusy, required: true, onChange: event => setPasswd(event.target.value) })),
              h('div', { className: 'simpfun-row' },
                h('button', { type: 'submit', className: 'simpfun-primary', disabled: anyBusy }, t('submitLogin')),
                h('button', { type: 'button', disabled: anyBusy, onClick: onCancelLogin }, t('cancelLogin'))),
            ) : null,
          ),
          authenticated && overviewStatus ? h('p', { className: 'simpfun-message', role: 'status' }, overviewStatus) : null,
          announcement && (announcement.title || announcement.text) ? h('div', { className: 'simpfun-message' },
            h('strong', null, announcement.title), h('p', { style: { whiteSpace: 'pre-wrap' } }, announcement.text)) : null,
          snap?.statusDetail ? h('p', { className: 'simpfun-muted' }, String(snap.statusDetail)) : null,
          formMode && noticeLines.length ? h('div', { className: 'simpfun-message', role: 'status' },
            ...noticeLines.map((line, index) => h('p', { key: index }, line))) : null,
          msg ? h('p', { className: 'simpfun-message', role: 'status' }, msg) : null,
          selfBusy ? h('div', { className: 'simpfun-overlay simpfun-inline', role: 'status' },
            h('div', { className: 'simpfun-spinner' }), op.label) : null,
        ),
      );
    }

    /** 免审批操作 id 目录（须与宿主 src/actions.js 与 src/sftp-gateway.js 同步，test/client.test.js 校验）。 */
    const ACTION_GRANT_IDS = ['power', 'traffic_mode', 'set_main_port', 'rename_instance', 'backup_create', 'schedule_create', 'schedule_delete', 'cancel_task', 'reset_sftp_password', 'fix_permission_and_charset'];
    const SFTP_GRANT_IDS = ['sftp:write', 'sftp:edit', 'sftp:mkdir', 'sftp:delete', 'sftp:rename'];
    const GRANT_CATALOG = [
      { key: 'gActionOps', ids: ACTION_GRANT_IDS },
      { key: 'gSftpOps', ids: SFTP_GRANT_IDS },
    ];
    const TERMINAL_GRANT_PREFIX = 'terminal:exec:';
    const GRANT_ZH = {
      power: '电源/开关机',
      traffic_mode: '流量模式',
      set_main_port: '端口分配',
      rename_instance: '实例改名',
      backup_create: '创建备份',
      schedule_create: '创建计划任务',
      schedule_delete: '删除计划任务',
      cancel_task: '取消运行中任务',
      reset_sftp_password: '重置 SFTP 密码',
      fix_permission_and_charset: '权限和文件名修复',
      'sftp:write': '写远程文件',
      'sftp:edit': '编辑远程文件',
      'sftp:mkdir': '创建远程目录',
      'sftp:delete': '删除远程文件或空目录',
      'sftp:rename': '重命名远程文件',
    };

    /** 配置字段定义（顺序即表单顺序）。 */
    const FIELD_DEFS = [
      { key: 'docsOnlineBase', label: 'fDocsOnlineBase', help: 'hDocsOnlineBase', kind: 'text', panel: 'settings' },
      { key: 'requestTimeoutMs', unit: '毫秒', label: 'fRequestTimeoutMs', help: 'hRequestTimeoutMs', kind: 'number', panel: 'settings' },
      { key: 'checkIntervalMs', unit: '毫秒', label: 'fCheckIntervalMs', help: 'hCheckIntervalMs', kind: 'number', panel: 'settings' },
      { key: 'autoApprovedOperations', label: 'fAutoApprovedOperations', help: 'hAutoApprovedOperations', kind: 'multi', panel: 'settings' },
      { key: 'sftpMaxConcurrentTransfers', unit: '个连接', label: 'fSftpMaxConcurrentTransfers', help: 'hSftpMaxConcurrentTransfers', kind: 'number', default: 4, min: 1, panel: 'transfer' },
      { key: 'sftpBatchMaxFiles', unit: '个文件', label: 'fSftpBatchMaxFiles', help: 'hSftpBatchMaxFiles', kind: 'number', min: 1, default: 50, panel: 'transfer' },
      { key: 'sftpBatchMaxMB', unit: 'MB', label: 'fSftpBatchMaxMB', help: 'hSftpBatchMaxMB', kind: 'number', min: 1, default: 256, panel: 'transfer' },
      { key: 'sftpReadMaxKB', unit: 'KB', label: 'fSftpReadMaxKB', help: 'hSftpReadMaxKB', kind: 'number', default: 128, min: 1, max: 1024, panel: 'transfer' },
      { key: 'sftpUploadWriteConcurrency', unit: '个请求', label: 'fSftpUploadWriteConcurrency', help: 'hSftpUploadWriteConcurrency', kind: 'number', default: 64, min: 1, max: 256, panel: 'transfer' },
      { key: 'sftpUploadChunkSizeBytes', label: 'fSftpUploadChunkSizeBytes', help: 'hSftpUploadChunkSizeBytes', kind: 'number', default: 32768, min: 1024, max: 1048576, valueUnit: 'KiB', panel: 'transfer' },
      { key: 'sftpDownloadReadConcurrency', unit: '个请求', label: 'fSftpDownloadReadConcurrency', help: 'hSftpDownloadReadConcurrency', kind: 'number', default: 8, min: 1, max: 32, panel: 'transfer' },
      { key: 'sftpWalkCap', unit: '项', label: 'fSftpWalkCap', help: 'hSftpWalkCap', kind: 'number', default: 100000, min: 1, max: 1000000, panel: 'transfer' },
      { key: 'localFileRoots', label: 'fLocalFileRoots', help: 'hLocalFileRoots', kind: 'list', panel: 'transfer' },
    ];
    const SETTING_FIELD_DEFS = FIELD_DEFS.filter((def) => def.panel === 'settings');
    const TRANSFER_FIELD_DEFS = FIELD_DEFS.filter((def) => def.panel === 'transfer');

    /** 把快照 value 转为草稿（数字→字符串、数组→逗号串、免审批名单→数组）。 */
    function draftFromValue(value) {
      const draft = {};
      for (const def of FIELD_DEFS) {
        const v = value ? value[def.key] : undefined;
        if (def.kind === 'number') draft[def.key] = v === undefined || v === null ? String(def.default ?? '') : String(v);
        else if (def.kind === 'list') draft[def.key] = Array.isArray(v) ? v.join(',') : '';
        else if (def.kind === 'multi') {
          draft[def.key] = Array.isArray(v) ? v.map(String) : [];
          draft[`${def.key}:add`] = '';
        } else if (def.kind === 'bool') draft[def.key] = !!v;
        else draft[def.key] = v === undefined || v === null ? '' : String(v);
      }
      return draft;
    }

    /** KiB 显示：默认整数字省略小数，覆盖值保留两位 KiB 精度。 */
    function showKiB(bytes) {
      const value = Number(bytes) / 1024;
      if (!Number.isFinite(value)) return '0 KiB';
      return (Number.isInteger(value) ? value.toString() : value.toFixed(2)) + ' KiB';
    }

    /** 快照刷新时保留未保存草稿；resetKeys 表示本轮已由服务端恢复、不得保留的本地草稿。 */
    function rebaseDraft(prev, baseValue, nextValue, resetKeys = new Set()) {
      const next = draftFromValue(nextValue);
      if (!prev || !baseValue) return next;
      const baseDraft = draftFromValue(baseValue);
      for (const def of FIELD_DEFS) {
        if (resetKeys.has(def.key)) continue;
        const current = prev[def.key];
        const base = baseDraft[def.key];
        const dirty = def.kind === 'bool' ? !!current !== !!base : String(current ?? '') !== String(base ?? '');
        // 草稿未初始化出该键（undefined）不是用户改动，不保留。
        if (dirty && current !== undefined) next[def.key] = current;
        // multi 的手动添加输入是本地 UI 状态，快照刷新不丢。
        if (def.kind === 'multi') {
          next[`${def.key}:add`] = typeof prev[`${def.key}:add`] === 'string' ? prev[`${def.key}:add`] : '';
        }
      }
      return next;
    }

    /** 比较草稿与解析值，生成 mutate 操作列表。 */
    function diffDraft(draft, value, t, fields) {
      const ops = [];
      for (const def of fields) {
        const old = value ? value[def.key] : undefined;
        if (def.kind === 'number') {
          const raw = String(draft[def.key] || '').trim();
          if (raw === '') return { ops: [], error: t('badNumber') + t(def.label) };
          const num = Number(raw);
          if (!Number.isInteger(num)) return { ops: [], error: t('badNumber') + t(def.label) };
          if (def.min !== undefined && num < def.min) {
            return { ops: [], error: t('badNumberRange') + t(def.label) + `（≥ ${def.min}）` };
          }
          if (def.max !== undefined && num > def.max) {
            return { ops: [], error: t('badNumberRange') + t(def.label) + `（≤ ${def.max}）` };
          }
          if (num !== (old ?? def.default)) ops.push({ op: 'set', path: [def.key], value: num });
        } else if (def.kind === 'list') {
          const list = String(draft[def.key] || '').split(/[,\r\n]/).map((s) => s.trim()).filter(Boolean);
          const same = Array.isArray(old) && list.length === old.length && list.every((x, i) => x === old[i]);
          if (!same) ops.push({ op: 'set', path: [def.key], value: list });
        } else if (def.kind === 'multi') {
          const raw = Array.isArray(draft[def.key]) ? draft[def.key].map(String) : [];
          const next = [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
          const same = Array.isArray(old) && next.length === old.length && next.every((x, i) => x === old[i]);
          if (!same) ops.push({ op: 'set', path: [def.key], value: next });
        } else if (def.kind === 'bool') {
          if (!!draft[def.key] !== !!old) ops.push({ op: 'set', path: [def.key], value: !!draft[def.key] });
        } else if (def.kind === 'select') {
          if ((draft[def.key] || 'auto') !== (old === undefined ? 'auto' : old)) {
            ops.push({ op: 'set', path: [def.key], value: def.options.includes(draft[def.key]) ? draft[def.key] : 'auto' });
          }
        } else {
          const raw = String(draft[def.key] ?? '');
          if (raw !== (old === undefined || old === null ? '' : String(old))) {
            ops.push({ op: 'set', path: [def.key], value: raw });
          }
        }
      }
      return { ops, error: null };
    }

    /** 配置卡：Config volatile 草稿表单 + revision-aware 原子保存；fields 决定所属标签页。 */
    function ConfigCard({ t, configForms, op, setOp, fields, visible }) {
      const [formState, setFormState] = useState(() => {
        if (!configForms || typeof configForms.get !== 'function') {
          return { status: 'service-unavailable', form: null, snap: null };
        }
        let form;
        try {
          form = configForms.get('simpfun-agent');
        } catch {
          return { status: 'form-unavailable', form: null, snap: null };
        }
        if (!form || typeof form.getSnapshot !== 'function' || typeof form.subscribe !== 'function'
          || typeof form.mutate !== 'function') {
          return { status: 'form-unavailable', form: null, snap: null };
        }
        try {
          const snap = form.getSnapshot();
          if (snap == null) return { status: 'loading', form, snap: null };
          if (typeof snap !== 'object' || !snap.value || typeof snap.value !== 'object') {
            return { status: 'snapshot-unavailable', form, snap: null };
          }
          return { status: 'ready', form, snap };
        } catch {
          return { status: 'snapshot-unavailable', form, snap: null };
        }
      });
      const { form, snap } = formState;
      const [draft, setDraft] = useState(null);
      const [draftBase, setDraftBase] = useState(null);
      const [msg, setMsg] = useState(null);
      const selfBusy = !!op && op.card === 'config' && op.fields === fields;
      const anyBusy = !!op;

      useEffect(() => {
        if (!form) return undefined;
        let active = true;
        const refresh = () => {
          try {
            const next = form.getSnapshot();
            if (!active) return;
            if (next == null) {
              setFormState({ status: 'loading', form, snap: null });
            } else if (typeof next !== 'object' || !next.value || typeof next.value !== 'object') {
              setFormState({ status: 'snapshot-unavailable', form, snap: null });
            } else {
              setFormState({ status: 'ready', form, snap: next });
            }
          } catch {
            if (active) setFormState({ status: 'snapshot-unavailable', form, snap: null });
          }
        };
        let unsubscribe;
        try {
          unsubscribe = form.subscribe(refresh);
        } catch {
          setFormState({ status: 'form-unavailable', form: null, snap: null });
        }
        return () => {
          active = false;
          if (typeof unsubscribe === 'function') unsubscribe();
        };
      }, [form]);

      const value = formState.status === 'ready' ? snap.value : null;

      useEffect(() => {
        if (!value) return;
        setDraft((prev) => rebaseDraft(prev, draftBase, value));
        setDraftBase(value);
      }, [value]);

      // 终端授权组：仅打开设置时加载实例列表（TTL 缓存去重；无 fetch 环境降级为手动添加）。
      const cache = useRef({});
      const [instances, setInstances] = useState({ status: 'idle', instances: [], reason: '', msg: '' });
      useEffect(() => {
        if (!visible || fields !== SETTING_FIELD_DEFS) return;
        if (typeof fetch !== 'function') {
          setInstances({ status: 'unavailable', instances: [], reason: 'unsupported', msg: '' });
          return undefined;
        }
        let active = true;
        void loadInstances(cache.current, false).then((data) => {
          if (active) setInstances(data);
        });
        return () => {
          active = false;
        };
      }, [visible, fields]);

      async function onRefreshInstances() {
        setInstances({ status: 'loading', instances: [], reason: '', msg: '' });
        setInstances(await loadInstances(cache.current, true));
      }

      if (!value || !draft) {
        const message = {
          'service-unavailable': 'cfgUnavailable', 'form-unavailable': 'cfgFormUnavailable',
          'snapshot-unavailable': 'cfgSnapshotUnavailable',
        }[formState.status] || 'cfgLoading';
        return h('p', { className: 'simpfun-message', role: 'status' }, t(message));
      }

      const writable = !!snap.writable;

      function updateDraft(patch) {
        setMsg(null);
        setDraft({ ...draft, ...patch });
      }

      function acceptSnapshot(next) {
        setFormState({ status: 'ready', form, snap: next });
        setDraftBase(next.value);
        setDraft(draftFromValue(next.value));
      }

      function rebaseSnapshot(next, resetKeys) {
        setFormState({ status: 'ready', form, snap: next });
        setDraftBase(next.value);
        setDraft((prev) => rebaseDraft(prev, draftBase, next.value, resetKeys));
      }

      async function onReset(keys) {
        if (anyBusy || !writable || !draft) return;
        setMsg(null);
        setOp({ card: 'config', fields, label: t('opReset') });
        try {
          const ops = keys.map((key) => ({ op: 'unset', path: [key] }));
          const accepted = await form.mutate(ops, snap.revision);
          if (accepted) rebaseSnapshot(form.getSnapshot(), new Set(keys));
          setMsg(accepted ? t('saved') : t('resetRefused'));
        } catch {
          setMsg(t('reqFailed'));
        } finally {
          setOp(null);
        }
      }

      async function onSave() {
        if (anyBusy || !writable || !draft) return;
        setMsg(null);
        const { ops, error } = diffDraft(draft, value, t, fields);
        if (error) {
          setMsg(error);
          return;
        }
        if (ops.length === 0) {
          setMsg(t('noChanges'));
          return;
        }
        setOp({ card: 'config', fields, label: t('opSave') });
        try {
          const accepted = await form.mutate(ops, snap.revision);
          if (accepted) {
            acceptSnapshot(form.getSnapshot());
          }
          setMsg(accepted ? t('saved') : t('saveRefused'));
        } catch {
          setMsg(t('reqFailed'));
        } finally {
          setOp(null);
        }
      }

      function renderGrants(def) {
        const addKey = def.key + ':add';
        const list = draft[def.key];
        const addValue = draft[addKey];
        function addGrant(event) {
          event.preventDefault();
          const id = addValue.trim();
          if (!id || !writable || anyBusy) return;
          updateDraft({ [def.key]: list.includes(id) ? list : [...list, id], [addKey]: '' });
        }
        function checkbox(id, note = GRANT_ZH[id]) {
          return h('label', { key: id, className: 'simpfun-choice' },
            h('input', { type: 'checkbox', checked: list.includes(id), disabled: !writable || anyBusy,
              onChange: () => updateDraft({ [def.key]: list.includes(id) ? list.filter(item => item !== id) : [...list,id] }) }),
            h('span', null, note || id, note ? h('small', null, id) : null));
        }
        const fetched = instances.status === 'ready' ? instances.instances : [];
        const terminalIds = new Set(fetched.map(ins => TERMINAL_GRANT_PREFIX + ins.id));
        const missing = list.filter(id => id.startsWith(TERMINAL_GRANT_PREFIX) && !terminalIds.has(id));
        const extra = list.filter(id => !id.startsWith(TERMINAL_GRANT_PREFIX) && !GRANT_CATALOG.some(group => group.ids.includes(id)));
        const hint = instances.status === 'ready' ? (fetched.length ? '' : t('gInstEmpty'))
          : instances.status !== 'unavailable' ? t('gInstLoading')
            : instances.reason === 'auth' ? t('gInstAuth')
              : instances.reason === 'network' ? t('gInstNetwork')
                : instances.reason === 'unsupported' ? t('gInstUnsupported')
                  : t('gInstApi') + (instances.msg ? '（' + instances.msg + '）' : '');
        function group(key, choices, tools) {
          return h('div', { className: 'simpfun-group', key, role: 'group', 'aria-label': t(key) },
            h('span', { className: 'simpfun-muted' }, t(key)),
            h('div', null, choices.length ? h('div', { className: 'simpfun-choices' }, ...choices) : null, tools));
        }
        return h('div', { key: def.key, className: 'simpfun-box simpfun-grants', role: 'group', 'aria-label': t(def.label) },
          h('p', { className: 'simpfun-message' }, t(def.help)),
          ...GRANT_CATALOG.map(({ key, ids }) => group(key, ids.map(id => checkbox(id)))),
          group('gTerminalOps', [
            ...fetched.map(ins => checkbox(TERMINAL_GRANT_PREFIX + ins.id, ins.name)),
            ...missing.map(id => checkbox(id, instances.status === 'ready' ? t('gInstStale') : null)),
          ], h('div', { className: 'simpfun-row simpfun-muted' },
            h('button', { type: 'button', className: 'simpfun-link',
              disabled: !writable || anyBusy || instances.status === 'loading' || typeof fetch !== 'function',
              onClick: onRefreshInstances }, icon('refresh', 14), t('gInstRefresh')),
            hint, t(instances.reason === 'auth' ? 'gPruneHintAuth' : 'gPruneHint'),
            instances.pruned > 0 ? h('span', { role: 'status' }, t('gPruneDone').replace('{n}', String(instances.pruned))) : null)),
          group('gExtraOps', extra.map(id => checkbox(id)), h('form', { className: 'simpfun-row simpfun-custom', onSubmit: addGrant },
            h('input', { type: 'text', 'aria-label': '自定义操作 ID', placeholder: t('gGrantPlaceholder'), value: addValue,
              disabled: !writable || anyBusy, onChange: e => updateDraft({ [addKey]: e.target.value }) }),
            h('button', { type: 'submit', disabled: !writable || anyBusy || !addValue.trim() }, t('gGrantAdd')))),
        );
      }

      function renderField(def) {
        if (def.kind === 'multi') return renderGrants(def);
        const id = 'simpfun-' + def.key;
        const number = def.kind === 'number';
        const input = draft[def.key];
        const invalid = number && (input.trim() === '' || !Number.isInteger(Number(input))
          || Number(input) < def.min || Number(input) > def.max);
        const unit = def.valueUnit === 'KiB' ? (invalid ? '字节' : '字节 · ' + showKiB(input)) : def.unit;
        const pretty = n => def.valueUnit === 'KiB' ? showKiB(n) : n;
        return h('div', { key: def.key, className: 'simpfun-box simpfun-field' + (number ? '' : ' simpfun-wide') },
          h('div', { className: 'simpfun-row' },
            h('label', { htmlFor: id }, t(def.label)),
            def.default !== undefined ? h('span', { className: 'simpfun-muted' },
              '默认 ' + pretty(def.default),
              input !== String(value[def.key] ?? def.default) ? ' · 当前 ' + pretty(value[def.key] ?? def.default) : '') : null,
            def.default !== undefined ? h('button', {
              type: 'button', className: 'simpfun-link simpfun-end', 'data-reset-key': def.key, title: '立即恢复此项的默认值',
              'aria-label': t(def.label) + '，' + t('resetField'),
              disabled: !writable || anyBusy, onClick: () => void onReset([def.key]),
            }, icon('reset', 14), t('resetField')) : null),
          h('div', { className: unit ? 'simpfun-input' : undefined },
            h(number ? 'input' : 'textarea', {
              id, value: input, disabled: !writable || anyBusy, rows: number ? undefined : 2, spellCheck: false,
              inputMode: number && def.min > 0 ? 'numeric' : undefined,
              'aria-describedby': id + '-help', 'aria-invalid': invalid,
              onChange: e => updateDraft({ [def.key]: e.target.value }),
            }),
            unit ? h('span', { className: 'simpfun-muted' }, unit) : null),
          h('p', { className: 'simpfun-muted' + (invalid ? ' simpfun-error' : ''), id: id + '-help' }, t(def.help)),
        );
      }

      const baseline = draftFromValue(value);
      const changed = fields.some(def => String(draft[def.key]) !== String(baseline[def.key]));
      const message = changed && msg === t('saved') ? '此项已重置，其他更改尚未保存。' : msg;
      return h('div', { className: 'simpfun-panel' },
        h('div', { className: 'simpfun-fields' }, ...fields.map(renderField)),
        h('div', { className: 'simpfun-row simpfun-box simpfun-save', role: 'status' },
          selfBusy ? h('div', { className: 'simpfun-spinner' }) : null,
          h('span', { className: 'simpfun-muted' + (msg && msg !== t('saved') && msg !== t('noChanges') ? ' simpfun-error' : '') },
            !writable ? t('cfgReadonly') : selfBusy ? op.label : message || (changed ? '有尚未保存的更改' : '保存后，下次操作生效。')),
          h('button', { type: 'button', className: 'simpfun-primary', disabled: !writable || anyBusy || !changed, onClick: onSave },
            icon('check'), t('save'))),
      );
    }

    const TAB_INSTANCES = 'instances';
    const TAB_TRANSFER = 'transfer';
    const TAB_SETTINGS = 'settings';

    /** 启动状态文案与标量展示（沿用总览投影规则；未知状态不回退成裸状态码）。 */
    const STARTUP_STATUS_LABELS = {
      online: '正在运行', running: '正在运行', restart: '重启中',
      starting: '启动中', stopping: '正在关闭', stopped: '已停止', offline: '已关闭',
    };
    function startupStateText(t, item) {
      const raw = typeof item?.status === 'string' && item.status ? item.status.toLowerCase() : '';
      return raw ? STARTUP_STATUS_LABELS[raw] || raw : t('unknown');
    }
    function displayValue(t, v) {
      return v == null || v === '' ? t('unknown') : typeof v === 'boolean' ? (v ? '是' : '否') : String(v);
    }
    /** 总览与实例状态文案：取消、超时与真实失败均给出提示。 */
    function overviewMessage(t, result) {
      return !result ? t('stateLoading')
        : result.ok ? t('updated') + ' ' + formatTime(result.fetchedAt)
          : result.reason === 'cancelled' ? '加载中断，请刷新重试。'
            : result.reason === 'auth' ? t('gInstAuth')
              : result.reason === 'cooldown' ? t('cooldown')
                : result.msg || t('reqFailed');
    }

    /** 字节量按 GB 保留两位展示；缺失、负数或非数值显示未知。 */
    function formatBytes(t, value) {
      const bytes = typeof value === 'number' ? value
        : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
      if (!Number.isFinite(bytes) || bytes < 0) return t('unknown');
      return (bytes / 1073741824).toFixed(2) + ' GB';
    }

    /** 带单位的标量展示：缺失、空串或非有限数值显示未知。 */
    function unitValue(t, value, unit) {
      return value == null || value === '' || typeof value === 'number' && !Number.isFinite(value)
        ? t('unknown')
        : displayValue(t, value) + unit;
    }

    /** 详情失败原因文案：取消或超时仍显示重试提示，不回退成加载中文案。 */
    function detailFailureText(t, failure) {
      return failure && failure.reason === 'cancelled' ? t('reqFailed') : overviewMessage(t, failure);
    }

    /** 判断实例列表预载的详情投影是否可直接展示。 */
    function isPreloadedDetail(value) {
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    }

    /** 复制纯文本：优先 clipboard API，失败回退临时 textarea；不写日志。 */
    async function copyPlainText(value, trigger) {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(value);
          return true;
        } catch {
          // 落到回退路径重试。
        }
      }
      if (typeof document === 'undefined' || typeof document.createElement !== 'function'
        || !document.body || typeof document.execCommand !== 'function') return false;
      let area = null;
      try {
        area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        // 原生弹窗外的元素不可聚焦，降级复制也要在当前弹窗内选择文本。
        (trigger?.closest('dialog') || document.body).appendChild(area);
        area.select();
        return document.execCommand('copy') === true;
      } catch {
        return false;
      } finally {
        if (area && area.parentNode) area.parentNode.removeChild(area);
        trigger?.focus({ preventScroll: true });
      }
    }

    /** 实例详情弹窗：优先展示实例列表预载的同源详情，缺失时挂载即经只读端点拉取一次；关闭/卸载即中止，无轮询。 */
    function InstanceDetailModal({ t, instanceName, insId, identity, preloaded, onClose }) {
      const [view, setView] = useState(() => isPreloadedDetail(preloaded)
        ? { phase: 'ready', detail: preloaded }
        : { phase: 'loading' });
      const [copyNote, setCopyNote] = useState(null);
      const copyTimer = useRef(null);
      const aliveRef = useRef(true);
      useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; clearTimeout(copyTimer.current); };
      }, []);
      async function onCopyRow(key, value, trigger) {
        const ok = await copyPlainText(value, trigger);
        if (!aliveRef.current) return;
        setCopyNote({ key, ok });
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopyNote(null), 1500);
      }
      useEffect(() => {
        if (isPreloadedDetail(preloaded)) return undefined;
        const controller = new AbortController();
        let alive = true;
        const timer = setTimeout(() => controller.abort(), 15000);
        (async () => {
          try {
            const response = await fetch(DETAIL_URL + '?id=' + encodeURIComponent(insId), {
              signal: controller.signal,
              cache: 'no-store',
            });
            const body = await response.json();
            if (!alive) return;
            if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.ok !== 'boolean') {
              setView({ phase: 'failed', failure: { ok: false, reason: 'network' } });
              return;
            }
            if (identity && typeof body.identity === 'string' && body.identity !== identity) {
              setView({ phase: 'failed', failure: { ok: false, reason: 'identity' } });
              return;
            }
            setView(body.ok ? { phase: 'ready', detail: body } : { phase: 'failed', failure: body });
          } catch {
            if (alive) {
              setView({ phase: 'failed', failure: { ok: false, reason: controller.signal.aborted ? 'cancelled' : 'network' } });
            }
          } finally {
            clearTimeout(timer);
          }
        })();
        return () => {
          alive = false;
          clearTimeout(timer);
          controller.abort();
        };
      }, [insId]);
      let body;
      if (view.phase !== 'ready') {
        body = h('p', { role: 'status', className: 'simpfun-message' }, view.phase === 'loading'
          ? t('detailLoading') : t('detailFailed') + '，' + detailFailureText(t, view.failure));
      } else {
        const detail = view.detail;
        const spec = detail.spec || {};
        const ports = Array.isArray(detail.ports) ? detail.ports : [];
        const rows = [
          [t('detailAccess'), detail.access?.ip, true],
          [t('detailAccessPort'), detail.access?.port, true],
          [t('detailPorts'), ports.map(port => displayValue(t, port && typeof port === 'object' ? port.port : port)
            + (port?.isDefault === true ? t('detailPortDefault') : '')).join(' / ')],
          [t('detailImage'), gameText(detail.game)],
          [t('detailId'), detail.id || insId, true],
          [t('detailUuid'), detail.uuid, true],
        ];
        function meter(label, bytes, total, caption) {
          const formatted = formatBytes(t, bytes);
          const fraction = formatted === t('unknown') || !(Number(total) > 0) ? null : Number(bytes) / 1073741824 / Number(total);
          return h('div', null, h('span', { className: 'simpfun-muted' }, label),
            h('strong', null, formatted),
            fraction != null ? h('div', { className: 'simpfun-meter', 'aria-hidden': true },
              h('div', { style: { width: Math.min(fraction * 100, 100) + '%' } })) : null,
            h('span', { className: 'simpfun-muted' }, caption + ' ' + unitValue(t, total, ' GB')));
        }
        body = h(React.Fragment, null,
          h('div', { className: 'simpfun-row' },
            startupPill(t, detail),
            h('span', { className: 'simpfun-muted' }, t('detailKind') + ' · ' + displayValue(t, spec.grade)),
            h('strong', { className: 'simpfun-end' }, unitValue(t, spec.point, ' 积分/天'))),
          h('div', { className: 'simpfun-usage' },
            meter(t('detailDisk'), detail.diskBytes, spec.diskGb ?? detail.diskTotal, '免费上限'),
            meter(t('detailTraffic'), detail.traffic?.remainBytes, detail.traffic?.planGb ?? spec.trafficGb, '每日免费')),
          h('div', { className: 'simpfun-row simpfun-muted simpfun-resources' },
            h('span', { className: 'simpfun-inline' }, icon('cpu'), 'CPU ' + unitValue(t, spec.cpu, ' 核')),
            h('span', { className: 'simpfun-inline' }, icon('ram'), '内存 ' + unitValue(t, spec.ram, ' GB')),
            h('span', { className: 'simpfun-inline' }, icon('disk'), '硬盘 ' + unitValue(t, spec.diskGb, ' GB')),
            h('span', { className: 'simpfun-inline' }, icon('transfer'), '流量 ' + unitValue(t, spec.trafficGb, ' GB'))),
          h('dl', null, ...rows.map(([label, value, copy]) => {
            const feedback = copyNote?.key === label && (copyNote.ok ? t('detailCopied') : t('detailCopyError'));
            return h('div', { key: label, className: 'simpfun-detail-row' },
              h('dt', null, label), h('dd', null, displayValue(t, value)),
              copy && value != null && value !== '' ? h('dd', null, h('button', {
                type: 'button', className: 'simpfun-link', 'aria-label': (feedback || t('detailCopy')) + label,
                onClick: event => onCopyRow(label, String(value), event.currentTarget),
              }, icon(feedback && copyNote.ok ? 'check' : 'copy', 14),
              h('span', { 'aria-live': 'polite' }, feedback || t('detailCopy')))) : null);
          })),
        );
      }
      return h(Modal, { label: instanceName, onClose }, body);
    }

    function gameText(game) {
      return [game?.name, game?.kind, game?.version].filter(part => part != null && part !== '').join(' · ');
    }

    function startupPill(t, item) {
      const status = String(item.status || '').toLowerCase();
      const tone = ['online','running'].includes(status) ? 'running'
        : ['starting','restart','stopping'].includes(status) ? 'pending' : 'idle';
      return statusPill(startupStateText(t, item), tone);
    }

    function InstanceCard({ t, item, onDetail }) {
      const name = item.name || item.id;
      const game = gameText(item.detail?.game);
      return h('article', { className: 'simpfun-card' },
        h('div', { className: 'simpfun-card-top' },
          h('span', { className: 'simpfun-server-icon' }, icon('server', 22)),
          h('div', null, h('strong', null, name), h('p', { className: 'simpfun-muted' }, 'ID ' + item.id)),
          startupPill(t, item)),
        h('dl', { className: 'simpfun-spec' },
          ...[['cpu','CPU', ' 核'], ['ram','内存',' GB'], ['disk','磁盘',' GB']].map(([key,label,unit]) =>
            h('div', { key }, h('dt', null, icon(key, 15), label), h('dd', null, unitValue(t, item[key], unit))))),
        h('div', { className: 'simpfun-row simpfun-card-foot' },
          game ? h('span', { className: 'simpfun-muted' }, game) : null,
          h('button', { type: 'button', className: 'simpfun-link simpfun-end', onClick: () => onDetail(item.id),
            'aria-label': name + ' ' + t('detailEntry') }, t('detailEntry'), icon('right', 14))),
      );
    }

    function InstancePanel({ t, data, busy, remaining, query, setQuery, filter, setFilter, sort, setSort, refresh, cancel, onDetail }) {
      const result = data.instances;
      const resolved = result?.ok ? result : result?.previous;
      const all = resolved?.instances || [];
      const term = query.trim().toLowerCase();
      const states = new Set(all.map(item => startupStateText(t, item)));
      if (filter) states.add(filter);
      const list = all.filter(item => (!filter || startupStateText(t, item) === filter)
        && (!term || String(item.name || '').toLowerCase().includes(term) || String(item.id).includes(term)));
      list.sort((a, b) => sort === 'id'
        ? String(a.id).localeCompare(String(b.id), 'zh-CN', { numeric: true })
        : String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh-CN'));
      const failed = !busy && result && !result.ok;
      const loggedOut = result?.reason === 'auth';
      const updated = resolved ? overviewMessage(t, resolved) : null;
      return h('div', { role: 'tabpanel', id: 'simpfun-panel-instances', 'aria-labelledby': 'simpfun-tab-instances',
        className: 'simpfun-panel', tabIndex: 0 },
        loggedOut ? null : h('div', { className: 'simpfun-row simpfun-toolbar' },
          h('label', { className: 'simpfun-tool simpfun-search' }, icon('search', 17),
            h('input', { type: 'search', value: query, placeholder: t('search'), 'aria-label': t('search'),
              onChange: e => setQuery(e.target.value) })),
          h('label', { className: 'simpfun-tool' }, icon('filter'),
            h('select', { className: 'simpfun-select', value: filter, 'aria-label': t('filterState'),
              onChange: e => setFilter(e.target.value) },
            h('option', { value: '' }, t('filterState')),
            ...[...states].map(state => h('option', { key: state, value: state }, state)))),
          h('label', { className: 'simpfun-tool' }, icon('sort'),
            h('select', { className: 'simpfun-select', value: sort, 'aria-label': t('sort'),
              onChange: e => setSort(e.target.value) },
            h('option', { value: 'name' }, t('sortName')), h('option', { value: 'id' }, t('sortId')))),
          h('div', { className: 'simpfun-row simpfun-feedback' },
            h('span', { role: 'status', className: 'simpfun-inline simpfun-muted' },
              busy ? h('span', { className: 'simpfun-spinner' }) : updated ? icon('clock', 14) : null,
              busy ? t('stateLoading') : updated),
            busy ? h('button', { type: 'button', onClick: cancel }, t('cancelLogin'))
              : h('button', { type: 'button', className: 'simpfun-primary simpfun-refresh',
                disabled: remaining > 0, onClick: refresh }, icon('refresh'), remaining ? remaining + ' 秒' : t('refresh')))),
        failed && !loggedOut ? h('p', { className: 'simpfun-message', role: 'status' },
          overviewMessage(t, result), resolved ? ' 正在显示上次加载的数据。' : '') : null,
        list.length ? h('div', { className: 'simpfun-grid' },
          ...list.map(item => h(InstanceCard, { key: item.id, t, item, onDetail })))
          : loggedOut || resolved && !busy ? h('div', { className: 'simpfun-empty', role: 'status' },
            icon(all.length ? 'search' : 'server', 32),
            loggedOut ? '登录后可查看实例状态和资源配置。' : all.length ? t('emptyInstances') : t('gInstEmpty'),
            all.length ? h('button', { type: 'button', onClick: () => { setQuery(''); setFilter(''); } }, '清除筛选') : null)
            : null,
      );
    }

    /**
     * 桌面主页：欢迎区 + 账号卡 + 实例/文件传输/设置标签页；实例详情弹窗在主页顶层渲染。
     * 请求生命周期沿用总览约束：合并/取消/换号丢弃/冷却；标签切换不重复 fetch。
     */
    function DesktopHome({ t, configForms }) {
      const [data, setData] = useState({});
      const [busy, setBusy] = useState(false);
      const [query, setQuery] = useState('');
      const [visited, setVisited] = useState({});
      const [filter, setFilter] = useState('');
      const [sort, setSort] = useState('name');
      const [clock, setClock] = useState(Date.now());
      const [tab, setTab] = useState(TAB_INSTANCES);
      const [op, setOp] = useState(null);
      const [detailId, setDetailId] = useState(null);
      const sequence = useRef(0);
      const controllers = useRef(new Set());
      const locked = useRef(false);
      const identityRef = useRef('');
      const until = Math.max(0, data.account?.cooldownUntil || 0, data.instances?.cooldownUntil || 0);
      const remaining = Math.max(0, Math.ceil((until - clock) / 1000));
      function cancel() {
        sequence.current++;
        controllers.current.forEach(controller => controller.abort());
        controllers.current.clear();
        locked.current = false;
        setBusy(false);
      }
      async function read(kind) {
        const controller = new AbortController();
        controllers.current.add(controller);
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          const response = await fetch('/api/simpfun.overview.' + kind, {
            signal: controller.signal,
            cache: 'no-store',
          });
          const body = await response.json();
          if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.ok !== 'boolean') {
            return { ok: false, reason: 'network' };
          }
          return body;
        } catch {
          return { ok: false, reason: controller.signal.aborted ? 'cancelled' : 'network' };
        } finally {
          clearTimeout(timer);
          controllers.current.delete(controller);
        }
      }
      async function refresh(newSession = false) {
        if (locked.current || (!newSession && Date.now() < until)) return;
        locked.current = true;
        setClock(Date.now());
        setBusy(true);
        const serial = ++sequence.current;
        try {
          await Promise.all(['account', 'instances'].map(async kind => {
            const result = await read(kind);
            if (serial !== sequence.current) return;
            if (result.reason === 'auth') {
              sequence.current++;
              locked.current = false;
              setBusy(false);
              setData({ account: result, instances: result });
              return;
            }
            const resultIdentity = typeof result?.identity === 'string' ? result.identity : '';
            const identityChanged = result.identityChanged === true;
            if (resultIdentity && identityRef.current && resultIdentity !== identityRef.current && !identityChanged) return;
            // 同一账号的两个响应可能乱序到达，仅在实际换号时清空另一个响应。
            const switched = resultIdentity && identityRef.current && resultIdentity !== identityRef.current;
            if (resultIdentity) identityRef.current = resultIdentity;
            if (switched) setDetailId(null);
            setData(old => {
              const current = switched ? {} : old;
              return { ...current, [kind]: result.ok ? result
                : { ...result, previous: current[kind]?.ok ? current[kind] : current[kind]?.previous } };
            });
          }));
        } catch {
          if (serial === sequence.current) setData(old => ({ ...old, instances: { ok: false, reason: 'network', previous: old.instances?.ok ? old.instances : old.instances?.previous } }));
        } finally {
          if (serial === sequence.current) {
            locked.current = false;
            setBusy(false);
          }
        }
      }
      useEffect(() => {
        void refresh();
        return cancel;
      }, []);
      useEffect(() => {
        if (!remaining) return undefined;
        const timer = setTimeout(() => setClock(Date.now()), 1000);
        return () => clearTimeout(timer);
      }, [until, clock]);

      const accountState = data.account;
      const accountResolved = accountState?.ok ? accountState : accountState?.previous;
      const account = accountResolved?.account;
      const heroStatus = accountState && !accountState.ok && !busy
        ? overviewMessage(t, accountState) + (account ? ' 账号信息为上次加载的结果。' : '')
        : account ? null : busy ? t('stateLoading') : t('reqFailed');
      const allInstances = (data.instances?.ok ? data.instances : data.instances?.previous)?.instances || [];
      const detailInstance = detailId != null
        ? allInstances.find(item => String(item.id) === String(detailId))
        : null;
      const detailName = detailInstance && detailInstance.name ? detailInstance.name : String(detailId);
      const tabs = [
        { key: TAB_INSTANCES, label: t('tabInstances'), icon: 'server' },
        { key: TAB_TRANSFER, label: t('tabTransfer'), icon: 'transfer' },
        { key: TAB_SETTINGS, label: t('tabOther'), icon: 'settings' },
      ];
      function selectTab(key) {
        setTab(key);
        setVisited(prev => ({ ...prev, [key]: true }));
      }
      function onTabKey(event) {
        const index = tabs.findIndex(item => item.key === tab);
        const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
          Home: 0, End: tabs.length - 1 }[event.key];
        if (next == null) return;
        event.preventDefault();
        selectTab(tabs[next].key);
        event.currentTarget.children[next].focus();
      }
      function onLoginStateChange(state) {
        cancel();
        identityRef.current = '';
        setDetailId(null);
        setFilter('');
        setQuery('');
        if (state === 'valid' || state === 'unknown') {
          setData({});
          void refresh(true);
        } else {
          setData({ account: { ok: false, reason: 'auth' }, instances: { ok: false, reason: 'auth' } });
        }
      }
      return h('section', { className: 'simpfun-home' },
        h(AccountCard, { t, op, setOp, overviewAccount: account, overviewStatus: heroStatus, onLoginStateChange }),
        h('div', { role: 'tablist', 'aria-label': t('overview'), className: 'simpfun-tabs', onKeyDown: onTabKey },
          ...tabs.map(item => h('button', {
            key: item.key, type: 'button', role: 'tab', id: 'simpfun-tab-' + item.key,
            tabIndex: tab === item.key ? 0 : -1, 'aria-selected': tab === item.key,
            'aria-controls': 'simpfun-panel-' + item.key, className: 'simpfun-tab', onClick: () => selectTab(item.key),
          }, icon(item.icon, 18), item.label,
          item.key === TAB_INSTANCES && (data.instances?.ok || data.instances?.previous)
            ? h('span', { className: 'simpfun-count' }, allInstances.length) : null)),
        ),
        tab === TAB_INSTANCES ? h(InstancePanel, {
          t, data, busy, remaining, query, setQuery, filter, setFilter, sort, setSort, refresh: () => refresh(),
          cancel: () => {
            cancel();
            setData(old => old.instances ? old : { ...old, instances: { ok: false, reason: 'cancelled' } });
          }, onDetail: setDetailId,
        }) : null,
        // 首次打开时才订阅配置。切换标签时保留草稿，各页只保存自己的字段。
        ...[TAB_TRANSFER,TAB_SETTINGS].map(key => visited[key] ? h('div', {
          key, hidden: tab !== key, role: 'tabpanel', id: 'simpfun-panel-' + key,
          'aria-labelledby': 'simpfun-tab-' + key, tabIndex: 0,
        }, h(ConfigCard, { key: key === TAB_SETTINGS ? identityRef.current : key, t, configForms, op, setOp, visible: tab === key,
          fields: key === TAB_TRANSFER ? TRANSFER_FIELD_DEFS : SETTING_FIELD_DEFS })) : null),
        detailId != null ? h(InstanceDetailModal, {
          key: 'detail:' + detailId,
          t,
          instanceName: detailName,
          insId: String(detailId),
          identity: identityRef.current,
          preloaded: isPreloadedDetail(detailInstance?.detail) ? detailInstance.detail : null,
          onClose: () => setDetailId(null),
        }) : null,
      );
    }

    /** 模块激活：注册词典与侧栏桌面主页（不再注入设置页 section）。 */
    function apply(ctx) {
      ensureOverlayStyle();
      ctx.effect(() => ctx.locale.register(NS, { zh }), 'simpfun: dictionaries');
      const t = ctx.locale.bind(NS);

      function Page() {
        // 首访锁只覆盖插件插槽，不影响 DSH 的导航和对话。
        const [showOnboarding, setShowOnboarding] = useState(() => !readOnboarded());
        return h('div', { className: 'simpfun-page' },
          showOnboarding ? h(OnboardingCard, {
            t, onClose: () => { markOnboarded(); setShowOnboarding(false); },
          }) : null,
          h('div', { ref: element => { if (element) element.inert = showOnboarding; } },
            h(DesktopHome, { t, configForms: ctx.configForms })));
      }
      ctx.slots.inject('sidebar.panellist', () => {
        const offMain = ctx.slots.register({ name: 'main', key: 'simpfun-agent', locale: NS }, Page);
        const offRow = ctx.slots.register({ name: 'sidebar.panellist', id: 'simpfun-agent', order: 110, label: () => t('nav'), locale: NS }, () => icon('layers', 20));
        return () => { offRow?.(); offMain?.(); };
      });
    }

    return { inject, apply, grantCatalog: { action: ACTION_GRANT_IDS, sftp: SFTP_GRANT_IDS } };
  },
});
