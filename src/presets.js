/* 预设对话编辑窗口逻辑。
 *
 * 单独成文件是因为 CSP：`default-src 'self'` 会把内联 <script> 一起拦掉，
 * 界面能看但所有交互静默失效（AI 设置那一屏踩过一次）。
 *
 * 一条预设在 pet.config.json 里长这样：
 *   { "id": "p-uu", "triggers": ["打开uu加速器"], "kind": "app", "target": "uu", "say": "好的老师～" }
 *   kind: app（target=程序 key）/ script（target=脚本 id）/ say（text=固定回话）
 */

'use strict';

const $ = (id) => document.getElementById(id);
const api = window.presetAPI;

const state = { presets: [], apps: [], scripts: [] };

function setStatus(text, kind) {
  const el = $('status');
  el.textContent = text;
  el.className = 'status' + (kind ? ' ' + kind : '');
}

function newId() {
  return 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36);
}

function indexOf(p) {
  return state.presets.indexOf(p);
}

/* ── 单个输入控件 ── */

function field(labelText, control, cls) {
  const col = document.createElement('div');
  col.className = 'col' + (cls ? ' ' + cls : '');
  const lab = document.createElement('label');
  lab.textContent = labelText;
  col.appendChild(lab);
  col.appendChild(control);
  return col;
}

/* ── 一张卡片 ── */

function card(p) {
  const el = document.createElement('div');
  el.className = 'card';

  const head = document.createElement('div');
  head.className = 'card-head';
  const idx = document.createElement('div');
  idx.className = 'idx';
  idx.textContent = '预设 #' + (indexOf(p) + 1);
  const del = document.createElement('button');
  del.className = 'btn danger';
  del.textContent = '删除';
  del.addEventListener('click', () => {
    const i = indexOf(p);
    if (i >= 0) state.presets.splice(i, 1);
    render();
    refreshStatus();
  });
  head.appendChild(idx);
  head.appendChild(del);
  el.appendChild(head);

  // 触发词
  const trig = document.createElement('textarea');
  trig.value = (p.triggers || []).join('\n');
  trig.placeholder = '一行一句，例如：\n打开uu加速器\n开加速器';
  trig.addEventListener('input', () => {
    p.triggers = trig.value.split('\n').map((s) => s.trim()).filter(Boolean);
  });
  const trigRow = document.createElement('div');
  trigRow.className = 'row';
  trigRow.appendChild(field('触发词（说这些话就会触发）', trig, 'wide'));
  el.appendChild(trigRow);

  // 类型
  const kind = document.createElement('select');
  [['app', '打开程序'], ['script', '跑脚本'], ['say', '只回一句话']].forEach(([v, label]) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    if (p.kind === v) o.selected = true;
    kind.appendChild(o);
  });
  kind.addEventListener('change', () => {
    p.kind = kind.value;
    // 换类型后目标控件的形态完全不同，只重画这一张，别把整页都刷掉（会丢焦点）
    el.replaceWith(card(p));
  });
  // ★ 必须在 option 都插进 select 之后再赋值：option 还在游离状态时设 selected
  //   在 Chromium 里不生效，下拉会显示空白（用户以为配置丢了）
  kind.value = p.kind;

  // 目标：按类型给不同的控件
  let targetControl;
  if (p.kind === 'say') {
    targetControl = document.createElement('input');
    targetControl.type = 'text';
    targetControl.value = p.text || '';
    targetControl.placeholder = '爱丽丝要说的话';
    targetControl.addEventListener('input', () => { p.text = targetControl.value; });
  } else {
    targetControl = document.createElement('select');
    const list = p.kind === 'app' ? state.apps : state.scripts;
    if (!list.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = p.kind === 'app' ? '（还没有程序，点右边 + 添加）' : '（脚本清单是空的）';
      targetControl.appendChild(o);
    }
    list.forEach((item) => {
      const value = item.key || item.id;
      const o = document.createElement('option');
      o.value = value;
      o.textContent = `${item.name || value}（${value}）`;
      if ((p.target || '') === value) o.selected = true;
      targetControl.appendChild(o);
    });
    targetControl.addEventListener('change', () => { p.target = targetControl.value; });
    // 同上：option 插好之后再选中，否则下拉显示空白
    targetControl.value = p.target || '';
  }

  // 打开程序类型多给一个「+」：从磁盘挑 exe 加进白名单，不用手改 JSON
  let targetNode = targetControl;
  if (p.kind === 'app') {
    targetNode = document.createElement('div');
    targetNode.className = 'with-btn';
    targetNode.appendChild(targetControl);

    const addBtn = document.createElement('button');
    addBtn.className = 'btn mini';
    addBtn.type = 'button';
    addBtn.textContent = '+';
    addBtn.title = '从磁盘选一个程序，加进白名单';
    addBtn.addEventListener('click', async () => {
      addBtn.disabled = true;
      addBtn.textContent = '…';
      try {
        const r = await api.pickApp();
        if (!r.ok) {
          if (!r.canceled) setStatus('没添加成功：' + (r.error || '未知原因'), 'err');
          return;
        }
        if (r.duplicate) {
          p.target = r.app.key;
          setStatus(`「${r.app.name}」已经在白名单里了，直接帮你选中。`, 'ok');
        } else {
          state.apps.push(r.app);
          p.target = r.app.key;
          setStatus(`已加进白名单：${r.app.name}（${r.app.key}）。别忘了点保存。`, 'ok');
        }
        render();
      } catch (e) {
        setStatus('添加出错：' + String((e && e.message) || e), 'err');
      } finally {
        addBtn.disabled = false;
        addBtn.textContent = '+';
      }
    });
    targetNode.appendChild(addBtn);
  }

  const row2 = document.createElement('div');
  row2.className = 'row';
  row2.appendChild(field('类型', kind));
  row2.appendChild(field(p.kind === 'say' ? '要说的话' : (p.kind === 'app' ? '要打开的程序' : '要跑的脚本'), targetNode, 'wide'));
  el.appendChild(row2);

  // 自定义回话
  if (p.kind !== 'say') {
    const say = document.createElement('input');
    say.type = 'text';
    say.value = p.say || '';
    say.placeholder = '做完之后说的一句话（留空用默认）';
    say.addEventListener('input', () => { p.say = say.value; });
    const row3 = document.createElement('div');
    row3.className = 'row';
    row3.appendChild(field('回话', say, 'wide'));
    el.appendChild(row3);
  }

  return el;
}

function render() {
  const box = $('list');
  box.textContent = '';
  if (!state.presets.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '还没有预设。点右上角「+ 新增」加一条，';
    const br = document.createElement('br');
    empty.appendChild(br);
    empty.appendChild(document.createTextNode('比如「打开uu加速器」→ 打开程序 → uu。'));
    box.appendChild(empty);
    return;
  }
  state.presets.forEach((p) => box.appendChild(card(p)));
}

function refreshStatus() {
  setStatus(`共 ${state.presets.length} 条；程序 ${state.apps.length} 个，脚本 ${state.scripts.length} 个可选。`);
}

function addPreset() {
  const firstApp = (state.apps[0] || {}).key || '';
  state.presets.push({
    id: newId(),
    triggers: [],
    kind: 'app',
    target: firstApp,
    text: '',
    say: ''
  });
  render();
  refreshStatus();
  const box = $('list');
  box.scrollTop = box.scrollHeight;
}

async function save() {
  // 本地先粗筛一遍：空触发词的条目存了也永远不会命中，直接拦下比"保存成功但没用"好
  const bad = state.presets.findIndex((p) => !Array.isArray(p.triggers) || !p.triggers.length);
  if (bad >= 0) {
    setStatus(`第 ${bad + 1} 条还没有触发词，填一个再保存。`, 'err');
    return;
  }
  const noTarget = state.presets.findIndex((p) => p.kind !== 'say' && !p.target);
  if (noTarget >= 0) {
    setStatus(`第 ${noTarget + 1} 条还没选目标（程序或脚本）。`, 'err');
    return;
  }

  $('btnSave').disabled = true;
  setStatus('保存中……');
  try {
    // 预设和程序表一起提交：加程序只改内存里的 state.apps，点保存才真正落盘
    const r = await api.save({ presets: state.presets, apps: state.apps });
    if (!r.ok) {
      setStatus('保存失败：' + r.error, 'err');
      return;
    }
    const parts = [`已保存 ${r.count} 条预设`];
    if (r.apps) parts.push(`程序 ${r.apps.count} 个`);

    const warn = [];
    if (r.dropped) warn.push(`${r.dropped} 条预设因不完整被丢弃`);
    if (r.apps && r.apps.rejected && r.apps.rejected.length) warn.push('这些程序被拒：' + r.apps.rejected.join('；'));
    if (r.orphan && r.orphan.length) warn.push('这些预设指向的程序已经不在了：' + r.orphan.join('、'));

    if (warn.length) {
      // 有问题就不自动关窗：关掉了用户根本看不到哪里不对
      setStatus(parts.join('，') + '。注意：' + warn.join('；'), 'err');
      return;
    }
    setStatus(parts.join('，') + '，立刻生效。', 'ok');
    setTimeout(() => api.close(), 700);
  } catch (e) {
    setStatus('保存出错：' + String((e && e.message) || e), 'err');
  } finally {
    $('btnSave').disabled = false;
  }
}

function bind() {
  if (!api) {
    setStatus('窗口的桥没接上（preload 未加载）', 'err');
    return;
  }
  $('btnClose').addEventListener('click', () => api.close());
  $('btnAdd').addEventListener('click', addPreset);
  $('btnSave').addEventListener('click', save);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') api.close();
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
  });

  api.get().then((data) => {
    state.presets = (data && data.presets) || [];
    state.apps = (data && data.apps) || [];
    state.scripts = (data && data.scripts) || [];
    state.presets.forEach((p) => { if (!p.id) p.id = newId(); });
    render();
    refreshStatus();
  }).catch((e) => setStatus('读不到配置：' + e.message, 'err'));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
else bind();
