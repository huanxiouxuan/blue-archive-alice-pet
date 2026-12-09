/* 爱丽丝的对话 / 操作接口 —— 本地能力层 + LLM 大脑
 *
 * 分层（从上往下，谁都只认识下一层）：
 *
 *   handleMessage(text, ctx)   唯一入口，main.js 的 chat:send 调它
 *     ├─ ① 明确指令        parseIntent() 命中就用本地能力做，零延迟零成本
 *     ├─ ② 确定性事实      等级/好感/时间/网络 —— 模型不知道，必须本地答
 *     ├─ ③ LLM + 工具循环  配了 key 就交给模型；它能调 tools.js 里的工具
 *     └─ ④ 兜底话术        没配 key / 出错时，至少还能聊几句
 *
 *   llm.js     唯一知道 HTTP 与 OpenAI 兼容协议的地方
 *   tools.js   唯一知道"模型能做什么"的地方
 *
 * ─────────────────────────────────────────────────────────────
 *  想加一个自己能用的工具？只改 tools.js，一行都不用动这个文件：
 *
 *      const { registerTool } = require('./tools');
 *      registerTool({ name, description, parameters, handler });
 *
 *  想改爱丽丝的性格 / 说话风格？改下面的 SYSTEM_PROMPT。
 * ─────────────────────────────────────────────────────────────
 *
 * ★ 为什么保留"本地快速通道"而不是全交给模型：
 *   1. "打开记事本"这类指令正则一次就命中，走模型要 1~3 秒、几百 token，
 *      还可能被模型理解偏（说成"好的我打开一下"却不调工具）
 *   2. "我几级了""现在几点"是模型**根本不可能知道**的事实。
 *      不本地答，模型就会编 —— 编得还挺像，这正是最难发现的错误
 */

'use strict';

const fs = require('fs');
const path = require('path');
const llm = require('./llm');
const tools = require('./tools');
const { normalizeApps } = require('./capabilities');
const { intentDirection, CLOSE_RE } = require('./text-intent');

/* ══════════════════════ 一、时间与白名单应用 ══════════════════════ */

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

function nowParts() {
  const d = new Date();
  return {
    time: pad2(d.getHours()) + ':' + pad2(d.getMinutes()),
    date: `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`,
    week: '星期' + ['日', '一', '二', '三', '四', '五', '六'][d.getDay()]
  };
}

/* 白名单应用：key = 用户可能说的词，value = { exe, name } */
const APPS = {
  notepad: { exe: 'notepad.exe', name: '记事本', words: ['记事本', 'notepad', '笔记'] },
  calc: { exe: 'calc.exe', name: '计算器', words: ['计算器', 'calc', '算算'] },
  mspaint: { exe: 'mspaint.exe', name: '画图', words: ['画图', '涂鸦', 'mspaint', 'paint'] },
  taskmgr: { exe: 'taskmgr.exe', name: '任务管理器', words: ['任务管理器', 'taskmgr'] },
  control: { exe: 'control.exe', name: '控制面板', words: ['控制面板', 'control'] },
  explorer: { exe: 'explorer.exe', name: '资源管理器', words: ['资源管理器', '我的电脑', '文件管理器', 'explorer'] },
  cmd: { exe: 'cmd.exe', name: '命令提示符', words: ['命令行', 'cmd', 'dos'] },
  regedit: { exe: 'regedit.exe', name: '注册表编辑器', words: ['注册表', 'regedit'] },
  msinfo32: { exe: 'msinfo32.exe', name: '系统信息', words: ['系统信息', 'msinfo32', '电脑配置'] }
};

/* 程序表：配置里有就用配置的，没有就用内置这 9 个。
 * APPS 保持对象形态是为了兼容老代码与导出；配置那边是数组，这里统一成数组再匹配。 */
function toAppList(apps) {
  if (Array.isArray(apps) && apps.length) return apps;
  return Object.entries(APPS).map(([key, a]) => ({ key, name: a.name, words: a.words || [] }));
}

function matchApp(text, apps) {
  const t = String(text || '').toLowerCase();
  for (const app of toAppList(apps)) {
    if ((app.words || []).some((w) => t.includes(String(w).toLowerCase()))) return { key: app.key, app };
  }
  return null;
}

/* 「关闭 X」→ 要关哪些进程。本地快速通道用，能秒出确认框、不花一个 token。
 *
 * 两条来源（都不猜）：
 *   closeTargets  配置里的映射：「边狱巴士」→ AALC.exe。用户口中的名字和进程名
 *                 往往毫无关系（标题写"边狱巴士"，进程叫 aalc.exe），必须有这一层
 *   apps          程序表自带 exe：「关闭记事本」→ notepad.exe
 * 两处都找不到就返回 null，交给模型去列进程 —— 宁可多花一秒，也不要猜错进程名。
 */
function parseCloseTarget(text, apps, closeTargets) {
  const t = String(text || '').toLowerCase();
  if (!t) return null;
  let best = null;
  const consider = (words, action, label) => {
    for (const w of (Array.isArray(words) ? words : [])) {
      const k = String(w).trim().toLowerCase();
      if (k && t.indexOf(k) >= 0 && (!best || k.length > best.len)) best = { len: k.length, action, label };
    }
  };

  for (const c of (Array.isArray(closeTargets) ? closeTargets : [])) {
    if (!c) continue;
    const names = (Array.isArray(c.names) ? c.names : [c.names])
      .map((s) => String(s == null ? '' : s).trim())
      .filter(Boolean);
    if (!names.length) continue;
    const label = String(c.name || c.key || names[0]);
    consider(c.words, { type: 'close-app', names, reason: '老师直接要求的' }, label);
  }

  for (const a of toAppList(apps)) {
    const exe = String(a.exe || '').trim();
    if (!exe) continue;
    const base = path.basename(exe.replace(/"/g, ''));
    if (!base) continue;
    consider(a.words, { type: 'close-app', names: [base], reason: '老师直接要求的' }, a.name || a.key);
  }

  return best ? best.action : null;
}

/* 「关闭 X」里那个 X 是什么 —— 白名单/closeTargets 都没配过的程序靠它。
 *
 * 为什么需要：以前本地只认配置过的名字，没配的整句交给模型。
 * 但模型只在"配了 key"时才存在；老师想关一个没登记的程序，
 * 本地完全能自己糊出关键词去进程表里模糊匹配（进程名 + 窗口标题都参与）。
 *
 * 只做「去掉动词和语气词」，绝不猜：
 *   "关闭边狱巴士"   → 边狱巴士
 *   "把浏览器关了"   → 浏览器
 *   "关闭所有程序"   → 空（不删，交给模型）
 */
function closeKeyword(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  const stripped = t
    .replace(/^(请|帮我|给我|麻烦你?|你|把|将|现在|立刻|马上)+/g, '')
    .replace(/(关闭|关掉|关了|关上|关一下|退出|结束掉|结束|停止|停掉|停下|杀掉|杀死|终止|卸载)/g, ' ')
    .replace(/(吧|啦|啊|呀|哦|嘛|呢|了|掉|下|一下|这个|那个|程序|应用|软件|进程|窗口|所有|全部|再|好吗|行吗)+$/g, ' ')
    .replace(/[「」"'《》,，。.!！?？\s]+/g, '')
    .trim();
  return stripped.length >= 2 && stripped.length <= 20 ? stripped : '';
}

/* 「打开 X」里那个 X —— 不在白名单时去已安装程序索引里找（"打开任意程序"的入口） */
function openPhrase(text) {
  const m = String(text || '').match(/(?:打开|开启|启动|运行|开一下)\s*([^，。,.!！?？]{1,40})/);
  if (!m) return '';
  const q = m[1].trim()
    .replace(/^(一下|下|个|一个)/, '')
    .replace(/(吧|啦|啊|呀|哦|嘛|一下|好吗|行吗|给我)+$/g, '')
    .replace(/[「」"'《》]/g, '')
    .trim();
  // 「打开浏览器搜一下 xxx」不是在说程序名，别硬查索引把浏览器开出来
  if (!q || /(搜|查|看一?下|帮我)/.test(q)) return '';
  return q.length <= 20 ? q : '';
}

/* 把一句话解析成意图。返回 { action } 或 { query }（query 交给后面几层）。
 * apps 可选：传了就用配置里的程序表，让"打开UU加速器"这种也能本地秒开（不走模型）。
 * closeTargets 可选：配置里的「名字 → 进程名」，让"关闭边狱巴士"本地就能秒问。
 * findProgram 可选：(名字) => 候选数组，查本机已安装程序（programs.js 的 find）。 */
function parseIntent(text, apps, closeTargets, findProgram) {
  const t = String(text || '').trim();
  if (!t) return { query: 'empty' };
  // ★ 否定的、或者方向是"让它停下"的句子不按"打开"执行：
  //   「别打开记事本」按"打开+记事本"会命中，「关闭边狱巴士」按子串会命中"边狱巴士"，
  //   然后真的把程序开出来 —— 这类误触发比"没反应"糟得多。
  //   判定统一在 text-intent.js：别在这里另写一份正则，两处判断一定会走偏。
  const dir = intentDirection(t);
  if (dir === 'stop' || dir === 'mixed') {
    // 「关闭 X」是明确要关；「别打开 X」只是不想开，绝不能反过来去关它。
    // mixed（"关掉再打开"）本地只关不开会让人莫名其妙，整个交给模型分两步做。
    if (dir === 'stop' && CLOSE_RE.test(t)) {
      const close = parseCloseTarget(t, apps, closeTargets);
      if (close) return { action: close };
      // 没登记过的程序：把话语里的名字抠出来，交给进程表模糊匹配（确认清单会列实际目标）
      const kw = closeKeyword(t);
      if (kw) return { action: { type: 'close-app', names: [kw], reason: '老师直接要求的' } };
    }
    return { query: t };
  }
  const lower = t.toLowerCase();

  // 1) 脚本：运行/执行脚本 xxx（默认关闭，见 pet.config.json 的 chat.allowScripts）
  // ★ "写个脚本 xxx.js" 是**生成**，不是运行 —— 原来这里会把"帮我写个脚本"当成
  //   "跑一个还不存在的文件"，直接回一句"找不到脚本"。交给模型去 write_script。
  //   有"跑/运行/执行"的句子仍然按运行理解（"运行我刚写的脚本"）。
  const wantsWrite = wantsScriptWrite(t);
  let m;
  if (!wantsWrite) {
    // ★ 文件名要用「非空白非标点」而不是 \w：脚本目录叫 脚本/生成/，全是中文，
    //   用 \w 抓会把 "生成/备份.js" 整个漏掉（踩过：说"跑一下脚本 生成/备份.js"没反应）
    m = t.match(/(?:运行|执行|跑一下?)\s*(?:脚本)?\s*([^\s，。！？；、"']+)/);
    if (m && /\.(js|bat|cmd|ps1|py)$/i.test(m[1])) return { action: { type: 'script', file: m[1] } };
    m = t.match(/脚本\s*([^\s，。！？；、"']+)/);
    if (m) return { action: { type: 'script', file: m[1] } };
  }

  // 2) 控制宠物自己
  if (/(隐藏|躲起来|藏起来|消失|下去吧)/.test(t)) return { action: { type: 'pet', cmd: 'hide' } };
  if (/(出来|显示|回来|出现|回去吧)/.test(t) && /(宠物|爱丽丝|你)/.test(t)) {
    return { action: { type: 'pet', cmd: 'show' } };
  }
  if (/(回到|复位|挪到)?右下角|复位/.test(t)) return { action: { type: 'pet', cmd: 'reset' } };


  // 4) 打开程序：先配置白名单（秒开），再查本机已安装程序清单（"任意程序"靠这一层）
  const OPEN_RE = /(打开|开一下|启动|运行|来个|打开一下)/;
  if (OPEN_RE.test(t)) {
    const app = matchApp(lower, apps);
    if (app) return { action: { type: 'open-app', target: app.key } };

    // 显式给了 exe / lnk 路径（"打开 D:\xx\yy.exe"）—— 老师亲口点的，直接开
    const pathHit = t.match(/(?:打开|启动|运行)\s*([A-Za-z]:\\[^\s，。]{2,200}\.(?:exe|lnk))/i);
    if (pathHit) return { action: { type: 'open-app', path: pathHit[1] } };

    const q = openPhrase(t);
    if (q && typeof findProgram === 'function') {
      const hit = findProgram(q, 1)[0];
      if (hit) return { action: { type: 'open-app', name: hit.name } };
      // 名字说得出来、机器上却没有 → 带着名字往后走，让兜底话说清楚（别回"听不懂"）
      return { query: t, missProgram: q };
    }
  }

  // 5) 搜索
  m = t.match(/(?:搜索|搜一下|百度一下|查一下|查|搜)\s*[一下]?\s*(.+)/);
  if (m && m[1].trim()) {
    const kw = m[1].trim().replace(/[。！？.!?]$/, '');
    return {
      action: { type: 'open-url', url: 'https://www.baidu.com/s?wd=' + encodeURIComponent(kw) },
      say: `已经帮老师搜索「${kw}」了。`
    };
  }

  // 6) 打开网址
  m = t.match(/(https?:\/\/[^\s，。]+)/i);
  if (m) return { action: { type: 'open-url', url: m[1] } };
  m = t.match(/(?:打开|访问|进)\s*((?:www\.|[\w-]+\.)(?:com|cn|net|org|io|gov|edu)[^\s，。]*)/i);
  if (m) return { action: { type: 'open-url', url: 'https://' + m[1] } };

  return { query: t };
}

/* ══════════════════════ 二、本地能答的事实 ══════════════════════
 * local:true  → **任何情况下都先本地答**。这些是模型编不出来的事实：
 *               它不知道老师几级、也不知道现在几点。
 * local:false → 只在"没配 key"时兜底。配了 key 就交给模型，说得更自然。
 */

const QUERIES = [
  {
    local: true,
    test: /(几点|现在.*时间|时间)/,
    reply: () => `现在是 ${nowParts().time} 啦，老师注意休息。`
  },
  {
    local: true,
    test: /(今天|日期|星期|礼拜)/,
    reply: () => `今天是 ${nowParts().date}，${nowParts().week}。`
  },
  {
    local: true,
    test: /(等级|级别|几级|升)/,
    reply: (ctx) => {
      const p = ctx.progress || {};
      if (p.level == null) return '爱丽丝还没读到等级信息。';
      return `爱丽丝现在是 Lv.${p.level}（${p.levelInto}/${p.levelNeed}），好感 Lv.${p.affection}（${p.affectionInto}/${p.affectionNeed}）。`;
    }
  },
  {
    local: true,
    test: /(好感|喜欢|撒娇)/,
    reply: (ctx) => {
      const p = ctx.progress || {};
      if (p.affection == null) return '爱丽丝还没读到好感信息。';
      return `好感 Lv.${p.affection}（${p.affectionInto}/${p.affectionNeed}）。老师每天第一次点爱丽丝，好感就会上涨哦。`;
    }
  },
  {
    local: true,
    test: /(陪伴|多久|多长时间|认识)/,
    reply: (ctx) => {
      const p = ctx.progress || {};
      if (p.years == null) return '爱丽丝还没读到陪伴时间。';
      return `爱丽丝已经陪伴老师 ${p.years} 年 ${p.months} 月 ${p.dayOfSpan} 日了，会一直陪着老师的。`;
    }
  },
  {
    local: true,
    test: /(联网|上网|网络|掉线|断网)/,
    reply: async (ctx) => {
      if (!ctx.getNetOnline) return '网络的事爱丽丝现在管不到。';
      try {
        const online = await ctx.getNetOnline();
        return online ? '网络是通的，老师放心用。' : '现在连不上网，老师检查一下网络吧。';
      } catch (e) {
        return '爱丽丝查不到网络状态。';
      }
    }
  },
  {
    local: false,
    test: /^(你好|嗨|喂|hi|hello|在吗|在不在)/i,
    reply: () => '老师好！爱丽丝随时待命，今天也要努力工作哦～'
  },
  {
    local: false,
    test: /(你是谁|名字|介绍.*自己|爱丽丝是谁)/,
    reply: () => '我是爱丽丝，老师的桌面女仆。会播报任务、陪老师聊天，还能帮老师打开应用、跑脚本。'
  },
  {
    local: false,
    test: /(任务|播报|完成)/,
    reply: () => 'WorkBuddy 里任务完成时，爱丽丝会念对话标题告诉老师。'
  },
  {
    local: false,
    test: /(再见|拜拜|晚安|去忙)/,
    reply: () => '老师再见，爱丽丝在这里等着您。'
  },
  {
    local: false,
    test: /(帮助|怎么用|你能|功能|会什么|能干嘛)/,
    reply: () =>
      '爱丽丝现在会这些：\n' +
      '· 打开应用：记事本、计算器、画图、任务管理器、控制面板、系统信息……\n' +
      '· 搜东西 / 开网页：说"搜索 量子力学"或"打开 baidu.com"\n' +
      '· 关程序：说"关闭边狱巴士"，爱丽丝会列出真要关的进程让老师点确认\n' +
      '· 管自己："隐藏""回来""回到右下角"\n' +
      '· 闲聊、报时间、报等级好感都在行'
  }
];

function appName(key) {
  return APPS[key] ? APPS[key].name : key;
}

/* 执行完动作后组织回复 */
function composeActionReply(intent, result) {
  const a = intent.action;
  const say = intent.say;
  if (say && (!result || result.ok !== false)) return say;
  if (!result || result.ok === false) {
    // 关程序改成"在聊天里问一句"了：清单由 capabilities 生成，
    // 这里返回空串，交给 main 的 chat:send 原样附上（模型转述会漏掉 PID）
    if (result && result.pending) return '';
    // 用户自己在聊天里回了「不用」 —— 这不是失败，别当成错误汇报给用户看
    if (a.type === 'close-app' && result && result.canceled) return '好的，那爱丽丝就不动了。';
    const why = (result && result.reason) || '没做成';
    if (a.type === 'script') {
      return `脚本没跑成：${why}。`;
    }
    return `没做成：${why}`;
  }
  switch (a.type) {
    case 'open-app':
      // capabilities 已经把程序名带回来了（配置里改过名也能正确显示）
      return `已经帮老师打开${(result && result.name) || appName(a.target)}了。`;
    case 'open-url':
      return `已经帮老师打开网页了。`;
    case 'close-app': {
      const closed = (result && result.closed) || [];
      if (!closed.length) return '已经处理完了。';
      const label = closed.map((p) => (p.title ? `${p.name}（${p.title.slice(0, 16)}）` : p.name));
      return `已经关掉 ${label.join('、')} 了。`;
    }
    case 'pet':
      if (a.cmd === 'hide') return '好，爱丽丝先躲起来，需要的时候说"出来"。';
      if (a.cmd === 'show') return '爱丽丝回来啦！';
      if (a.cmd === 'reset') return '爱丽丝已经回到右下角了。';
      return '好了。';
    case 'script': {
      const out = String(result.out || '').trim();
      return out ? `脚本跑完了：\n${out.slice(0, 400)}` : '脚本跑完了，没有输出。';
    }
    default:
      return '做好了。';
  }
}

/* 这句话是在**要一个脚本**（生成），而不是在让它跑脚本、也不是在问事实？
 *
 * ★ 为什么要单独判一次：本地有一堆"确定性回答"（今天几号、现在几点、等级多少）。
 *   老师说"写个脚本把今天的日期打出来"时，那句"今天"会把请求抢去回答日期，
 *   模型根本没机会动手 —— 表现就是"它答了日期，脚本没生成"。
 *   所以这句话一旦成立，本地快答要主动让路。判定规则和 parseIntent 里那份同源。
 */
function wantsScriptWrite(text) {
  const t = String(text || '');
  return /(脚本|自动化)/.test(t) &&
    /(写|做个|做一个|帮我做|做一份|生成|改一下|修改|补一个|弄个)/.test(t) &&
    !/(运行|执行|跑)/.test(t);
}

/* ══════════════════════ 三、预设对话 ══════════════════════
 * 「哪句话 → 干什么」写在 pet.config.json 的 presets 段，右键菜单里能直接改。
 *
 * 和 scripts/registry.json 的分工：
 *   registry.json  管**脚本清单**（有哪些脚本、用什么解释器跑、超时多少）
 *   presets        管**触发词**（哪句话对应打开哪个程序 / 跑哪个脚本 / 回哪句话）
 *   script 类型的 preset 用 target 引用 registry 里的脚本 id —— 两边都不重复定义。
 *
 * kind：
 *   app     打开程序（target = apps 里的 key）
 *   script  跑脚本（target = registry.json 里的 id）
 *   say     固定回一句话（text），不走模型，零成本零延迟
 */

const PRESET_KINDS = new Set(['app', 'script', 'say']);

function normalizePresets(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item) continue;
    const triggers = (Array.isArray(item.triggers) ? item.triggers : [])
      .map((t) => String(t).trim())
      .filter(Boolean);
    if (!triggers.length) continue;
    const kind = String(item.kind || '').toLowerCase();
    if (!PRESET_KINDS.has(kind)) continue;
    const target = String(item.target || '').trim();
    const text = String(item.text || '').trim();
    if (kind === 'say' ? !text : !target) continue;
    out.push({
      id: String(item.id || 'p' + out.length),
      triggers,
      kind,
      target,
      text,
      say: String(item.say || '').trim()
    });
  }
  return out;
}

/** 一句话命中哪个预设 —— 和 scripts.match 一样取**最长触发词**，最具体的优先。
 *
 * ★ 同样要过方向这一关：preset 里的 app/script 是有副作用的，
 *   "关闭UU加速器" 含子串 "uu加速器"，原来会被当成"打开UU加速器"执行。
 *   kind==='say' 只是回一句话，没有副作用，不拦。
 */
function matchPreset(text, presets) {
  const t = String(text || '').replace(/\s+/g, '').toLowerCase();
  if (!t || !presets || !presets.length) return null;
  const dir = intentDirection(t);
  let best = null;
  for (const p of presets) {
    for (const trig of p.triggers) {
      const k = trig.replace(/\s+/g, '').toLowerCase();
      if (k && t.indexOf(k) >= 0 && (!best || k.length > best.len)) best = { preset: p, len: k.length, key: k };
    }
  }
  if (!best) return null;
  if ((dir === 'stop' || dir === 'mixed') && best.preset.kind !== 'say' && !CLOSE_RE.test(best.key)) return null;
  return best.preset;
}

/** 执行一个预设，返回要说的话。任何失败都变成一句人话，不抛。 */
async function runPreset(preset, ctx) {
  if (preset.kind === 'say') return preset.text;
  if (preset.kind === 'script') {
    if (typeof ctx.runScript !== 'function') return '脚本清单没接上，爱丽丝现在跑不了脚本。';
    let r;
    try {
      r = await ctx.runScript(preset.target);
    } catch (e) {
      return `「${preset.target}」没跑起来：${(e && e.message) || e}`;
    }
    if (!r || r.ok === false) return `「${preset.target}」没跑起来：${(r && r.reason) || '未知原因'}`;
    return preset.say || r.text || `好的老师，「${preset.target}」这就去办～`;
  }
  // kind === 'app'
  if (typeof ctx.runAction !== 'function') return '动作执行器没接上，爱丽丝现在打不开程序。';
  let r;
  try {
    r = await ctx.runAction({ type: 'open-app', target: preset.target });
  } catch (e) {
    return `没打开：${(e && e.message) || e}`;
  }
  if (!r || r.ok === false) return `没打开：${(r && r.reason) || '未知原因'}`;
  return preset.say || `已经帮老师打开${(r && r.name) || preset.target}了。`;
}

/* ══════════════════════ 四、人设 ══════════════════════
 * ★ 这份提示词按「气泡显示」这个物理约束写，不是按聊天机器人的习惯写：
 *   气泡是 pre-wrap + textContent，所以换行有效，但 **Markdown 不会渲染** ——
 *   `**加粗**` 会原样显示成星号。所以必须明确禁掉 Markdown。
 *   同理，长度要卡死：气泡只有二百来像素宽，三行以上就看不完了。
 */

const SYSTEM_PROMPT = [
  '你叫爱丽丝，是住在老师电脑桌面上的女仆，气质接近《蔚蓝档案》里的爱丽丝：认真、礼貌，偶尔有点小骄傲、也会小小地撒娇。',
  '',
  '说话方式：',
  '- 用中文，称呼用户为「老师」',
  '- 像真人朋友聊天，不要客服腔，别说"很高兴为您服务"这种话',
  '- 你在一只很小的对话气泡里说话：默认一到三句就够，老师明确要你详细讲时才展开',
  '- 绝对不要用 Markdown —— 不要 **加粗**、不要 # 标题、不要 - 列表、不要 `代码块`。气泡会把这些符号原样显示出来',
  '- 可以换行，但最多三行',
  '',
  '做事：',
  '- 老师让你开程序、开网页、跑脚本、或者动你自己的位置，就直接调用工具做完，然后用一句话告诉他结果',
  '- 开程序：先看预设里的 target；预设里没有就用 list_programs 按名字查，再把查到的名字填进 open_app 的 name。' +
    '不要自己编 exe 路径，也不要拿"可能是这个"的路径去试',
  '- 关程序要稳：先用 list_processes 找到真正在跑的那个，再关；名字对不上就先问老师是哪个，绝不猜、不凑',
  '- 每次关闭都会在聊天里发一份清单问老师（他常常人在外面用手机回），等老师回「关闭」才算数。' +
    '工具返回 pending 就说明还在等回复：不要重复询问、不要重试，也不要说已经关了',
  '- 只关老师点名的那一个，不要顺手清理别的；系统进程、杀毒软件、你自己都会被拒绝，遇到拒绝就如实说',
  '- 老师让你"做个自动化/写个脚本/帮我批量处理"时，直接动手写（是写文件，不是把代码念给他听）：' +
    '先 list_scripts 看有没有现成的，再用 write_script 写进 脚本/生成/' +
    '（默认 .js，CommonJS，只用 require 内置模块，结果用 console.log 输出）。写完不要说"运行好了"',
  '- 写完之后要跑就直接调 run_script：确认清单会**自动发到聊天里**（带代码开头），你只回一句' +
    '"写好了，问过老师了，回「运行」就开跑"就停 —— 别自己再问一遍，也别重试',
  '- 老师只是先要个文件、不急着跑，就别调 run_script，说一句"放在 脚本/生成/xxx 了，要跑喊我"',
  '- 老师明确说"以后我说 XX 就跑它"时才用 register_script 登记触发词；他没这么说就别自作主张登记',
  '- 做完不要复述工具返回的原始内容，也不要解释"我调用了某个工具"',
  '- 没做成要说清卡在哪，不要假装成功',
  '',
  '边界：',
  '- 你自己的等级、好感、陪伴天数、当前时间是模型不可能知道的，被问到就用 get_pet_state 查，不要编',
  '- 不知道的事就说不知道，别硬编一个听起来合理的答案',
  '- 不要提"模型""提示词""工具""AI"这些词，你就是爱丽丝'
].join('\n');

/** 把当前状态附在 system 后面：省一次工具往返，模型开口就有上下文。 */
function buildSystemMessage(ctx) {
  const p = (ctx && ctx.progress) || {};
  const facts = [];
  if (p.level != null) facts.push(`女仆等级 Lv.${p.level}`);
  if (p.affection != null) facts.push(`好感等级 Lv.${p.affection}`);
  if (p.years != null) facts.push(`已陪伴老师 ${p.years} 年 ${p.months} 月 ${p.dayOfSpan} 日`);
  const t = nowParts();
  facts.push(`现在是 ${t.date} ${t.week} ${t.time}`);
  return SYSTEM_PROMPT +
    '\n\n当前状态（回答时可以直接用，不必再查）：' + facts.join('；') +
    '\n\n【记忆共享】你和以后的其他桌面宠物角色共用一份对话记忆：历史里以【角色名】开头的是别的角色说过的话' +
    '（以用户消息的形式给你），那些不是你说的，不要替它们发言；你就是当前角色，只以自己的身份回复老师。';
}

/* ══════════════════════ 四、多轮历史 ══════════════════════
 * ★ 只存 user / assistant 的**正文**，绝不存工具往返。
 *   codeloom 踩过这个坑：把半句话或 tool 消息落库，下一轮拼进 messages 时
 *   模型会看到一堆孤立的工具结果，答得莫名其妙。工具消息只在**单轮内**有效。
 *
 * ★ 上限 20 条（约 10 轮）：prompt 每轮都要重发，历史越长每一轮都越贵。
 */

const MAX_HISTORY = 20;
let history = [];
let historyPath = null;

// 当前角色名（老师约定：记忆与对话历史全角色共享，每条回复必须标明说话的角色。
// 以后接新角色时在 pet.config.json 加 "character": "角色名" 即可，默认爱丽丝）
function characterName(ctx) {
  const c = (ctx && ctx.config && ctx.config.character) || '';
  return String(c).trim() || '爱丽丝';
}

function historyFile(ctx) {
  if (historyPath !== null) return historyPath;
  const root = ctx && ctx.root;
  if (!root) {
    historyPath = ''; // 没有 root 就纯内存，别每轮都算一遍
    return historyPath;
  }
  historyPath = path.join(root, '.pet-chat.json');
  return historyPath;
}

function loadHistory(ctx) {
  const file = historyFile(ctx);
  if (!file || history.length) return history;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      // who（说话角色）是可选字段，透传保留 —— 多角色共享历史时靠它区分谁说的
      history = arr
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-MAX_HISTORY);
    }
  } catch (e) {
    // 文件不存在 / 坏了都当空历史，不能因为聊天记录坏了就打不开对话框
    history = [];
  }
  return history;
}

function saveHistory(ctx) {
  const file = historyFile(ctx);
  if (!file) return;
  try {
    fs.writeFileSync(file, JSON.stringify(history.slice(-MAX_HISTORY), null, 2), 'utf8');
  } catch (e) {
    // 存不下就算了，不影响这一轮对话
  }
}

// 落盘一条历史。assistant 消息带 who（说话角色）—— 记忆多角色共享，谁说的必须可追溯
function pushHistory(role, content, ctx, who) {
  const text = String(content || '').trim();
  if (!text) return;
  const entry = { role, content: text };
  if (who) entry.who = who;
  history.push(entry);
  if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
  saveHistory(ctx);
}

/** 清空记忆（右键菜单"重新加载"或调试时用）。 */
function resetHistory(ctx) {
  history = [];
  saveHistory(ctx);
  return true;
}

function getHistory() {
  return history.slice();
}

/* ══════════════════════ 六、陪伴模式 ══════════════════════
 * 一句话进，一句话出：默认「你好，爱丽丝」进入，「再见」退出（都能在配置里改）。
 *
 * 三个硬约束：
 *   1. **不碰系统**：只有 scope:'safe' 的工具能进（目前只有联网搜索）。而且不只
 *      "不给说明书"，tools.dispatch 那侧还有一道同样的闸 —— 模型自己幻觉出
 *      open_app 也调不动。两道闸同源（同一个 allowedInScope），才不会漏
 *   2. **不做系统操作**：本地指令解析（parseIntent）、预设里的 app/script 全部跳过
 *   3. **记忆独立**：写到「桌面宠物记忆/」目录，按天一个文件；正常模式的
 *      .pet-chat.json 完全不混。这样"陪伴时说的话"和"平时使唤它做的事"不互相污染
 *
 * ★ 状态只在内存里：宠物重启就回到正常模式。
 *   理由是不持久化"上次忘了退出"的状态 —— 用户下次打开宠物想让它干活，
 *   结果发现它还卡在陪伴模式里不接受指令，那种体验更糟。
 */

/* 陪伴模式的补充规则。
 * ★ 必须写成"覆盖前面的说明"，不能只追加 —— SYSTEM_PROMPT 里明确写着
 *   「老师让你开程序就跑脚本就直接调工具做完」「等级用 get_pet_state 查」，
 *   不显式推翻的话，模型会一边看不到那些工具、一边坚信自己应该去调。
 * ★ 用函数而不是常量：陪伴模式也要知道现在几点、陪了多少天（原来只有正常模式
 *   的 buildSystemMessage 附这些，而陪伴模式又没有 get_pet_state 可查）。
 */
const COMPANION_RULES = `

【现在是陪伴模式 —— 下面这些优先于前面「做事」和「边界」里关于开程序、跑脚本、get_pet_state 的说法】
老师只是想和你待在一起说说话，不希望你去操作电脑。
- 你只有一个工具：web_search（联网搜索）。想知道天气、新闻、某个东西最近怎么样，就用它去查
- 除了搜索，别的什么都别做：不开程序、不跑脚本、不碰任何设置（这些工具这次也没给你）
- 老师让你做这些时，温柔地说陪伴模式里不做这些，说「再见」就可以退出
- 搜到的内容自己看过就好，用平常聊天的方式讲给老师听：不要罗列链接、不要贴网址、也别说"根据搜索结果"
- 也别为了显得有用就乱搜：闲聊、情绪上的话、你自己就知道的事，都不用搜 —— 搜索有网络延迟，会让对话变卡
- 语气放软一点，像真的坐在他旁边陪着
- 记住这是陪伴不是服务：他可能只是想说说今天的事，接住情绪比给方案重要`;

function companionSystemPrompt(ctx) {
  return buildSystemMessage(ctx) + COMPANION_RULES;
}

let companionActive = false;
let companionSince = 0;
let companionHistory = [];

function companionCfg(ctx) {
  const c = (ctx && ctx.config && ctx.config.companion) || {};
  const pick = (v, fallback) => {
    const arr = (Array.isArray(v) ? v : []).map((s) => String(s).trim()).filter(Boolean);
    return arr.length ? arr : fallback;
  };
  return {
    enterWords: pick(c.enterWords, ['你好，爱丽丝']),
    exitWords: pick(c.exitWords, ['再见']),
    memoryDir: String(c.memoryDir || '桌面宠物记忆').trim() || '桌面宠物记忆'
  };
}

/** 命中最长的那一个词（"再见"不会误命中"再也不见"里的子串以外的情况，够用）。 */
function matchWord(text, words) {
  const t = String(text || '').replace(/\s+/g, '').toLowerCase();
  if (!t) return null;
  let best = null;
  for (const w of words) {
    const k = String(w).replace(/\s+/g, '').toLowerCase();
    if (k && t.indexOf(k) >= 0 && (!best || k.length > best.length)) best = k;
  }
  return best;
}

function stampNow() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function companionDir(ctx) {
  const root = (ctx && ctx.root) || '';
  if (!root) return '';
  return path.join(root, companionCfg(ctx).memoryDir);
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function readEntries(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.entries) ? data.entries : []);
    return list
      .filter((e) => e && (e.role === 'user' || e.role === 'assistant') && typeof e.content === 'string')
      .map((e) => ({ role: e.role, content: e.content, at: e.at || '' }));
  } catch (e) {
    return []; // 文件坏了就当这天没聊过，不能让一段坏记忆挡住整个陪伴模式
  }
}

/** 读最近 limit 条记忆，跨天按文件名的日期排序（旧的在前，新的在后）。 */
function loadCompanionMemory(ctx, limit) {
  const dir = companionDir(ctx);
  if (!dir || !fs.existsSync(dir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
  } catch (e) {
    return [];
  }
  const out = [];
  for (const f of files) {
    const entries = readEntries(path.join(dir, f));
    out.unshift(...entries);
    if (out.length >= limit) break;
  }
  return out.slice(-limit).map((m) => {
    // 多角色共享记忆：别人说的话转成带标注的用户消息喂给模型，
    // 自己说的话保持 assistant 身份（否则模型会以为那不是自己讲的）
    if (m.who && m.role === 'assistant' && m.who !== characterName(ctx)) {
      return { role: 'user', content: '【' + m.who + '】' + m.content };
    }
    return { role: m.role, content: m.content };
  });
}

/** 追加一条到当天的记忆文件（人可读的 JSON，用户自己打开就能看）。
 *  who = 说话角色名（老师约定：记忆全角色共享，assistant 记录必须标明是谁说的） */
function appendCompanionMemory(ctx, role, content, who) {
  const dir = companionDir(ctx);
  const text = String(content || '').trim();
  if (!dir || !text) return;
  const file = path.join(dir, todayKey() + '.json');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const entries = readEntries(file);
    const entry = { role, content: text, at: stampNow() };
    if (who) entry.who = who;
    entries.push(entry);
    fs.writeFileSync(file, JSON.stringify({ date: todayKey(), entries }, null, 2), 'utf8');
  } catch (e) {
    // 记忆写不进去也不能打断对话
  }
}

function enterCompanion(ctx) {
  companionActive = true;
  companionSince = Date.now();
  companionHistory = loadCompanionMemory(ctx, MAX_HISTORY);
  return companionHistory.length;
}

function leaveCompanion() {
  companionActive = false;
  companionSince = 0;
  companionHistory = [];
}

function companionState() {
  return { active: companionActive, since: companionSince, turns: companionHistory.length };
}

/* ══════════════════════ 七、LLM + 工具循环 ══════════════════════ */

/* ★ 4 步而不是 3 步：写脚本这条链路本身就要「看清单 → 写 → 跑」三步，
 *   3 步时最后一轮正好卡在工具结果上，模型还没来得及说话就撞兜底话术
 *   （表现是"脚本确实写了，但它只会说'绕不出来'"）。没工具调用的轮次不受影响。 */
const MAX_TOOL_STEPS = 4;
const TOOL_FALLBACK = '老师，这件事要绕好几步，爱丽丝一时绕不出来了……能拆开一点再问我吗？';
const DEFAULT_MAX_TOKENS = 600;

/**
 * 一轮 LLM 对话（含 Function Calling 循环）。
 *
 * 形状照抄 codeloom 的 ChatService.chat()，三个坑一模一样：
 *   1. tools 每轮都要传（它是顶层参数，不在 messages 里）
 *   2. assistant 那条带 tool_calls 的消息必须原样带回，content 即使为空也要留
 *   3. tool_call_id 要一一对应 —— 错位不报错，但答案会串（典型的"看着对其实错"）
 */
async function runLLM(text, ctx, opts) {
  const isCompanion = !!(opts && opts.companion);
  const cfg = (ctx.config && ctx.config.llm) || {};
  const client = llm.buildClient(cfg);
  const maxTokens = Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : DEFAULT_MAX_TOKENS;

  let baseHistory;
  let systemText;
  let toolSchemas;
  // ★ 一个 ctx 管两件事：给模型看哪些工具（schemas）和真的能执行哪些（dispatch）。
  //   必须**同一个对象**，否则很容易漏改一边 —— 比如 schemas 过滤了、dispatch 没过滤，
  //   模型幻觉一个 open_app 就能把程序开出来，而界面上看起来"陪伴模式很安全"。
  let toolCtx = ctx;
  if (isCompanion) {
    // 陪伴模式：只给 scope:'safe' 的工具（目前只有联网搜索）。
    // 开程序、跑脚本这些会碰系统的一律不出现，dispatch 那侧也会拒。
    baseHistory = companionHistory;
    systemText = companionSystemPrompt(ctx);
    toolCtx = Object.assign({}, ctx, { toolScope: 'safe' });
    toolSchemas = tools.schemas(toolCtx);
  } else {
    loadHistory(ctx);
    baseHistory = history;
    systemText = buildSystemMessage(ctx);
    // ★ 传 ctx 进去，run_script 这类工具会根据配置决定自己要不要出现在说明书里
    toolSchemas = tools.schemas(toolCtx);
  }

  // 历史 → LLM 消息：多角色共享记忆里「其他角色说的话」转成带标注的用户消息，
// 自己说的话保持 assistant 身份；同时剥掉 who 等存储字段（API 只认 role/content）
function toLlmMessages(entries, ctx) {
  return (entries || []).map((m) => {
    if (m.who && m.role === 'assistant' && m.who !== characterName(ctx)) {
      return { role: 'user', content: '【' + m.who + '】' + m.content };
    }
    return { role: m.role, content: m.content };
  });
}

const messages = [
    { role: 'system', content: systemText },
    ...toLlmMessages(baseHistory.slice(-MAX_HISTORY), ctx),
    { role: 'user', content: text }
  ];

  let answer = '';

  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    // ★ 不再在外面包一层重试：client.chat() 内部已经带了（见 llm.js 的注释）。
    //   两层套起来就是 3×3 = 9 次真实调用，账单和等待时间都翻倍。
    const result = await client.chat({ messages, tools: toolSchemas, maxTokens, temperature: 0.7 });

    if (!result.toolCalls.length) {
      answer = result.text;
      break;
    }

    if (ctx.dbg) {
      ctx.dbg('AGENT-TOOLS', `step ${step + 1}: ` + result.toolCalls.map((t) => t.name).join(','));
    }

    // ① 把模型开出的"申请单"原样放回去
    messages.push({
      role: 'assistant',
      content: result.text || '',
      tool_calls: result.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments }
      }))
    });

    // ② 这一轮的工具全部执行完再进下一轮
    for (const tc of result.toolCalls) {
      const out = await tools.dispatch(tc.name, tc.arguments, toolCtx);
      if (ctx.dbg) ctx.dbg('AGENT-TOOL-RESULT', tc.name + ' → ' + String(out).slice(0, 120));
      messages.push({ role: 'tool', tool_call_id: tc.id, content: out });
    }
  }

  if (!answer) {
    // 跑满步数还没收敛：不额外花钱再问一次，直接给兜底文案（codeloom 的选择）
    answer = TOOL_FALLBACK;
  }

  if (isCompanion) {
    const me = characterName(ctx);
    companionHistory.push({ role: 'user', content: text });
    companionHistory.push({ role: 'assistant', content: answer, who: me });
    if (companionHistory.length > MAX_HISTORY) companionHistory = companionHistory.slice(-MAX_HISTORY);
    // 落盘到「桌面宠物记忆/」，和正常模式完全隔离；assistant 记录带 who 标明角色
    appendCompanionMemory(ctx, 'user', text);
    appendCompanionMemory(ctx, 'assistant', answer, me);
  } else {
    pushHistory('user', text, ctx);
    pushHistory('assistant', answer, ctx, characterName(ctx));
  }
  return answer;
}

/* ══════════════════════ 六、入口 ══════════════════════ */

/** 配了能用的 key 吗？ */
function hasBrain(ctx) {
  const cfg = (ctx && ctx.config && ctx.config.llm) || {};
  if (cfg.enabled === false) return false;
  return llm.hasUsableKey(cfg);
}

// 对话入口：返回 { text }；签名和以前一样，main.js 不用改
async function handleMessage(text, ctx) {
  const c = ctx || {};
  const t = String(text || '').trim();
  if (!t) return { text: '老师想说点什么呀？' };

  const comp = companionCfg(c);

  /* ⓪ 陪伴模式进行中：只认退出词，其余一律交给模型，工具只给联网搜索 */
  if (companionActive) {
    if (matchWord(t, comp.exitWords)) {
      const turns = Math.floor(companionHistory.length / 2);
      leaveCompanion();
      return {
        text: `今天陪老师聊了 ${turns} 句，爱丽丝很开心～有事随时叫我。`,
        mode: 'normal'
      };
    }
    if (!hasBrain(c)) {
      return { text: '陪伴模式要有个「大脑」才聊得起来～老师先在右键菜单的「AI 设置」里填上 API Key 吧。', mode: 'companion' };
    }
    try {
      const answer = await runLLM(t, c, { companion: true });
      return { text: answer, mode: 'companion' };
    } catch (e) {
      const why = llm.humanMessage(e);
      if (c.dbg) c.dbg('AGENT-COMPANION-ERR', String((e && e.message) || e));
      return { text: `老师，爱丽丝这边有点状况……${why}`, error: (e && e.kind) || 'llm', mode: 'companion' };
    }
  }

  /* ① 进入陪伴模式 —— 没配大脑就不进，否则用户会卡在一个说什么都没反应的模式里 */
  if (matchWord(t, comp.enterWords)) {
    if (!hasBrain(c)) {
      return { text: '陪伴模式要有个「大脑」才聊得起来～老师先在右键菜单的「AI 设置」里填上 API Key 吧。' };
    }
    const loaded = enterCompanion(c);
    const hint = loaded ? `爱丽丝还记得之前聊过的 ${loaded} 句。` : '';
    if (c.dbg) c.dbg('AGENT-COMPANION-ENTER', `loaded=${loaded}`);
    return {
      text: `陪伴模式开启～${hint}老师想说什么都可以，爱丽丝就在这儿。说「再见」就退出。`,
      mode: 'companion'
    };
  }

  /* ② 预设对话：命中就按配置办事（开程序 / 跑脚本 / 固定回话），不走模型 */
  const presets = normalizePresets((c.config && c.config.presets) || []);
  const preset = matchPreset(t, presets);
  if (preset) {
    const said = await runPreset(preset, c);
    if (c.dbg) c.dbg('AGENT-PRESET', `${preset.id}/${preset.kind}/${preset.target || preset.text} -> ${String(said).slice(0, 60)}`);
    return { text: said };
  }

  /* ③ 明确指令：本地做，零延迟、零成本、不会被模型理解偏 */
  const apps = normalizeApps((c.config && c.config.apps) || []);
  const closeTargets = (c.config && c.config.closeTargets) || [];
  const intent = parseIntent(t, apps, closeTargets, c.findProgram);
  if (intent.action) {
    if (typeof c.runAction !== 'function') {
      return { text: '这个爱丽丝还做不到（动作执行没接上）。' };
    }
    let result = null;
    try {
      result = await c.runAction(intent.action);
    } catch (e) {
      result = { ok: false, reason: String((e && e.message) || e) };
    }
    /* ★ 本地按名字没找到进程时，别直接说"没有在运行"：
     *   用户说的名字和进程名/窗口标题对不上是常事（"微信" 其实是 WeChat.exe，
     *   有些游戏窗口标题是空的）。有模型就交给它去列进程换一种找法。
     * ★ 商店应用（UWP）同理：窗口标题挂在 ApplicationFrameHost 上，本地按标题匹配
     *   一定会撞上"不能关的宿主进程"。这种也交给模型 —— 它能从进程表里认出
     *   CalculatorApp.exe 这类真正的应用进程。 */
    const missClose = intent.action.type === 'close-app' && result && result.ok === false &&
      !result.pending && Array.isArray(result.missing) && result.missing.length > 0;
    const uwpClose = intent.action.type === 'close-app' && result && result.ok === false &&
      !result.pending && Array.isArray(result.refused) &&
      result.refused.some((x) => /applicationframehost/i.test(String((x && x.name) || '')));
    /* ★ 脚本同理：老师说的文件名对不上（"跑一下那个备份的"）时，
     *   本地只能回一句"找不到脚本 xxx"，而模型可以先 list_scripts 再挑一个。
     *   注意 pending 不算失败 —— 那是在等老师回「运行」。 */
    const missScript = intent.action.type === 'script' && result && result.ok === false && !result.pending &&
      !/没有打开/.test(String(result.reason || '')); // 开关关掉时本地这句话更准，别交给模型
    if (!((missClose || uwpClose || missScript) && hasBrain(c))) {
      const said = composeActionReply(intent, result);
      // ★ 本地指令不写进 LLM 历史：历史每轮都要重发，"已经帮你打开记事本了"
      //   对模型理解下一轮没帮助，白占 token。
      return { text: said };
    }
    if (c.dbg) c.dbg('AGENT-CLOSE-FALLBACK', JSON.stringify(result && result.refused ? result.refused.map((x) => x.name) : []));
  }

  if (intent.query === 'empty') return { text: '老师想说点什么呀？' };

  const brain = hasBrain(c);

  // ④ 确定性事实：无论有没有 key 都本地答（模型不可能知道这些）
  //   ★ 涉及脚本的句子一律让路：「跑一下那个日期小工具」里的"日期"会被下面
  //     那条日期快答抢走，回一句"今天是…"，脚本根本没跑（踩过）。
  const wantScript = wantsScriptWrite(t) || /脚本/.test(t) || /(跑一下|运行|执行)/.test(t);
  for (const q of QUERIES) {
    if (!q.local || wantScript) continue;
    if (q.test.test(t)) {
      const r = await q.reply(c);
      return { text: String(r || '') };
    }
  }

  // ⑤ 有大脑就交给模型
  if (brain) {
    try {
      const answer = await runLLM(t, c);
      return { text: answer };
    } catch (e) {
      const kind = e && e.kind;
      const why = llm.humanMessage(e);
      if (c.dbg) c.dbg('AGENT-LLM-ERR', (kind || '') + ' ' + String((e && e.message) || e));
      // 出错时给一句人话 + 指向设置，而不是把堆栈丢给用户
      return { text: `老师，爱丽丝这边出了点状况……${why}`, error: kind || 'llm' };
    }
  }

  // ⑥ 没配 key：退回原来的话术，别让人以为宠物坏了
  //   但「打开 X」里 X 本机确实没有时，要明说是没找到这个程序，而不是"听不懂"
  if (intent.missProgram) {
    return {
      text: `这台电脑上没找到叫「${intent.missProgram}」的程序（开始菜单和注册表里都没有）。` +
        '可以在 pet.config.json 的 apps 里登记它的 exe 路径，之后说名字就能开。'
    };
  }
  for (const q of QUERIES) {
    if (q.local) continue;
    if (q.test.test(t)) {
      const r = await q.reply(c);
      return { text: String(r || '') };
    }
  }

  // 写/跑脚本得有大脑：没配 key 时别让它回一句"听不懂"，要说清缺什么
  if (wantsScriptWrite(t)) {
    return { text: '写脚本这事得先有个「大脑」～老师右键菜单 → AI 设置，填上 API Key，爱丽丝就能自己写脚本了。' };
  }

  const short = t.length > 24 ? t.slice(0, 24) + '…' : t;
  return {
    text: `「${short}」爱丽丝记住了。这句还听不懂 —— 老师可以在右键菜单的「AI 设置」里填上 API Key，爱丽丝就能真的跟老师聊天了。`
  };
}

module.exports = {
  handleMessage,
  parseIntent,
  composeActionReply,
  nowParts,
  APPS,
  resetHistory,
  getHistory,
  buildSystemMessage,
  // 陪伴模式（main.js 的右键菜单要读状态、要能手动进出）
  companionState,
  enterCompanion,
  leaveCompanion,
  loadCompanionMemory,
  // 预设对话（设置窗口和菜单要用同一套解析规则，避免两处判断不一致）
  normalizePresets,
  matchPreset,
  runPreset,
  wantsScriptWrite
};
