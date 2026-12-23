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

    /** 实例列表模块级缓存（60 秒 TTL + 在途去重；刷新按钮强制重取）。 */
    let instancesCache = { at: 0, data: null };
    let instancesInFlight = null;

    async function loadInstances(force) {
      const now = Date.now();
      if (!force && instancesCache.data && now - instancesCache.at < INSTANCES_TTL_MS) {
        return instancesCache.data;
      }
      if (!force && instancesInFlight) return instancesInFlight;
      const request = (async () => {
        try {
          const res = await fetch(INSTANCES_URL, { headers: { accept: 'application/json' } });
          const body = await res.json().catch(() => null);
          if (body && body.ok && Array.isArray(body.instances)) {
            // pruned 为本次请求附带的一次性清理计数（无则为 0，不渲染提示）。
            instancesCache = { at: now, data: { status: 'ready', instances: body.instances,
              pruned: typeof body.pruned === 'number' && body.pruned > 0 ? body.pruned : 0 } };
          } else {
            const reason = body && body.reason === 'auth' ? 'auth' : body && body.reason === 'api' ? 'api' : 'api';
            instancesCache = { at: now, data: { status: 'unavailable', reason, msg: body && typeof body.msg === 'string' ? body.msg : '' } };
          }
        } catch {
          instancesCache = { at: now, data: { status: 'unavailable', reason: 'network', msg: '' } };
        }
        return instancesCache.data;
      })();
      instancesInFlight = request;
      try {
        return await request;
      } finally {
        instancesInFlight = null;
      }
    }

    const zh = {
      nav: '简幻欢', overview: '简幻欢主页', welcome: '欢迎使用简幻欢！',
      onbTitle: '三步开始使用',
      onbStep1: '① 在下方账号卡登录简幻欢账号——终端、文件操作等需登录后使用。',
      onbStep2: '② 新建对话，Agent 预设选择「简幻欢助手」——插件工具仅在该预设中可用。',
      onbStep3: '③ 开始对话：文件管理、终端命令、智能问答、问题排查。',
      onbDone: '我已理解',
      tabInstances: '实例', tabTransfer: '文件传输', tabOther: '设置',
      myInstances: '我的实例', refresh: '刷新', updated: '数据更新时间',
      filterState: '全部状态', sort: '排序', sortName: '按名称', sortExpiry: '按到期日',
      unknown: '未知', startupState: '启动状态', emptyInstances: '暂无匹配实例。', cooldown: '请求冷却中，请等待',
      detailEntry: '详情', detailId: '实例 ID', detailUuid: '故障排错 ID',
      detailDisk: '磁盘占用', detailTraffic: '上行流量', detailImage: '镜像类型', detailKind: '当前实例类型',
      detailPorts: '实例端口', detailAccess: '访问地址', detailAccessPort: '端口', detailPortDefault: '（默认）',
      detailLoading: '加载中…', detailFailed: '获取失败', detailClose: '关闭',
      detailCopy: '复制', detailCopied: '已复制', detailCopyError: '复制失败',
      accountTitle: '账号',
      configTitle: '配置',
      login: '登录简幻欢',
      logout: '退出登录',
      logoutConfirm: '再点一次确认登出',
      stateValid: '已登录',
      stateAbsent: '未登录',
      stateInvalid: '凭据已失效',
      stateBlocked: '凭据被平台拒绝',
      stateUnknown: '凭据状态未知',
      stateLoading: '读取中…',
      lastChecked: '上次校验',
      never: '—',
      loginHint: '终端、文件操作等需登录后使用。',
      loginInProgress: '已有登录流程在等待输入：请在下方表单完成提交。',
      fUsername: '账号（用户名）',
      fPasswd: '密码',
      submitLogin: '登录',
      cancelLogin: '取消',
      waitingFlow: '正在等待登录流程就绪…',
      credentialRotation: '检测到凭据已失效：请重新输入账号密码完成轮换。',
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
      fRequestTimeoutMs: 'API 超时',
      fCheckIntervalMs: '登录检查间隔',
      fAutoApprovedOperations: '免审批操作项',
      fSftpMaxConcurrentTransfers: '并发传输上限',
      fSftpBatchMaxFiles: '单批文件数上限',
      fSftpBatchMaxMB: '单批大小上限（MB）',
      fSftpReadMaxKB: '读回内容上限（KB）',
      fSftpUploadWriteConcurrency: '单文件并行写入数',
      fSftpUploadChunkSizeBytes: '单文件写入块大小（字节）',
      fSftpDownloadReadConcurrency: '单文件下载读并发',
      fSftpWalkCap: '目录展开条目上限',
      fLocalFileRoots: '本地文件根目录（逗号分隔）',
      gActionOps: '实例操作（simpfun_action）',
      gSftpOps: 'SFTP 文件操作（变更类）',
      gTerminalOps: '终端实例授权',
      gPruneDone: '已自动移除 {n} 项失效授权。',
      gPruneHint: '失效实例的授权会在打开本页时自动移除。',
      gPruneHintAuth: '登录简幻欢后，打开本页将自动移除失效实例的授权。',
      gTerminalEmpty: '暂无实例授权：在终端卡片选择「总是允许」生成；可在此取消勾选撤销。',
      gExtraOps: '其他自定义 id（保留未知条目，不会被静默清除）',
      gGrantPlaceholder: '手动添加 id（如 terminal:exec:12345）',
      gGrantAdd: '添加',
      gInstRefresh: '刷新列表',
      gInstLoading: '实例列表获取中…',
      gInstAuth: '未登录或登录失效，请登录后使用。',
      gInstApi: '实例列表获取失败：可手动添加 id。',
      gInstNetwork: '实例列表获取失败（网络不可用）：可手动添加 id。',
      gInstUnsupported: '当前设置页环境无法获取实例列表：可手动添加 id。',
      gInstEmpty: '当前账号暂无实例。',
      gInstStale: '不在当前实例列表（可能已删除）：可取消勾选撤销。',
      hDocsOnlineBase: '在线维基索引文档地址，默认：https://legacy.simpdoc.top/llms.txt。',
      hRequestTimeoutMs: 'API 请求超时，单位为毫秒；非正数表示不设超时。',
      hCheckIntervalMs: '凭据有效性检查间隔，单位为毫秒；非正数停用周期检查。',
      hAutoApprovedOperations: '选择对应操作项。',
      hSftpBatchMaxFiles: '受限模式下单次批量传输允许处理的文件数量上限（单文件计为一项，超出在预检阶段拒绝且远程零写入）；Full access 不受此插件门槛限制。',
      hSftpBatchMaxMB: '受限模式下单次批量传输允许处理的总大小上限，单位为 MB（单文件同样受限，超出在预检阶段拒绝；下载按远端大小预检并逐字节计数）；Full access 不受此插件门槛限制。',
      hSftpMaxConcurrentTransfers: 'SFTP 同时使用的连接数上限，默认 4，最小 1。上传、下载、删除会在批内复用连接，名额用尽时排队等待。',
      hSftpReadMaxKB: 'SFTP read 单次读回内容的大小上限，单位 KB，范围 1–1024（默认 128）。超出会提示改用 download 操作；行数上限固定 1000。',
      hSftpUploadWriteConcurrency: '单个上传文件保持的并行 SFTP WRITE 请求数，范围 1–256（默认 64）。提高可改善高延迟网络吞吐，过高可能被远端限制。',
      hSftpUploadChunkSizeBytes: '单个 SFTP WRITE 块大小，单位字节，范围 1024–1048576（默认 32768）。部分 SFTP 服务对非默认块大小兼容性较差，失败时会回退串行模式。',
      hSftpDownloadReadConcurrency: '单个下载文件保持的并行 SFTP READ 请求数，范围 1–32（默认 8）。下载按 32 KiB 分片乱序写入本地临时文件，提高可改善高延迟网络的下载吞吐，过高可能被远端限制。',
      hSftpWalkCap: '批量上传/下载目录时，目录树展开的条目数量上限，范围 1–1000000（默认 100000）。超限会在审批前拒绝并提示缩小目录范围。',
      hLocalFileRoots: '受限模式下上传/下载允许访问的本地目录，逗号分隔；留空使用内置工作区、桌面和下载目录。目录外的文件/目录仍可经一次性授权卡上传（仅授权本次，不写入名单）。Full access 不受这些插件目录限制。',
    };

    /** 样式 token（带回退：token 改名只降级不破渲染；全部消费宿主 DSW 主题）。 */
    const TOKEN = {
      text: 'var(--dsw-alias-label-primary,#1f2328)',
      text2: 'var(--dsw-alias-label-secondary,#5c6570)',
      text3: 'var(--dsw-alias-label-tertiary,#8b93a1)',
      dimmed: 'var(--dsw-alias-label-dimmed,#8b93a1)',
      brand: 'var(--dsw-alias-brand-primary,#4f6ef7)',
      link: 'var(--dsw-alias-link,#4f6ef7)',
      hover: 'var(--dsw-alias-interactive-bg-hover,#2631481f)',
      card: 'var(--dsw-alias-settings-card-fill,#f3f4f6)',
      cardStroke: 'var(--dsw-alias-settings-card-stroke,#d9dce1)',
      radius: 'var(--dsw-radius-sm,8px)',
    };

    const cardStyle = {
      background: TOKEN.card,
      borderRadius: TOKEN.radius,
      padding: '12px 14px',
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
    };
    const sectionTitleStyle = { fontSize: 13, fontWeight: 600, color: TOKEN.text, margin: 0 };
    const rowStyle = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
    const hintStyle = { fontSize: 12, color: TOKEN.text3, lineHeight: 1.6, margin: 0 };
    const msgStyle = { fontSize: 12, lineHeight: 1.6, margin: 0 };
    const inputStyle = {
      font: 'inherit',
      fontSize: 13,
      color: TOKEN.text,
      background: 'transparent',
      border: '1px solid var(--dsw-alias-border-primary,#87909c)',
      borderRadius: 6,
      padding: '4px 8px',
      minWidth: 0,
    };
    /** 下拉框颜色由 simpfun-select 类按主题成对提供，这里只保留布局。 */
    const selectStyle = {
      font: 'inherit',
      fontSize: 13,
      borderRadius: 6,
      padding: '4px 24px 4px 8px',
      minWidth: 0,
    };
    const buttonBase = {
      font: 'inherit',
      fontSize: 13,
      cursor: 'pointer',
      borderRadius: 6,
      padding: '4px 12px',
      border: 'none',
    };
    const primaryButton = {
      ...buttonBase,
      color: 'var(--dsw-alias-label-primary-foreground,#fff)',
      background: 'var(--dsw-alias-button-primary-fill,#4f6ef7)',
    };
    const secondaryButton = { ...buttonBase, color: TOKEN.text2, background: 'transparent', border: '1px solid ' + TOKEN.hover };
    const detailCopyButton = {
      font: 'inherit',
      fontSize: 11,
      cursor: 'pointer',
      borderRadius: 5,
      padding: '1px 8px',
      marginLeft: 6,
      color: TOKEN.text2,
      background: 'transparent',
      border: '1px solid ' + TOKEN.hover,
    };
    /** 刷新按钮颜色由 simpfun-refresh 类按主题成对提供，这里只保留布局。 */
    const refreshButtonStyle = {
      font: 'inherit',
      fontSize: 13,
      cursor: 'pointer',
      borderRadius: 6,
      padding: '4px 12px',
    };

    /** 注入操作锁定覆盖层样式（幂等）：覆盖所在卡片拦截点击 + 环形加载动画。 */
    function ensureOverlayStyle() {
      if (typeof document === 'undefined') return;
      if (document.getElementById('simpfun-agent-overlay-style')) return;
      const el = document.createElement('style');
      el.id = 'simpfun-agent-overlay-style';
      el.textContent =
        '@keyframes simpfun-spin{to{transform:rotate(360deg)}}' +
        '.simpfun-spinner{width:20px;height:20px;border:3px solid var(--dsw-alias-border-l1,GrayText);' +
        'border-top-color:var(--dsw-alias-brand-primary,#4f6ef7);border-radius:50%;' +
        'animation:simpfun-spin .8s linear infinite;flex:none}' +
        '.simpfun-overlay{position:absolute;inset:0;z-index:5;display:flex;align-items:center;' +
        'justify-content:center;gap:8px;background:var(--dsw-alias-bg-layer-2,Canvas);opacity:.94;cursor:progress;user-select:none}';
      el.textContent +=
        '.simpfun-page{color-scheme:inherit;overflow-wrap:anywhere}' +
        '.simpfun-page button:disabled{opacity:.55;cursor:not-allowed}' +
        '.simpfun-page :is(button,input,select):focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4f6ef7);outline-offset:2px}' +
        '.simpfun-page button:not(.simpfun-refresh):hover:enabled{filter:brightness(.94)}' +
        '.simpfun-refresh{appearance:none;-webkit-appearance:none;color:var(--dsw-alias-label-primary-foreground,#fff) !important;background:var(--dsw-alias-button-primary-fill,#4f6ef7) !important;background-image:none !important;border:1px solid var(--dsw-alias-button-primary-fill,#4f6ef7) !important;box-shadow:none !important}' +
        '.simpfun-refresh:hover:enabled{filter:brightness(.94)}' +
        '.simpfun-refresh:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,Highlight);outline-offset:2px}' +
        '.simpfun-refresh:disabled{color:var(--dsw-alias-label-dimmed,GrayText) !important;background:var(--dsw-alias-interactive-bg-disabled,Canvas) !important;background-image:none !important;border-color:var(--dsw-alias-border-l1,GrayText) !important;cursor:not-allowed}' +
        '.simpfun-select{color-scheme:inherit;color:var(--dsw-alias-label-primary,CanvasText) !important;background:var(--dsw-alias-bg-layer-2,Canvas) !important;border:1px solid var(--dsw-alias-border-primary,GrayText) !important}' +
        '.simpfun-select:hover:enabled{border-color:var(--dsw-alias-brand-primary,Highlight) !important}' +
        '.simpfun-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,Highlight);outline-offset:2px}' +
        '.simpfun-select:disabled{color:GrayText !important;cursor:not-allowed}' +
        '.simpfun-select option{color:CanvasText;background:Canvas}' +
        '.simpfun-page input{box-sizing:border-box}' +
        '.simpfun-home{position:relative;display:flex;flex-direction:column;gap:16px;min-width:0;background:var(--dsw-alias-bg-base,Canvas)}' +
        '.simpfun-onboard-backdrop{position:absolute;inset:0;z-index:8;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--dsw-alias-overlay-fill,rgba(0,0,0,.45))}' +
        '.simpfun-hero{display:flex;flex-direction:column;gap:8px;min-width:0}' +
        '.simpfun-hero h1{margin:0;font-size:22px;color:var(--dsw-alias-label-primary,#1f2328)}' +
        '.simpfun-hero-id{margin:0;font-size:13px;color:var(--dsw-alias-label-secondary,#5c6570)}' +
        '.simpfun-chips{display:flex;flex-wrap:wrap;gap:6px}' +
        '.simpfun-chip{font-size:12px;color:var(--dsw-alias-label-secondary,#5c6570);background:var(--dsw-alias-settings-card-fill,#f3f4f6);border:1px solid var(--dsw-alias-settings-card-stroke,#d9dce1);border-radius:999px;padding:2px 10px}' +
        '.simpfun-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l2,#d9dce1);overflow-x:auto}' +
        '.simpfun-tab{font:inherit;font-size:13px;color:var(--dsw-alias-label-secondary,#5c6570);background:transparent;border:none;border-bottom:2px solid transparent;padding:6px 12px;cursor:pointer;flex:none}' +
        '.simpfun-tab:hover:enabled{color:var(--dsw-alias-label-primary,#1f2328);background:var(--dsw-alias-interactive-bg-hover,#2631481f)}' +
        '.simpfun-tab-active{color:var(--dsw-alias-brand-primary,#4f6ef7);border-bottom-color:var(--dsw-alias-brand-primary,#4f6ef7)}' +
        '.simpfun-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,Highlight);outline-offset:-2px}' +
        '.simpfun-panel{display:flex;flex-direction:column;gap:10px;min-width:0}' +
        '.simpfun-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}' +
        '.simpfun-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(280px,100%),1fr));gap:12px;min-width:0}' +
        '.simpfun-card{background:var(--dsw-alias-settings-card-fill,#f3f4f6);border:1px solid var(--dsw-alias-settings-card-stroke,#d9dce1);border-radius:var(--dsw-radius-md,12px);box-shadow:var(--dsw-shadow-lv1,none);padding:12px 14px;display:flex;flex-direction:column;gap:6px;min-width:0}' +
        '.simpfun-card strong{color:var(--dsw-alias-label-primary,#1f2328)}' +
        '.simpfun-modal-backdrop{position:fixed;inset:0;z-index:6;display:flex;align-items:center;justify-content:center;padding:16px;background:var(--dsw-alias-overlay-fill,rgba(0,0,0,.45))}' +
        '.simpfun-modal{background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText);border:1px solid var(--dsw-alias-settings-card-stroke,#d9dce1);border-radius:var(--dsw-radius-md,12px);box-shadow:var(--dsw-shadow-lv1,none);max-height:80vh;max-width:560px;width:100%;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:8px;min-width:0;overflow-wrap:anywhere}' +
        '.simpfun-spec-card{background:var(--dsw-alias-settings-card-fill,#f3f4f6);border:1px solid var(--dsw-alias-settings-card-stroke,#d9dce1);border-radius:var(--dsw-radius-sm,8px);padding:10px 12px;display:flex;flex-direction:column;align-items:flex-start;gap:6px}' +
        '.simpfun-spec-point{font-size:13px;font-weight:600;line-height:1.5;margin:0;color:var(--dsw-alias-label-primary,#1f2328)}' +
        '.simpfun-spec-badge{display:inline-block;font-size:11px;font-weight:600;line-height:18px;padding:0 6px;border-radius:4px;color:var(--dsw-alias-label-primary-foreground,#fff);background:var(--dsw-alias-button-primary-fill,#4f6ef7)}' +
        '.simpfun-spec-line{display:flex;flex-wrap:wrap;gap:2px 12px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5c6570)}' +
        '@media (max-width: 720px){.simpfun-home{gap:12px}.simpfun-hero h1{font-size:19px}}';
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
            if (alive && currentRevision === revision.current && body && body.ok === true) setSnap(body);
          } catch {
            // 网络抖动：保留上次值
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

    /** 首访三步引导弹窗：强制遮罩冻结插件界面全部交互；阅读满 10 秒后「我已理解」解锁，
     *  点击写入标记并关闭（localStorage 不可用则每次显示）。 */
    function OnboardingCard({ t, onClose }) {
      const [remaining, setRemaining] = useState(() => Math.ceil(ONBOARD_LOCK_MS / 1000));
      useEffect(() => {
        if (remaining <= 0) return undefined;
        const timer = setTimeout(() => setRemaining(r => r - 1), 1000);
        return () => clearTimeout(timer);
      }, [remaining]);
      return h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': t('onbTitle'),
        className: 'simpfun-onboard-backdrop',
      },
      h('div', { style: { ...cardStyle, maxWidth: 640, width: '100%', margin: 0, padding: '20px 24px', gap: 10, background: 'var(--dsw-alias-bg-layer-2,Canvas)' } },
        h('h4', { style: { ...sectionTitleStyle, fontSize: 15 } }, t('onbTitle')),
        h('p', { style: { ...hintStyle, fontSize: 13, lineHeight: 1.7 } }, t('onbStep1')),
        h('p', { style: { ...hintStyle, fontSize: 13, lineHeight: 1.7 } }, t('onbStep2')),
        h('p', { style: { ...hintStyle, fontSize: 13, lineHeight: 1.7 } }, t('onbStep3')),
        h('div', { style: rowStyle },
          h('button', {
            type: 'button',
            style: primaryButton,
            disabled: remaining > 0,
            onClick: onClose,
          }, remaining > 0 ? `${t('onbDone')}（${remaining} 秒后可点击）` : t('onbDone')),
        ),
      ),
      );
    }

    /** 账号卡：欢迎区 + 账号概览 + 状态行 + 页内登录表单（零弹窗）/登出按钮。 */
    function AccountCard({ t, op, setOp, overviewAccount, overviewStatus, onLoggedOut, onLoginStateChange }) {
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
        if ((previous && identity(previous) !== identity(status)) || (status.state === 'valid' && previous?.state !== 'valid')) {
          // 登录态翻转（含未登录→已登录）：通知主页重拉总览投影，顶部 chips/身份行即时跟随。
          if (onLoginStateChange) onLoginStateChange(status.state);
          invalidateLogin();
          setOp(null);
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
      }[state] || t('stateLoading');

      // 身份信息优先取状态轮询，回退到总览投影，保证顶部只展示一次。
      const identityName = (snap && snap.username) || (overviewAccount && overviewAccount.username) || '';
      const identityUid = (snap && snap.uid) || (overviewAccount ? overviewAccount.id : '');
      const who = identityName ? '：' + identityName + (identityUid ? '（UID ' + identityUid + '）' : '') : '';
      const lastChecked = snap && snap.lastCheckedAt ? new Date(snap.lastCheckedAt).toLocaleString() : t('never');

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
            // 同步丢弃主页总览投影（积分/身份行/实例列表），避免登出后残留旧账号数据。
            if (onLoggedOut) onLoggedOut();
          } else {
            setMsg((body && body.error) || t('reqFailed'));
          }
        } catch {
          if (activeLogin(epoch)) setMsg(t('reqFailed'));
        } finally {
          if (activeLogin(epoch)) setOp(null);
        }
      }

      return h('div', { style: { ...cardStyle, position: 'relative' }, className: 'simpfun-hero' },
        h('h1', null, t('welcome')),
        overviewAccount
          ? h('div', { className: 'simpfun-chips' },
            ...[['point', '积分'], ['diamond', '钻石'], ['verified', '已验证'], ['is_pro', 'Pro 会员']].map(([key, label]) =>
              h('span', { key, className: 'simpfun-chip' }, label + ' · ' + displayValue(t, overviewAccount[key]))),
          )
          : h('p', { className: 'simpfun-hero-id', role: 'status' }, overviewStatus),
        h('h4', { style: sectionTitleStyle }, t('accountTitle')),
        h('div', { style: { ...rowStyle, color: TOKEN.text, fontSize: 13 } },
          h('strong', null, stateLabel), who ? h('span', null, who) : null,
          h('span', { style: { ...hintStyle, marginLeft: 'auto' } }, t('lastChecked') + '：' + lastChecked),
        ),
        snap && snap.statusDetail ? h('p', { style: hintStyle }, String(snap.statusDetail)) : null,
        formMode ? [
          h('p', { key: 'prompt-line', style: msgStyle }, promptMsg || t('waitingFlow')),
          h('form', {
            key: 'login-form',
            onSubmit: (event) => { event.preventDefault(); onLoginFormSubmit(); },
            style: { display: 'flex', flexDirection: 'column', gap: 8 },
          },
            h('label', { style: { ...hintStyle, display: 'flex', flexDirection: 'column', gap: 4 } },
              t('fUsername'),
              h('input', {
                style: inputStyle, type: 'text', value: username, autoComplete: 'username',
                disabled: anyBusy,
                onChange: (event) => setUsername(event.target.value),
              }),
            ),
            h('label', { style: { ...hintStyle, display: 'flex', flexDirection: 'column', gap: 4 } },
              t('fPasswd'),
              h('input', {
                style: inputStyle, type: 'password', value: passwd, autoComplete: 'current-password',
                disabled: anyBusy,
                onChange: (event) => setPasswd(event.target.value),
              }),
            ),
            h('div', { style: rowStyle },
              h('button', { type: 'submit', style: primaryButton, disabled: anyBusy }, t('submitLogin')),
              h('button', { type: 'button', style: secondaryButton, disabled: anyBusy, onClick: onCancelLogin }, t('cancelLogin')),
            ),
          ),
          noticeLines.length ? h('div', { key: 'notices' },
            noticeLines.map((line, index) => h('p', { key: index, style: msgStyle }, line))) : null,
        ] : [
          h('div', { key: 'actions', style: rowStyle },
            state !== 'valid' ? h('button', {
              type: 'button', style: primaryButton, disabled: anyBusy || confirmLogout, onClick: startLogin,
            }, t('login')) : null,
            state === 'valid' || state === 'invalid' || state === 'blocked' || state === 'unknown'
              ? h('button', {
                type: 'button',
                style: confirmLogout ? primaryButton : secondaryButton,
                disabled: anyBusy,
                onClick: onLogout,
              }, confirmLogout ? t('logoutConfirm') : t('logout'))
              : null,
          ),
          h('p', { key: 'hint', style: hintStyle }, t('loginHint')),
        ],
        msg ? h('p', { style: msgStyle }, msg) : null,
        selfBusy ? h('div', { key: 'overlay', className: 'simpfun-overlay' },
          h('div', { className: 'simpfun-spinner' }),
          h('span', { style: { ...msgStyle, color: TOKEN.text, fontWeight: 600 } }, op.label),
        ) : null,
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
      'sftp:delete': '删除单个远程文件或空目录',
      'sftp:rename': '重命名远程文件',
    };

    /** 配置字段定义（顺序即表单顺序）。 */
    const FIELD_DEFS = [
      { key: 'docsOnlineBase', label: 'fDocsOnlineBase', help: 'hDocsOnlineBase', kind: 'text', panel: 'settings' },
      { key: 'requestTimeoutMs', label: 'fRequestTimeoutMs', help: 'hRequestTimeoutMs', kind: 'number', panel: 'settings' },
      { key: 'checkIntervalMs', label: 'fCheckIntervalMs', help: 'hCheckIntervalMs', kind: 'number', panel: 'settings' },
      { key: 'autoApprovedOperations', label: 'fAutoApprovedOperations', help: 'hAutoApprovedOperations', kind: 'multi', panel: 'settings' },
      { key: 'sftpMaxConcurrentTransfers', label: 'fSftpMaxConcurrentTransfers', help: 'hSftpMaxConcurrentTransfers', kind: 'number', default: 4, min: 1, panel: 'transfer' },
      { key: 'sftpBatchMaxFiles', label: 'fSftpBatchMaxFiles', help: 'hSftpBatchMaxFiles', kind: 'number', min: 1, default: 50, panel: 'transfer' },
      { key: 'sftpBatchMaxMB', label: 'fSftpBatchMaxMB', help: 'hSftpBatchMaxMB', kind: 'number', min: 1, default: 256, panel: 'transfer' },
      { key: 'sftpReadMaxKB', label: 'fSftpReadMaxKB', help: 'hSftpReadMaxKB', kind: 'number', default: 128, min: 1, max: 1024, panel: 'transfer' },
      { key: 'sftpUploadWriteConcurrency', label: 'fSftpUploadWriteConcurrency', help: 'hSftpUploadWriteConcurrency', kind: 'number', default: 64, min: 1, max: 256, panel: 'transfer' },
      { key: 'sftpUploadChunkSizeBytes', label: 'fSftpUploadChunkSizeBytes', help: 'hSftpUploadChunkSizeBytes', kind: 'number', default: 32768, min: 1024, max: 1048576, valueUnit: 'KiB', panel: 'transfer' },
      { key: 'sftpDownloadReadConcurrency', label: 'fSftpDownloadReadConcurrency', help: 'hSftpDownloadReadConcurrency', kind: 'number', default: 8, min: 1, max: 32, panel: 'transfer' },
      { key: 'sftpWalkCap', label: 'fSftpWalkCap', help: 'hSftpWalkCap', kind: 'number', default: 100000, min: 1, max: 1000000, panel: 'transfer' },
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
    function diffDraft(draft, value, t) {
      const ops = [];
      for (const def of FIELD_DEFS) {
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
          const list = String(draft[def.key] || '').split(',').map((s) => s.trim()).filter(Boolean);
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
    function ConfigCard({ t, configForms, op, setOp, fields }) {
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
      const selfBusy = !!op && op.card === 'config';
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

      // 终端授权组：挂载即取一次实例列表（TTL 缓存去重；无 fetch 环境降级为手动添加）。
      const [instances, setInstances] = useState({ status: 'idle', instances: [], reason: '', msg: '' });
      useEffect(() => {
        if (typeof fetch !== 'function') {
          setInstances({ status: 'unavailable', instances: [], reason: 'unsupported', msg: '' });
          return undefined;
        }
        let active = true;
        void loadInstances(false).then((data) => {
          if (active) setInstances(data);
        });
        return () => {
          active = false;
        };
      }, []);

      async function onRefreshInstances() {
        setInstances({ status: 'loading', instances: [], reason: '', msg: '' });
        setInstances(await loadInstances(true));
      }

      if (formState.status === 'service-unavailable') {
        return h('div', { style: cardStyle },
          h('h4', { style: sectionTitleStyle }, t('configTitle')),
          h('p', { style: hintStyle }, t('cfgUnavailable')),
        );
      }
      if (formState.status === 'form-unavailable') {
        return h('div', { style: cardStyle },
          h('h4', { style: sectionTitleStyle }, t('configTitle')),
          h('p', { style: hintStyle }, t('cfgFormUnavailable')),
        );
      }
      if (formState.status === 'snapshot-unavailable') {
        return h('div', { style: cardStyle },
          h('h4', { style: sectionTitleStyle }, t('configTitle')),
          h('p', { style: hintStyle }, t('cfgSnapshotUnavailable')),
        );
      }
      if (formState.status === 'loading' || !value) {
        return h('div', { style: cardStyle },
          h('h4', { style: sectionTitleStyle }, t('configTitle')),
          h('p', { style: hintStyle }, t('cfgLoading')),
        );
      }

      const writable = !!snap.writable;

      function updateDraft(patch) {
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
        setOp({ card: 'config', label: t('opReset') });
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
        if (anyBusy) return;
        setMsg(null);
        if (!draft) return;
        const { ops, error } = diffDraft(draft, value, t);
        if (error) {
          setMsg(error);
          return;
        }
        if (ops.length === 0) {
          setMsg(t('noChanges'));
          return;
        }
        setOp({ card: 'config', label: t('opSave') });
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

      function renderField(def, label) {
        if (def.kind === 'bool') {
          return h('div', { key: def.key, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: rowStyle },
              h('input', {
                type: 'checkbox',
                checked: !!(draft && draft[def.key]),
                disabled: !writable || anyBusy,
                onChange: (e) => updateDraft({ [def.key]: e.target.checked }),
              }),
              label,
            ),
            h('p', { style: hintStyle }, t(def.help)),
          );
        }
        if (def.kind === 'select') {
          return h('div', { key: def.key, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            label,
            h('select', {
              className: 'simpfun-select',
              style: selectStyle,
              value: (draft && draft[def.key]) || 'auto',
              disabled: !writable || anyBusy,
              onChange: (e) => updateDraft({ [def.key]: e.target.value }),
            }, def.options.map((opt) => h('option', { key: opt, value: opt }, opt))),
            h('p', { style: hintStyle }, t(def.help)),
          );
        }
        if (def.kind === 'multi') {
          const addKey = `${def.key}:add`;
          const list = Array.isArray(draft && draft[def.key]) ? draft[def.key] : [];
          const addValue = draft ? String(draft[addKey] ?? '') : '';
          const toggleGrant = (id) => {
            updateDraft({
              [def.key]: list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id],
            });
          };
          const addGrant = () => {
            const raw = addValue.trim();
            if (!raw) return;
            updateDraft(list.includes(raw)
              ? { [addKey]: '' }
              : { [def.key]: [...list, raw], [addKey]: '' });
          };
          const grantCheckbox = (id, note) => h('label', {
            key: id,
            style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: TOKEN.text },
          },
          h('input', {
            type: 'checkbox',
            checked: list.includes(id),
            disabled: !writable || anyBusy,
            onChange: () => toggleGrant(id),
          }),
          h('span', null, id),
          (note ?? GRANT_ZH[id]) ? h('span', { style: { color: TOKEN.text3 } }, note ?? GRANT_ZH[id]) : null,
          );
          const terminalEntries = list.filter((id) => id.startsWith(TERMINAL_GRANT_PREFIX));
          const extraEntries = list.filter((id) => !GRANT_CATALOG.some((group) => group.ids.includes(id))
            && !id.startsWith(TERMINAL_GRANT_PREFIX));
          const fetchedInstances = instances.status === 'ready' ? instances.instances : [];
          const fetchedGrantIds = new Set(fetchedInstances.map((ins) => `terminal:exec:${ins.id}`));
          const draftOnlyTerminal = terminalEntries.filter((id) => !fetchedGrantIds.has(id));
          const terminalHint = instances.status === 'ready'
            ? (fetchedInstances.length ? null : t('gInstEmpty'))
            : instances.status === 'loading' ? t('gInstLoading')
              : instances.status === 'unavailable'
                ? (instances.reason === 'auth' ? t('gInstAuth')
                  : instances.reason === 'network' ? t('gInstNetwork')
                    : instances.reason === 'unsupported' ? t('gInstUnsupported')
                      : t('gInstApi') + (instances.msg ? `（${instances.msg}）` : ''))
                : null;
          const addDisabled = !writable || anyBusy || addValue.trim() === '';
          return h('div', { key: def.key, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            label,
            ...GRANT_CATALOG.map((group) => h('div', { key: group.key, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('p', { style: { ...hintStyle, fontWeight: 600 } }, t(group.key)),
              h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px' } },
                group.ids.map((id) => grantCheckbox(id)),
              ),
            )),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: rowStyle },
                h('p', { style: { ...hintStyle, fontWeight: 600 } }, t('gTerminalOps')),
                h('button', {
                  type: 'button',
                  className: 'simpfun-refresh',
                  style: { ...refreshButtonStyle, padding: '2px 10px', fontSize: 12 },
                  disabled: !writable || anyBusy || instances.status === 'loading' || typeof fetch !== 'function',
                  onClick: () => void onRefreshInstances(),
                }, t('gInstRefresh')),
              ),
              h('p', { style: hintStyle }, instances.status === 'unavailable' && instances.reason === 'auth'
                ? t('gPruneHintAuth')
                : t('gPruneHint')),
              instances.status === 'ready' && instances.pruned > 0
                ? h('p', { style: msgStyle }, t('gPruneDone').replace('{n}', String(instances.pruned)))
                : null,
              instances.status === 'ready' && fetchedInstances.length
                ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px' } },
                  fetchedInstances.map((ins) => grantCheckbox(`terminal:exec:${ins.id}`, ins.name || null)))
                : null,
              draftOnlyTerminal.length
                ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px' } },
                  draftOnlyTerminal.map((id) => grantCheckbox(id, instances.status === 'ready' ? t('gInstStale') : null)))
                : null,
              !terminalEntries.length && !fetchedInstances.length && terminalHint
                ? h('p', { style: hintStyle }, terminalHint)
                : null,
              terminalEntries.length && terminalHint
                ? h('p', { style: hintStyle }, terminalHint)
                : null,
              terminalEntries.length && !terminalHint && !fetchedInstances.length
                ? h('p', { style: hintStyle }, t('gTerminalEmpty'))
                : null,
            ),
            extraEntries.length ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('p', { style: { ...hintStyle, fontWeight: 600 } }, t('gExtraOps')),
              h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px' } },
                extraEntries.map((id) => grantCheckbox(id)),
              ),
            ) : null,
            h('div', { style: rowStyle },
              h('input', {
                style: { ...inputStyle, flex: 1, minWidth: 0 },
                type: 'text',
                placeholder: t('gGrantPlaceholder'),
                value: addValue,
                disabled: !writable || anyBusy,
                onChange: (e) => updateDraft({ [addKey]: e.target.value }),
              }),
              h('button', {
                type: 'button',
                style: { ...primaryButton, padding: '4px 12px' },
                disabled: addDisabled,
                onClick: addGrant,
              }, t('gGrantAdd')),
            ),
            h('p', { style: hintStyle }, t(def.help)),
          );
        }
        return h('div', { key: def.key, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          label,
          h('input', {
            style: { ...inputStyle, width: '100%' },
            type: def.kind === 'number' ? 'text' : 'text',
            value: (draft && draft[def.key]) ?? '',
            disabled: !writable || anyBusy,
            onChange: (e) => updateDraft({ [def.key]: e.target.value }),
          }),
          h('p', { style: hintStyle }, t(def.help)),
        );
      }

      return h('div', { style: { ...cardStyle, position: 'relative' } },
        h('h4', { style: sectionTitleStyle }, t('configTitle')),
        !writable ? h('p', { style: hintStyle }, t('cfgReadonly')) : null,
        h('p', { style: hintStyle }, '配置在下次操作生效。连接上限建议 1–4，单文件并行写请求会叠加资源开销。删除独占同一实例，其他批次共享槽位，取消会释放资源。'),
        ...fields.map((def) => {
          const label = def.default !== undefined ? h('div', { style: { ...rowStyle, fontSize: 12 } },
            h('label', { style: { color: TOKEN.text2 } }, t(def.label),
              h('span', null, def.valueUnit === 'KiB'
                ? '默认 ' + showKiB(def.default) + ' · 当前 ' + showKiB(value[def.key] ?? def.default)
                : '默认 ' + def.default + ' · 当前 ' + (value[def.key] ?? def.default))),
            h('button', {
              type: 'button',
              style: { ...secondaryButton, padding: '2px 8px', fontSize: 12 },
              'data-reset-key': def.key,
              disabled: !writable || anyBusy,
              onClick: () => void onReset([def.key]),
            }, t('resetField')),
          ) : h('label', { style: { ...rowStyle, fontSize: 12, color: TOKEN.text2 } }, t(def.label));
          return renderField(def, label);
        }),
        h('div', { style: rowStyle },
          h('button', { type: 'button', style: primaryButton, disabled: !writable || anyBusy, onClick: onSave }, t('save')),
        ),
        msg ? h('p', { style: msgStyle }, msg) : null,
        selfBusy ? h('div', { key: 'overlay', className: 'simpfun-overlay' },
          h('div', { className: 'simpfun-spinner' }),
          h('span', { style: { ...msgStyle, color: TOKEN.text, fontWeight: 600 } }, op.label),
        ) : null,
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
      return v == null ? t('unknown') : typeof v === 'boolean' ? (v ? '是' : '否') : String(v);
    }
    /** 总览与实例状态文案：取消或超时按加载中处理（与账号 loading 模式一致），真实失败显示原因。 */
    function overviewMessage(t, result) {
      return !result ? t('stateLoading')
        : result.ok ? t('updated') + ' ' + new Date(result.fetchedAt).toLocaleString()
          : result.reason === 'cancelled' ? t('stateLoading')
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
    async function copyPlainText(value) {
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
        document.body.appendChild(area);
        area.select();
        return document.execCommand('copy') === true;
      } catch {
        return false;
      } finally {
        if (area && area.parentNode) area.parentNode.removeChild(area);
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
      useEffect(() => () => {
        aliveRef.current = false;
        clearTimeout(copyTimer.current);
      }, []);
      async function onCopyRow(key, value) {
        const ok = await copyPlainText(value);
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
      useEffect(() => {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
        const onKey = event => {
          if (event && event.key === 'Escape') onClose();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [onClose]);

      const backdrop = h('div', { className: 'simpfun-modal-backdrop', onClick: onClose },
        h('div', {
          className: 'simpfun-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'simpfun-detail-title',
          onClick: event => event.stopPropagation(),
        },
        h('h4', { id: 'simpfun-detail-title', style: sectionTitleStyle }, instanceName),
        view.phase === 'loading'
          ? h('p', { style: msgStyle }, t('detailLoading'))
          : view.phase === 'failed'
            ? h('p', { style: msgStyle }, t('detailFailed') + '：' + detailFailureText(t, view.failure))
            : null,
        view.phase === 'ready' ? (() => {
          const game = view.detail.game || {};
          const traffic = view.detail.traffic || {};
          const spec = view.detail.spec || {};
          const ports = Array.isArray(view.detail.ports) ? view.detail.ports : [];
          const access = view.detail.access;
          const uuid = view.detail.uuid != null && view.detail.uuid !== '' ? String(view.detail.uuid) : null;
          const accessIp = access && access.ip != null && access.ip !== '' ? String(access.ip) : null;
          const accessPort = access && access.port != null && access.port !== '' ? String(access.port) : null;
          const rows = [
            [t('detailId'), displayValue(t, view.detail.id)],
            [t('detailUuid'), displayValue(t, uuid), uuid],
            [t('detailDisk'), '已使用 ' + formatBytes(t, view.detail.diskBytes)
              + ' / 免费最大 ' + unitValue(t, spec.diskGb != null ? spec.diskGb : view.detail.diskTotal, 'GB')],
            [t('detailTraffic'), '剩余 ' + formatBytes(t, traffic.remainBytes)
              + ' / 每日免费 ' + unitValue(t, traffic.planGb, 'GB')],
            [t('detailImage'), displayValue(t, game.name) + ' - ' + displayValue(t, game.kind) + ' - ' + displayValue(t, game.version)],
            [t('detailPorts'), ports.length
              ? ports.map(port => displayValue(t, port && typeof port === 'object' ? port.port : port)
                + (port && port.isDefault === true ? t('detailPortDefault') : '')).join(' / ')
              : displayValue(t, null)],
            [t('detailAccess'), displayValue(t, accessIp), accessIp],
            [t('detailAccessPort'), displayValue(t, accessPort), accessPort],
          ];
          return [
            ...rows.map(([label, value, copyValue]) => h('p', { key: label, style: msgStyle },
              label + '：' + value,
              copyValue != null
                ? h('button', {
                  type: 'button',
                  style: detailCopyButton,
                  onClick: () => onCopyRow(label, copyValue),
                }, copyNote && copyNote.key === label
                  ? (copyNote.ok ? t('detailCopied') : t('detailCopyError'))
                  : t('detailCopy'))
                : null,
            )),
            h('div', { key: 'detail-spec', style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
              h('p', { style: msgStyle }, t('detailKind')),
              h('div', { className: 'simpfun-spec-card' },
                h('p', { className: 'simpfun-spec-point' }, unitValue(t, spec.point, ' 积分/天')),
                h('span', { className: 'simpfun-spec-badge' }, displayValue(t, spec.grade)),
                h('div', { className: 'simpfun-spec-line' },
                  h('span', null, 'CPU：' + unitValue(t, spec.cpu, '核')),
                  h('span', null, '内存：' + unitValue(t, spec.ram, 'G')),
                ),
                h('div', { className: 'simpfun-spec-line' },
                  h('span', null, '硬盘：' + unitValue(t, spec.diskGb, 'GB')),
                  h('span', null, '流量：' + unitValue(t, spec.trafficGb, 'GB')),
                ),
              ),
            ),
          ];
        })() : null,
        h('div', { style: rowStyle },
          h('button', { type: 'button', style: secondaryButton, onClick: onClose }, t('detailClose')),
        ),
        ),
      );
      return backdrop;
    }

    /** 实例面板：刷新/冷却/筛选/排序工具行 + 响应式卡片网格；卡片详情按钮经 onDetail 打开弹窗。 */
    function InstancePanel({ t, data, busy, remaining, filter, setFilter, sort, setSort, refresh, cancel, onDetail }) {
      const all = (data.instances?.ok ? data.instances : data.instances?.previous)?.instances || [];
      const list = all.filter(item => !filter || startupStateText(t, item) === filter);
      list.sort((a, b) => sort === 'expiry'
        ? ((Date.parse(a.endtime) || Infinity) - (Date.parse(b.endtime) || Infinity))
          || String(a.id).localeCompare(String(b.id))
        : String(a.name || a.id).localeCompare(String(b.name || b.id)));
      return h('div', {
        role: 'tabpanel',
        id: 'simpfun-panel-instances',
        'aria-labelledby': 'simpfun-tab-instances',
        className: 'simpfun-panel',
        tabIndex: 0,
      },
      h('div', { className: 'simpfun-toolbar' },
        h('button', {
          type: 'button',
          className: 'simpfun-refresh',
          style: refreshButtonStyle,
          disabled: busy || remaining > 0,
          onClick: refresh,
        }, t('refresh')),
        busy ? h('button', { type: 'button', style: secondaryButton, onClick: cancel }, t('cancelLogin')) : null,
        remaining ? h('p', { role: 'status', style: hintStyle }, t('cooldown') + ' ' + remaining + ' s') : null,
        h('select', {
          className: 'simpfun-select',
          style: selectStyle,
          value: filter,
          'aria-label': t('filterState'),
          onChange: e => setFilter(e.target.value),
        }, h('option', { value: '' }, t('filterState')),
          ...[...new Set(all.map(item => startupStateText(t, item)).filter(Boolean))].map(state => h('option', {
            key: state,
            value: state,
          }, state))),
        h('select', {
          className: 'simpfun-select',
          style: selectStyle,
          value: sort,
          'aria-label': t('sort'),
          onChange: e => setSort(e.target.value),
        }, h('option', { value: 'name' }, t('sortName')), h('option', { value: 'expiry' }, t('sortExpiry'))),
      ),
      h('div', { role: 'status', style: rowStyle },
        busy && !(data.instances?.ok ? data.instances : data.instances?.previous)
          ? h('div', { className: 'simpfun-spinner', style: { width: 14, height: 14, borderWidth: 2 }, 'aria-hidden': 'true' })
          : null,
        h('p', { style: hintStyle }, overviewMessage(t, data.instances)),
      ),
      data.instances && !list.length ? h('p', { style: hintStyle }, t('emptyInstances')) : null,
      h('div', { className: 'simpfun-grid' },
        ...list.map(item => h('article', { key: item.id, className: 'simpfun-card' },
          h('strong', null, item.name || item.id),
          h('p', { style: hintStyle }, 'ID ' + item.id + ' · ' + t('startupState') + '：' + startupStateText(t, item)),
          h('p', { style: hintStyle }, 'CPU ' + displayValue(t, item.cpu) + ' 核 · 内存 ' + displayValue(t, item.ram)
            + ' GB · 磁盘 ' + displayValue(t, item.disk) + ' GB'),
          h('div', { style: rowStyle },
            h('button', {
              type: 'button',
              style: secondaryButton,
              onClick: () => onDetail?.(item.id),
            }, t('detailEntry')),
          ),
        ))),
      );
    }

    /** 文件传输面板：SFTP/传输相关配置字段平铺展示。 */
    function TransferPanel({ t, configForms, op, setOp }) {
      return h('div', {
        role: 'tabpanel',
        id: 'simpfun-panel-transfer',
        'aria-labelledby': 'simpfun-tab-transfer',
        className: 'simpfun-panel',
        tabIndex: 0,
      },
      h(ConfigCard, { t, configForms, op, setOp, fields: TRANSFER_FIELD_DEFS }),
      );
    }

    /** 设置面板：非传输类配置（账号卡常驻主页顶部，不在这里）。 */
    function SettingsPanel({ t, configForms, op, setOp }) {
      return h('div', {
        role: 'tabpanel',
        id: 'simpfun-panel-settings',
        'aria-labelledby': 'simpfun-tab-settings',
        className: 'simpfun-panel',
        tabIndex: 0,
      },
      h(ConfigCard, { t, configForms, op, setOp, fields: SETTING_FIELD_DEFS }),
      );
    }

    /**
     * 桌面主页：欢迎区 + 账号卡 + 实例/文件传输/设置标签页；实例详情弹窗在主页顶层渲染。
     * 请求生命周期沿用总览约束：合并/取消/换号丢弃/冷却；标签切换不重复 fetch。
     */
    function DesktopHome({ t, configForms }) {
      const [data, setData] = useState({});
      const [busy, setBusy] = useState(false);
      const [filter, setFilter] = useState('');
      const [sort, setSort] = useState('name');
      const [clock, setClock] = useState(Date.now());
      const [tab, setTab] = useState(TAB_INSTANCES);
      const [op, setOp] = useState(null);
      const [detailId, setDetailId] = useState(null);
      // 首访引导：惰性初始化读 localStorage 标记（读取失败降级为每次显示）。
      const [showOnboarding, setShowOnboarding] = useState(() => !readOnboarded());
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
      async function refresh() {
        if (locked.current || Date.now() < until) return;
        locked.current = true;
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
          if (resultIdentity && (identityChanged || resultIdentity !== identityRef.current)) {
            identityRef.current = resultIdentity;
            setData({
              [kind]: result,
              [kind === 'account' ? 'instances' : 'account']: { ok: false, reason: 'cancelled', msg: '' },
            });
            return;
          }
          setData(old => ({
            ...old,
            [kind]: result.ok
              ? result
              : { ...result, previous: old[kind]?.ok ? old[kind] : old[kind]?.previous },
          }));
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
      const heroStatus = account ? null
        : accountState && !accountState.ok ? overviewMessage(t, accountState) : t('stateLoading');
      const allInstances = (data.instances?.ok ? data.instances : data.instances?.previous)?.instances || [];
      const detailInstance = detailId != null
        ? allInstances.find(item => String(item.id) === String(detailId))
        : null;
      const detailName = detailInstance && detailInstance.name ? detailInstance.name : String(detailId);
      const tabs = [
        { key: TAB_INSTANCES, label: t('tabInstances') },
        { key: TAB_TRANSFER, label: t('tabTransfer') },
        { key: TAB_SETTINGS, label: t('tabOther') },
      ];
      return h('section', { className: 'simpfun-page simpfun-home', style: { color: TOKEN.text } },
        showOnboarding ? h(OnboardingCard, {
          t,
          onClose: () => { markOnboarded(); setShowOnboarding(false); },
        }) : null,
        h(AccountCard, { t, op, setOp, overviewAccount: account, overviewStatus: heroStatus,
          onLoggedOut: () => {
            // 先作废在途总览刷新（迟到的 valid 响应不得把刚清空的投影写回），再清投影。
            cancel();
            setData({ account: { ok: false, reason: 'auth' }, instances: { ok: false, reason: 'auth' } });
          },
          onLoginStateChange: (state) => { if (state === 'valid') void refresh(); } }),
        h('div', { role: 'tablist', 'aria-label': t('overview'), className: 'simpfun-tabs' },
          ...tabs.map(item => h('button', {
            key: item.key,
            type: 'button',
            role: 'tab',
            id: 'simpfun-tab-' + item.key,
            'aria-selected': tab === item.key,
            'aria-controls': 'simpfun-panel-' + item.key,
            className: 'simpfun-tab' + (tab === item.key ? ' simpfun-tab-active' : ''),
            onClick: () => setTab(item.key),
          }, item.label)),
        ),
        tab === TAB_INSTANCES ? h(InstancePanel, {
          t, data, busy, remaining, filter, setFilter, sort, setSort, refresh, cancel, onDetail: setDetailId,
        }) : tab === TAB_TRANSFER ? h(TransferPanel, { t, configForms, op, setOp })
          : h(SettingsPanel, { t, configForms, op, setOp }),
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
        return h('div', { style: { padding: 16, overflow: 'auto', height: '100%' } },
          h(DesktopHome, { t, configForms: ctx.configForms }));
      }
      ctx.slots.inject('sidebar.panellist', () => {
        const offMain = ctx.slots.register({ name: 'main', key: 'simpfun-agent', locale: NS }, Page);
        const offRow = ctx.slots.register({ name: 'sidebar.panellist', id: 'simpfun-agent', order: 110, label: () => t('nav'), locale: NS }, () => h('span', null, 'S'));
        return () => { offRow?.(); offMain?.(); };
      });
    }

    return { inject, apply, grantCatalog: { action: ACTION_GRANT_IDS, sftp: SFTP_GRANT_IDS } };
  },
});
