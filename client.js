/**
 * dsh-simpfun-helper — Web 客户端模块：设置页「简幻欢」标签页。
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

    const zh = {
      nav: '简幻欢',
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
      loginHint: '点击登录在本页展开表单；凭据只提交给本机插件进程完成授权。',
      loginInProgress: '已有登录流程在等待输入：请在下方表单完成提交。',
      fUsername: '账号（用户名）',
      fPasswd: '密码',
      submitLogin: '提交并登录',
      cancelLogin: '取消',
      waitingFlow: '正在等待登录流程就绪…',
      credentialRotation: '检测到凭据已失效：请重新输入账号密码完成轮换。',
      alreadyLoggedIn: '已经登录，无需重复操作。',
      logoutDone: '已退出登录并清除本机 SFTP 连接缓存。',
      reqFailed: '请求失败，请稍后重试。',
      opLogin: '正在登录…',
      opSubmit: '正在提交凭据…',
      opCancel: '正在取消登录…',
      opLogout: '正在退出登录…',
      opSave: '正在保存配置…',
      opWaiting: '正在等待登录完成…',
      cfgUnavailable: '配置编辑不可用：当前设置页未提供配置表单服务。',
      cfgFormUnavailable: '配置表单不可用：未找到简幻欢助手的配置表单。',
      cfgLoading: '配置读取中…',
      cfgSnapshotUnavailable: '配置暂不可读：无法取得有效配置快照，请刷新设置页后重试。',
      cfgReadonly: '当前环境为只读配置。',
      save: '保存',
      saved: '已保存。',
      saveRefused: '保存被拒绝：配置可能已被并发修改，草稿已保留，请刷新后重试。',
      noChanges: '没有需要保存的修改。',
      badNumber: '数值字段格式不正确：',
      fDocsOnlineBase: '在线维基地址',
      fDocsOnlineTtlMs: '在线缓存有效期（毫秒）',
      fRequestTimeoutMs: 'API 超时（毫秒）',
      fCheckIntervalMs: '凭据校验间隔（毫秒）',
      fAutoApprovedOperations: '免审批操作 id（逗号分隔）',
      fSftpBatchMaxFiles: '单批文件数上限',
      fSftpBatchMaxMB: '单批大小上限（MB）',
      fLocalFileRoots: '本地文件根目录（逗号分隔）',
      hDocsOnlineBase: '在线社区维基的 HTTPS 基地址；文档检索只使用在线源。',
      hDocsOnlineTtlMs: '在线索引与页面缓存时长，单位为毫秒。',
      hRequestTimeoutMs: 'API 请求超时，单位为毫秒；非正数表示不设超时。',
      hCheckIntervalMs: '凭据有效性检查间隔，单位为毫秒；非正数停用周期检查。',
      hAutoApprovedOperations: '输入操作 id 并用逗号分隔，条目首尾空格会被去除；留空表示不自动批准。路径不会加入名单，上传和下载仍逐次确认。',
      hSftpBatchMaxFiles: '单次批量传输允许处理的文件数量上限（预留：当前按单文件执行）。',
      hSftpBatchMaxMB: '单次批量传输允许处理的总大小上限，单位为 MB。',
      hLocalFileRoots: '上传和下载可访问的本地目录，逗号分隔；留空使用内置的工作区、桌面和下载目录。',
    };

    /** 样式 token（带回退：token 改名只降级不破渲染）。 */
    const TOKEN = {
      text: 'var(--dsw-alias-label-primary,#1f2328)',
      text2: 'var(--dsw-alias-label-secondary,#5c6570)',
      text3: 'var(--dsw-alias-label-tertiary,#8b93a1)',
      brand: 'var(--dsw-alias-brand-primary,#4f6ef7)',
      hover: 'var(--dsw-alias-interactive-bg-hover,#2631481f)',
      card: 'var(--dsw-alias-bg-layer-2,#f3f4f6)',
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
      border: '1px solid ' + TOKEN.hover,
      borderRadius: 6,
      padding: '4px 8px',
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
    const primaryButton = { ...buttonBase, color: '#fff', background: TOKEN.brand };
    const secondaryButton = { ...buttonBase, color: TOKEN.text2, background: 'transparent', border: '1px solid ' + TOKEN.hover };

    /** 注入操作锁定覆盖层样式（幂等）：覆盖所在卡片拦截点击 + 环形加载动画。 */
    function ensureOverlayStyle() {
      if (typeof document === 'undefined') return;
      if (document.getElementById('simpfun-agent-overlay-style')) return;
      const el = document.createElement('style');
      el.id = 'simpfun-agent-overlay-style';
      el.textContent =
        '@keyframes simpfun-spin{to{transform:rotate(360deg)}}' +
        '.simpfun-spinner{width:20px;height:20px;border:3px solid rgba(0,0,0,.15);' +
        'border-top-color:var(--dsw-alias-brand-primary,#4f6ef7);border-radius:50%;' +
        'animation:simpfun-spin .8s linear infinite;flex:none}' +
        '.simpfun-overlay{position:absolute;inset:0;z-index:5;display:flex;align-items:center;' +
        'justify-content:center;gap:8px;background:rgba(255,255,255,.82);cursor:progress;user-select:none}';
      document.head.appendChild(el);
    }

    /** 带超时的 fetch（防止请求悬挂导致界面永久锁定；默认 15s）。 */
    async function fetchWithTimeout(url, options, timeoutMs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
      try {
        return await fetch(url, { ...(options || {}), signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    }

    /** 账号状态轮询（3s；网络抖动保留上次值）；snap/setSnap 供登录/登出乐观更新。 */
    function useAccountStatus() {
      const [snap, setSnap] = useState(null);
      useEffect(() => {
        let alive = true;
        let timer = null;
        const tick = async () => {
          try {
            const res = await fetch(STATUS_URL, { headers: { accept: 'application/json' } });
            const body = await res.json();
            if (alive && body && body.ok) setSnap(body);
          } catch {
            // 网络抖动：保留上次值
          }
          if (alive) timer = setTimeout(tick, 3000);
        };
        tick();
        return () => {
          alive = false;
          if (timer) clearTimeout(timer);
        };
      }, []);
      return { snap, setSnap };
    }

    /** 账号卡：状态行 + 页内登录表单（零弹窗）/登出按钮。 */
    function AccountCard({ t, op, setOp }) {
      const { snap, setSnap } = useAccountStatus();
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
        const tick = async () => {
          try {
            const res = await fetch(AUTH_STATE_URL, { cache: 'no-store' });
            const body = await res.json();
            if (alive && body) {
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

      const who = snap && snap.username ? '：' + snap.username + (snap.uid ? '（UID ' + snap.uid + '）' : '') : '';
      const lastChecked = snap && snap.lastCheckedAt ? new Date(snap.lastCheckedAt).toLocaleString() : t('never');

      async function startLogin() {
        if (anyBusy) return;
        setOp({ card: 'account', label: t('opLogin') });
        setMsg(null);
        try {
          const res = await fetchWithTimeout(LOGIN_URL, { method: 'POST' });
          const body = await res.json();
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
          setMsg(t('reqFailed'));
        } finally {
          setOp(null);
        }
      }

      /** POST /api/simpfun.auth（JSON 体；凭据只在请求体走一次）。 */
      async function postAuth(params) {
        const res = await fetchWithTimeout(AUTH_SUBMIT_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
        });
        return res.json();
      }

      /** 提交成功后最多 3s 内轮询：下一个挂起 prompt 是密码时自动补答一次。 */
      async function chainSecretPrompt() {
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          try {
            const res = await fetch(AUTH_STATE_URL, { cache: 'no-store' });
            const body = await res.json();
            if (!body) return;
            if (body.phase === 'prompt' && body.prompt && body.prompt.kind === 'secret') {
              await postAuth({ action: 'submit', username, passwd });
              return;
            }
            if (body.phase !== 'prompt') return;
          } catch {
            return;
          }
        }
      }

      /** 提交成功后轮询 status 直到 state=valid；出现新通知或 20s 超时则提前返回。 */
      async function waitForValid() {
        const deadline = Date.now() + 20000;
        const noticeBaseline = noticeSeqRef.current;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          try {
            const [statusRes, bridgeRes] = await Promise.all([
              fetchWithTimeout(STATUS_URL, { headers: { accept: 'application/json' } }, 5000),
              fetchWithTimeout(AUTH_STATE_URL, { cache: 'no-store' }, 5000).catch(() => null),
            ]);
            const status = statusRes ? await statusRes.json().catch(() => null) : null;
            if (status && status.ok) {
              setSnap(status); // 乐观同步：state=valid 时视图即刻切换，不等 3s 轮询
              if (status.state === 'valid') return 'valid';
            }
            const bridge = bridgeRes ? await bridgeRes.json().catch(() => null) : null;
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
        setOp({ card: 'account', label: t('opSubmit') });
        setMsg(null);
        try {
          const body = await postAuth({ action: 'submit', username, passwd });
          if (body && body.ok) {
            setPasswd('');
            // 提交受理后流程还要落凭据+探针校验：保持覆盖层直到状态真正收口。
            setOp({ card: 'account', label: t('opWaiting') });
            await chainSecretPrompt();
            await waitForValid();
          } else if (body && body.error === '当前没有待回答的输入') {
            // 流已结束（如前次失败）：重新发起后补答一次。
            const relaunch = await fetchWithTimeout(LOGIN_URL, { method: 'POST' })
              .then((r) => r.json())
              .catch(() => null);
            if (relaunch && (relaunch.ok || relaunch.code === 'ATTEMPT_IN_PROGRESS')) {
              await new Promise((resolve) => setTimeout(resolve, 600));
              const retry = await postAuth({ action: 'submit', username, passwd });
              setPasswd('');
              if (retry && retry.ok) {
                setOp({ card: 'account', label: t('opWaiting') });
                await chainSecretPrompt();
                await waitForValid();
              }
            } else {
              setMsg((relaunch && relaunch.error) || t('reqFailed'));
            }
          } else {
            setMsg((body && body.error) || t('reqFailed'));
          }
        } catch {
          setMsg(t('reqFailed'));
        } finally {
          setOp(null);
        }
      }

      async function onCancelLogin() {
        if (anyBusy) return;
        setOp({ card: 'account', label: t('opCancel') });
        // 用户主动取消：抑制自动轮换展开，直到登录态再次变化。
        skipAutoFormRef.current = true;
        try {
          await postAuth({ action: 'cancel' });
        } catch {
          // 取消失败不阻塞退出表单
        }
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
        setOp({ card: 'account', label: t('opLogout') });
        setMsg(null);
        try {
          const res = await fetchWithTimeout(LOGOUT_URL, { method: 'POST' });
          const body = await res.json().catch(() => null);
          if (res.ok && body && body.ok) {
            // 乐观更新：登出成功即刻回到未登录视图（不等下一轮 3s 轮询）。
            setSnap({ ok: true, state: 'absent', username: null, uid: null, statusDetail: null, lastCheckedAt: null });
            setMsg(t('logoutDone'));
          } else {
            setMsg((body && body.error) || t('reqFailed'));
          }
        } catch {
          setMsg(t('reqFailed'));
        } finally {
          setOp(null);
        }
      }

      return h('div', { style: { ...cardStyle, position: 'relative' } },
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

    /** 配置字段定义（顺序即表单顺序）。 */
    const FIELD_DEFS = [
      { key: 'docsOnlineBase', label: 'fDocsOnlineBase', help: 'hDocsOnlineBase', kind: 'text' },
      { key: 'docsOnlineTtlMs', label: 'fDocsOnlineTtlMs', help: 'hDocsOnlineTtlMs', kind: 'number' },
      { key: 'requestTimeoutMs', label: 'fRequestTimeoutMs', help: 'hRequestTimeoutMs', kind: 'number' },
      { key: 'checkIntervalMs', label: 'fCheckIntervalMs', help: 'hCheckIntervalMs', kind: 'number' },
      { key: 'autoApprovedOperations', label: 'fAutoApprovedOperations', help: 'hAutoApprovedOperations', kind: 'list' },
      { key: 'sftpBatchMaxFiles', label: 'fSftpBatchMaxFiles', help: 'hSftpBatchMaxFiles', kind: 'number' },
      { key: 'sftpBatchMaxMB', label: 'fSftpBatchMaxMB', help: 'hSftpBatchMaxMB', kind: 'number' },
      { key: 'localFileRoots', label: 'fLocalFileRoots', help: 'hLocalFileRoots', kind: 'list' },
    ];

    /** 把快照 value 转为草稿（数字→字符串、数组→逗号串）。 */
    function draftFromValue(value) {
      const draft = {};
      for (const def of FIELD_DEFS) {
        const v = value ? value[def.key] : undefined;
        if (def.kind === 'number') draft[def.key] = v === undefined || v === null ? '' : String(v);
        else if (def.kind === 'list') draft[def.key] = Array.isArray(v) ? v.join(',') : '';
        else if (def.kind === 'bool') draft[def.key] = !!v;
        else draft[def.key] = v === undefined || v === null ? '' : String(v);
      }
      return draft;
    }

    /** 比较草稿与解析值，生成 mutate 操作列表。 */
    function diffDraft(draft, value, t) {
      const ops = [];
      for (const def of FIELD_DEFS) {
        const old = value ? value[def.key] : undefined;
        if (def.kind === 'number') {
          const raw = String(draft[def.key] || '').trim();
          if (raw === '') continue;
          const num = Number(raw);
          if (!Number.isFinite(num)) return { ops: [], error: t('badNumber') + t(def.label) };
          if (num !== old) ops.push({ op: 'set', path: [def.key], value: num });
        } else if (def.kind === 'list') {
          const list = String(draft[def.key] || '').split(',').map((s) => s.trim()).filter(Boolean);
          const same = Array.isArray(old) && list.length === old.length && list.every((x, i) => x === old[i]);
          if (!same) ops.push({ op: 'set', path: [def.key], value: list });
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

    /** 配置卡：Config volatile 草稿表单 + revision-aware 原子保存。 */
    function ConfigCard({ t, configForms, op, setOp }) {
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
        setDraft((prev) => {
          const next = draftFromValue(value);
          if (prev && draftBase) {
            const baseDraft = draftFromValue(draftBase);
            for (const def of FIELD_DEFS) {
              const current = prev[def.key];
              const base = baseDraft[def.key];
              const dirty = def.kind === 'bool' ? !!current !== !!base : String(current ?? '') !== String(base ?? '');
              if (dirty) next[def.key] = current;
            }
          }
          return next;
        });
        setDraftBase(value);
      }, [value]);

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
            setDraft(draftFromValue(value));
            setDraftBase(value);
          }
          setMsg(accepted ? t('saved') : t('saveRefused'));
        } catch {
          setMsg(t('reqFailed'));
        } finally {
          setOp(null);
        }
      }

      return h('div', { style: { ...cardStyle, position: 'relative' } },
        h('h4', { style: sectionTitleStyle }, t('configTitle')),
        !writable ? h('p', { style: hintStyle }, t('cfgReadonly')) : null,
        ...FIELD_DEFS.map((def) => {
          const label = h('label', {
            style: { ...rowStyle, fontSize: 12, color: TOKEN.text2 },
          }, t(def.label));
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
                style: inputStyle,
                value: (draft && draft[def.key]) || 'auto',
                disabled: !writable || anyBusy,
                onChange: (e) => updateDraft({ [def.key]: e.target.value }),
              }, def.options.map((opt) => h('option', { key: opt, value: opt }, opt))),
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

    /** 设置页 tab 根组件。 */
    function createPanel(t, configForms) {
      return function Panel(owner) {
        // 全局操作锁：任一卡有操作进行中（op 非空），两卡全部控件禁用；
        // 发起操作的卡显示 spinner 覆盖层，防止误触与重复操作。
        const [op, setOp] = useState(null);
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, color: TOKEN.text } },
          h(AccountCard, { t, op, setOp }),
          h(ConfigCard, { t, configForms, op, setOp }),
        );
      };
    }

    /** 模块激活：注册词典与设置页 section。 */
    function apply(ctx) {
      ensureOverlayStyle();
      ctx.effect(() => ctx.locale.register(NS, { zh }), 'simpfun: dictionaries');
      const t = ctx.locale.bind(NS);

      const Panel = createPanel(t, ctx.configForms);
      ctx.slots.inject('settings.section', () => ctx.slots.register(
        { name: 'settings.section', id: 'simpfun-agent', order: 110, label: () => t('nav'), locale: NS },
        Panel,
      ));
    }

    return { inject, apply };
  },
});
