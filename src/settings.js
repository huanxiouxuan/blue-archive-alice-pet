/* AI 设置窗口的逻辑。
 *
 * 单独成文件而不是内联在 settings.html 里，是因为 CSP：
 * `default-src 'self'` 会连内联 <script> 一起拦掉（script-src 回落到 default-src），
 * 结果是界面能看、但所有交互静默失效 —— 输入框不填、按钮没反应、也不报错。
 * 抽成外部文件后 script-src 就是 'self'，既符合 CSP 又不放行 unsafe-inline。
 */

'use strict';

const $ = (id) => document.getElementById(id);
const api = window.llmAPI;

function setStatus(text, kind) {
  const el = $('status');
  el.textContent = text;
  el.className = 'status' + (kind ? ' ' + kind : '');
}

function readForm() {
  return {
    enabled: $('enabled').checked,
    apiKey: $('apiKey').value.trim(),
    baseUrl: $('baseUrl').value.trim(),
    model: $('model').value.trim(),
    thinking: $('thinking').checked,
    searchEnabled: $('searchEnabled').checked,
    maxTokens: Number($('maxTokens').value) || 600
  };
}

function fillForm(cfg) {
  const c = cfg || {};
  $('enabled').checked = c.enabled !== false;
  $('apiKey').value = c.apiKey || '';
  $('baseUrl').value = c.baseUrl || 'https://api.deepseek.com';
  $('model').value = c.model || 'deepseek-flash';
  $('maxTokens').value = c.maxTokens || 600;
  $('thinking').checked = !!c.thinking;
  // 缺省是开（和 DEFAULT_CONFIG 一致）：老配置里没有 search 段时不该突然搜不了
  $('searchEnabled').checked = c.searchEnabled !== false;
  if (c.apiKey) setStatus('已配置：' + c.maskedKey, 'ok');
  else setStatus('还没填 API Key，爱丽丝现在只能聊本地功能。');
}

/* ── 余额 ──────────────────────────────────────────────
 * 展示是只读的，唯一的写入点是「刷新」。
 * 打开窗口时如果已经有 key，会自动查一次 —— 余额接口不消耗 token，
 * 而"打开就能看到还剩多少钱"正是用户要这个功能的理由。
 * 但**不阻塞**：查不到就先空着，点了刷新再来。
 * ─────────────────────────────────────────────────────── */

const CUR_SIGN = { CNY: '¥', USD: '$' };

function money(n) {
  if (n === null || n === undefined) return null;
  // 超过一万不带两位小数，读起来更清爽（余额一般也就是几十几百）
  return Math.abs(n) >= 10000 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2);
}

function renderBalance(r) {
  const main = $('balanceMain');
  const sub = $('balanceSub');
  const who = $('balanceWho');

  main.className = 'balance-main';
  sub.className = 'balance-sub';
  who.textContent = '';

  if (!r || r.ok !== true) {
    main.className = 'balance-main dim';
    main.textContent = (r && r.unsupported) ? '这家查不了' : '查询失败';
    sub.className = 'balance-sub' + (r && r.unsupported ? '' : ' err');
    sub.textContent = (r && r.error) || '没拿到结果，点「刷新」再试一次。';
    return;
  }

  who.textContent = r.providerName ? '· ' + r.providerName : '';
  const items = Array.isArray(r.items) ? r.items : [];
  if (!items.length) {
    main.className = 'balance-main dim';
    main.textContent = '没有余额记录';
    sub.textContent = '接口通了，但这个账号还查不到额度。';
    return;
  }

  const first = items[0];
  main.textContent = '';
  const unit = document.createElement('span');
  unit.className = 'unit';
  unit.textContent = CUR_SIGN[first.currency] || (first.currency ? first.currency + ' ' : '');
  main.appendChild(unit);
  const amt = money(first.total);
  main.appendChild(document.createTextNode(amt === null ? '—' : amt));

  if (r.available === false) {
    main.className = 'balance-main warn';
    sub.className = 'balance-sub err';
    sub.textContent = '余额已不足，现在调模型会被服务端拒绝。';
    return;
  }

  // 只为 0 的项不列出来 —— 真实账号大多是「赠金 0 + 全是充值」，
  // 写成"赠金 ¥0.00，充值 ¥21.96"纯属噪音，读的人只关心钱从哪来、还剩多少。
  const parts = [];
  const cur = CUR_SIGN[first.currency] || '';
  if (typeof first.granted === 'number' && first.granted > 0) parts.push('赠金 ' + cur + money(first.granted));
  if (typeof first.cash === 'number' && first.cash > 0) parts.push('充值 ' + cur + money(first.cash));
  // 其它币种（DeepSeek 可能同时给 CNY 和 USD）在下面补一行，不抢主数字的位置
  const others = items.slice(1).map((i) => {
    const s = CUR_SIGN[i.currency] || (i.currency + ' ');
    const v = money(i.total);
    return `${i.currency} ${s}${v === null ? '—' : v}`;
  });

  const lines = [];
  if (parts.length) lines.push('其中 ' + parts.join('，'));
  if (others.length) lines.push('另有 ' + others.join('、'));
  if (!lines.length) {
    lines.push(typeof first.total === 'number' && first.total <= 0
      ? '余额已经用完了，充值后才能继续调用。'
      : '这个端点只给了总额，没给赠金/充值明细。');
  }
  sub.textContent = lines.join('；');

  // 小额提醒：不到 5 块就别等它扣干了才发现
  if (typeof first.total === 'number' && first.total < 5) {
    sub.className = 'balance-sub warn';
    sub.textContent += '（余额不多，记得充值）';
  }
}

/** 把额度卡片清回初始态。换端点时必须调 —— 旧端点查到的余额跟新端点无关，留着会误导。 */
function resetBalance(msg) {
  $('balanceMain').className = 'balance-main dim';
  $('balanceMain').textContent = '还没查';
  $('balanceSub').className = 'balance-sub';
  $('balanceSub').textContent = msg || '点「刷新」查询。';
  $('balanceWho').textContent = '';
}

async function loadBalance() {
  const btn = $('btnBalance');
  if (btn.disabled) return;

  const cfg = readForm();
  if (!cfg.baseUrl) {
    renderBalance({ ok: false, error: '先填 Base URL。' });
    return;
  }

  btn.disabled = true;
  btn.textContent = '查询中';
  $('balanceMain').className = 'balance-main dim';
  $('balanceMain').textContent = '查询中…';
  $('balanceSub').className = 'balance-sub';
  $('balanceSub').textContent = '正在向 ' + cfg.baseUrl.replace(/^https?:\/\//, '') + ' 要余额';
  $('balanceWho').textContent = '';

  try {
    const r = await api.balance(cfg);
    renderBalance(r);
  } catch (e) {
    renderBalance({ ok: false, error: '查余额出错：' + String((e && e.message) || e) });
  } finally {
    btn.disabled = false;
    btn.textContent = '刷新';
  }
}

/* ── 权限模式 ──────────────────────────────────────────
 * 进程的令牌在创建时就定死了，改不了，所以"切换权限"只能是
 * 「杀掉自己，用另一个权限重新启动」。主进程那边负责真正的重启，
 * 这里只负责把当前状态说清楚、并在动手前给出明确的预期。
 * ─────────────────────────────────────────────────────── */

let permBusy = false;

function renderPerm(st) {
  const badge = $('permBadge');
  const sub = $('permSub');
  const on = $('btnAdminOn');
  const off = $('btnAdminOff');

  const known = !!(st && st.known);
  const admin = !!(st && st.admin);

  badge.className = 'perm-badge';
  sub.className = 'perm-sub';

  if (!known) {
    badge.className = 'perm-badge unknown';
    badge.textContent = '判断不了';
    // 判断不出来时不禁用任何一边：让老师自己决定，总比两个按钮全灰好
    on.disabled = false;
    off.disabled = false;
    sub.className = 'perm-sub warn';
    sub.textContent = '读不到当前权限（PowerShell 没返回结果）。可以试着切换，失败会有提示。';
    return;
  }

  badge.textContent = admin ? '当前：管理员' : '当前：普通权限';
  if (admin) badge.classList.add('admin');
  on.disabled = admin;
  off.disabled = !admin;
  sub.textContent = admin
    ? '管理员模式下，爱丽丝替你点击需要提权的程序才有反应。日常聊天用不到，权限越高风险越大。'
    : '只有要操作「必须以管理员运行」的程序时才需要管理员模式；普通权限下点击那些窗口会没反应。';
}

async function switchPerm(mode) {
  if (permBusy) return;
  permBusy = true;

  const btn = mode === 'admin' ? $('btnAdminOn') : $('btnAdminOff');
  const sub = $('permSub');
  const old = sub.textContent;

  $('btnAdminOn').disabled = true;
  $('btnAdminOff').disabled = true;
  sub.className = 'perm-sub busy';
  sub.textContent = mode === 'admin'
    ? '正在申请管理员权限…会弹 UAC，点「是」；点了「取消」会退回普通权限启动。'
    : '正在以普通权限重新启动…';

  let r;
  try {
    r = await api.switchPrivilege(mode);
  } catch (e) {
    r = { ok: false, error: String((e && e.message) || e) };
  }

  if (r && r.ok) {
    sub.textContent = '已提交，正在重启…';
    /* 正常情况下几秒内整个窗口就随宠物一起消失了。
       但如果 8 秒后这个窗口还活着，说明重启没成（比如 explorer 那一步被拦了）——
       那就把按钮还回去，别让老师对着两个灰按钮发呆。 */
    setTimeout(() => {
      permBusy = false;
      api.privilege()
        .then((s) => {
          renderPerm(s);
          $('permSub').className = 'perm-sub warn';
          $('permSub').textContent = '看起来没有重启成功。可以右键宠物「退出」，再重新打开。';
        })
        .catch(() => {
          $('btnAdminOn').disabled = false;
          $('btnAdminOff').disabled = false;
        });
    }, 8000);
    return;
  }

  permBusy = false;
  sub.className = 'perm-sub warn';
  sub.textContent = (r && r.error) || '切换失败。';
  btn.disabled = false;
  // 失败时按当前状态把两个按钮重新摆正（这时候权限没变）
  setTimeout(() => {
    api.privilege().then(renderPerm).catch(() => {
      $('btnAdminOn').disabled = false;
      $('btnAdminOff').disabled = false;
      sub.textContent = old;
    });
  }, 1200);
}

function bind() {
  if (!api) {
    setStatus('设置窗口的桥没接上（preload 未加载）', 'err');
    return;
  }

  $('btnClose').addEventListener('click', () => api.close());

  $('btnBalance').addEventListener('click', () => loadBalance());

  $('btnAdminOn').addEventListener('click', () => switchPerm('admin'));
  $('btnAdminOff').addEventListener('click', () => switchPerm('normal'));

  // 换了端点，之前查到的余额就不作数了（不同平台的钱不是一回事）
  $('baseUrl').addEventListener('change', () => {
    resetBalance('端点改了，点「刷新」重新查。');
  });
  // 换了 key 同理：同一个端点、不同账号，余额也不一样
  $('apiKey').addEventListener('change', () => {
    resetBalance('Key 改了，点「刷新」重新查。');
  });

  $('btnTest').addEventListener('click', async () => {
    const cfg = readForm();
    if (!cfg.apiKey) return setStatus('先填 API Key 再测试。', 'err');
    $('btnTest').disabled = true;
    setStatus('正在连接模型……', 'busy');
    try {
      const r = await api.test(cfg);
      if (r.ok) setStatus('连接成功：' + r.detail, 'ok');
      else setStatus('连接失败 —— ' + r.error, 'err');
    } catch (e) {
      setStatus('测试出错：' + String((e && e.message) || e), 'err');
    } finally {
      $('btnTest').disabled = false;
    }
  });

  $('btnSave').addEventListener('click', async () => {
    const cfg = readForm();
    if (cfg.enabled && !cfg.apiKey) {
      setStatus('要启用 AI 就得填 API Key；或者先把上面的开关关掉。', 'err');
      return;
    }
    try {
      const r = await api.save(cfg);
      if (r.ok) {
        setStatus('已保存，立刻生效。', 'ok');
        setTimeout(() => api.close(), 600);
      } else {
        setStatus('保存失败：' + r.error, 'err');
      }
    } catch (e) {
      setStatus('保存出错：' + String((e && e.message) || e), 'err');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') api.close();
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('btnSave').click();
  });

  api.get()
    .then((cfg) => {
      fillForm(cfg);
      // 已经有 key 就直接查一次：余额接口不花 token，用户要这个功能就是图"打开就看见"。
      // 查失败也不吵他 —— 结果只落在额度卡片里，不动底部状态行。
      if (cfg && cfg.apiKey) loadBalance();
    })
    .catch((e) => setStatus('读不到配置：' + e.message, 'err'));

  api.privilege()
    .then(renderPerm)
    .catch(() => renderPerm({ known: false }));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
else bind();
