/* 本地工具注册表（Function Calling）—— 模型"能做什么"的唯一清单
 *
 * 职责边界（违反就是分层破了，而且不会报错）：
 *   - 这里只做三件事：**声明 schema**、**按名字派发**、**把异常转成给模型看的文本**
 *   - 不碰窗口、不 require electron —— 要动系统就通过 ctx.runAction 转给 capabilities.js
 *   - 不认识 HTTP，不认识 LLM 协议
 *
 * ★ 为什么工具要单独成一层：
 *   模型不认识代码里的函数，它只认识一份 **JSON Schema 说明书**。
 *   「注册」= 把说明书交给模型；「派发」= 按模型给的名字和参数真正执行。
 *
 * ★ 加自己的工具只需要一步（这是本文件存在的意义）：
 *
 *       const { registerTool } = require('./tools');
 *       registerTool({
 *         name: 'weather',
 *         description: '查某个城市的天气。用户问天气时用；别拿它查历史天气。',
 *         parameters: {
 *           type: 'object',
 *           properties: { city: { type: 'string', description: '城市名，如 杭州' } },
 *           required: ['city']
 *         },
 *         handler: async (args, ctx) => `杭州今天多云，18~24℃`   // 返回值会转成字符串给模型
 *       });
 *
 *   不用改 schema 数组、不用改 dispatch 表 —— 三者由 registerTool 一起登记，
 *   少写一处就出 bug 是 codeloom 那版设计的痛点，这里合掉了。
 *
 * ★ 三条硬规矩（踩过就知道）：
 *   1. handler 抛异常 = 派发层兜住并转成 {ok:false,error} 文本，绝不冒泡到对话
 *      模型看到 "error: ..." 会自己改口，用户得到的是"我做不到"，而不是对话崩掉
 *   2. 返回值一律转字符串再截断：工具吐几千字，下一轮 prompt 跟着涨，
 *      而 prompt 是每轮重发的 —— 一次疏忽让后面每一轮都变贵
 *   3. description 要写清**什么时候不该用**。只写"能做什么"，
 *      模型会拿计算器去算"(2024+3)年"这种不该算的东西
 */

'use strict';

const { normalizeApps } = require('./capabilities');
const search = require('./search');

const MAX_RESULT_CHARS = 2000;

/* ══════════════════════ 一、注册表 ══════════════════════ */

const REGISTRY = new Map();

/**
 * 登记一个工具。
 * @param {{name:string, description:string, parameters:Object, handler:Function,
 *          enabled?:Function, scope?:'system'|'safe'}} spec
 *   enabled(ctx) 返回 false 时，这个工具**不会出现在这一轮的说明书里**
 *   —— 用来做"配置里没开脚本功能就别让模型看见 run_script"这类开关，
 *   比让模型调了再报错体验好得多（也省 token）。
 *
 *   scope 决定它在「受限模式」（ctx.toolScope === 'safe'，即陪伴模式）里能不能用：
 *     'system'（**默认**）— 会碰系统的东西：开程序、跑脚本、读宠物状态
 *     'safe'            — 只读外部信息、无副作用：联网搜索
 *   ★ 默认必须是 'system'。这样以后新加一个危险工具、忘了标 scope，
 *     它在陪伴模式里自动出不来（安全的那一侧默认）。
 *     反过来（默认 safe）就危险了：漏标一次，陪伴模式就多一个能操作电脑的口子。
 */
function registerTool(spec) {
  const s = spec || {};
  const name = String(s.name || '').trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name)) {
    throw new Error(`工具名不合法：${name || '(空)'}；只允许字母数字下划线，且不能以数字开头`);
  }
  if (!String(s.description || '').trim()) {
    throw new Error(`工具 ${name} 缺少 description —— 模型靠它判断什么时候用`);
  }
  if (typeof s.handler !== 'function') {
    throw new Error(`工具 ${name} 缺少 handler`);
  }
  const scope = s.scope === 'safe' ? 'safe' : 'system';
  REGISTRY.set(name, {
    name,
    description: String(s.description),
    parameters: s.parameters || { type: 'object', properties: {} },
    handler: s.handler,
    enabled: typeof s.enabled === 'function' ? s.enabled : null,
    scope
  });
  return name;
}

/** 取消登记（加工具写错了想撤掉时用）。 */
function unregisterTool(name) {
  return REGISTRY.delete(String(name));
}

function listTools() {
  return Array.from(REGISTRY.keys());
}

/**
 * 取某个工具这一轮真正生效的参数 schema。
 * parameters 允许写成 `(ctx) => schema` —— 程序表、脚本清单这类东西是用户随时可改的，
 * 写死成常量会退化成"改配置要重启宠物"。
 */
function paramsOf(tool, ctx) {
  if (!tool) return { type: 'object', properties: {} };
  if (typeof tool.parameters !== 'function') return tool.parameters;
  try {
    return tool.parameters(ctx || {}) || { type: 'object', properties: {} };
  } catch (e) {
    // 生成 schema 时出错（比如配置被改坏）→ 退化成"无参数"，本轮这个工具调不动，
    // 但其它工具和对话不受影响
    return { type: 'object', properties: {} };
  }
}

/**
 * 这个工具在当前 ctx 下能不能用。
 *
 * ctx.toolScope 缺省（正常模式）= 'all'，全部可用；
 * ctx.toolScope === 'safe'（陪伴模式）= 只有 scope:'safe' 的工具。
 * schemas() 和 dispatch() **都**调这一个函数 —— 两处的判断必须同源，
 * 否则很容易出现"看不见但调得动"（模型幻觉出一个工具名就绕过去了）。
 */
function allowedInScope(tool, ctx) {
  const scope = (ctx && ctx.toolScope) || 'all';
  if (scope === 'all') return true;
  return !!tool && tool.scope === 'safe';
}

/**
 * 生成给模型看的 tools 数组。
 * ★ 每次请求都要传（tools 是顶层参数，不在 messages 里）——
 *   少传一轮，那一轮模型就像忘了自己会用工具。
 */
function schemas(ctx) {
  const out = [];
  for (const t of REGISTRY.values()) {
    if (!allowedInScope(t, ctx)) continue;
    if (t.enabled) {
      let ok = false;
      try { ok = !!t.enabled(ctx || {}); } catch (e) { ok = false; }
      if (!ok) continue;
    }
    out.push({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: paramsOf(t, ctx) }
    });
  }
  return out;
}

/* ══════════════════════ 二、参数校验 ══════════════════════
 * 自己写而不引 zod / ajv：本项目零新增依赖（和桌宠其余部分一致）。
 * 只支持 JSON Schema 的一个子集 —— type / required / enum / properties / description。
 * 够用，而且报错信息是中文的，模型更容易改对。
 */

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function validateArgs(schema, raw) {
  const s = schema || { type: 'object' };
  if (typeOf(raw) !== 'object') {
    throw new Error('参数必须是 JSON 对象，例如 {"target": "notepad"}');
  }
  const props = s.properties || {};
  const required = Array.isArray(s.required) ? s.required : [];

  for (const key of required) {
    if (raw[key] === undefined) throw new Error(`缺少必填参数 ${key}`);
  }

  const out = {};
  for (const [key, decl] of Object.entries(props)) {
    const v = raw[key];
    if (v === undefined) continue;
    const want = decl && decl.type;
    const got = typeOf(v);
    if (want === 'number' || want === 'integer') {
      const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`参数 ${key} 应该是数字`);
      if (want === 'integer' && !Number.isInteger(n)) throw new Error(`参数 ${key} 应该是整数`);
      out[key] = n;
      continue;
    }
    if (want && got !== want) {
      throw new Error(`参数 ${key} 应该是 ${want}，收到的是 ${got}`);
    }
    if (Array.isArray(decl.enum) && decl.enum.length && !decl.enum.includes(v)) {
      throw new Error(`参数 ${key} 只能是：${decl.enum.join(' / ')}`);
    }
    out[key] = v;
  }

  // 模型偶尔会编不存在的字段（比如把 target 写成 app）。
  // 这里直接忽略掉，但在原来的原始对象上已经提醒不到它了 —— 所以下面用一句统一提示。
  const unknown = Object.keys(raw).filter((k) => !(k in props));
  if (unknown.length) {
    throw new Error(`不认识的参数：${unknown.join(', ')}；可用参数：${Object.keys(props).join(', ') || '(无)'}`);
  }
  return out;
}

/* ══════════════════════ 三、派发 ══════════════════════ */

function ok(result) {
  return JSON.stringify({ ok: true, result: String(result) });
}

function fail(error) {
  return JSON.stringify({ ok: false, error: String(error) });
}

/**
 * 按名字执行工具，返回**字符串**（会原样塞进 role:"tool" 的 content）。
 *
 * 核心原则：**任何失败都变成文本，绝不往上抛**。
 * 模型看到 "error: 未知工具 xxx" 会自己改口，用户得到的是"我做不到"，
 * 而不是整个对话 500。
 */
async function dispatch(name, rawArgs, ctx) {
  const tool = REGISTRY.get(String(name || ''));
  if (!tool) {
    return fail(`未知工具 ${name}；可用：${Array.from(REGISTRY.keys()).sort().join(', ') || '(无)'}`);
  }

  // ★ 第二道闸，和 schemas() 同一个判断。
  //   schemas 只是"不告诉模型有这个工具"，但模型完全可能凭上一轮的记忆
  //   或自己的幻觉直接开出一张 open_app 的申请单 —— 那时只有这道闸能拦住。
  //   "看不见"和"调不动"必须同时成立，才是真的安全。
  if (!allowedInScope(tool, ctx)) {
    return fail(`工具 ${name} 在当前模式下不可用（现在只能做联网搜索）`);
  }

  // schemas() 已经在过滤 enabled，但同样"看不见 ≠ 调不动"：
  // 用户在设置里关掉了联网搜索，模型却幻觉调用一次，对话内容照样会被发到搜索引擎。
  // 配置层面的关闭也必须在执行口生效。
  if (tool.enabled) {
    let on = true;
    try { on = !!tool.enabled(ctx || {}); } catch (e) { on = false; }
    if (!on) return fail(`工具 ${name} 已被配置关闭`);
  }

  let parsed;
  try {
    // ★ 空串要当 {} 处理：无参工具模型经常给 "" 而不是 "{}"
    const text = String(rawArgs == null ? '' : rawArgs).trim();
    parsed = text ? JSON.parse(text) : {};
  } catch (e) {
    return fail('参数不是合法 JSON：' + String((e && e.message) || e));
  }

  let args;
  try {
    args = validateArgs(paramsOf(tool, ctx), parsed);
  } catch (e) {
    return fail('参数校验失败：' + String((e && e.message) || e));
  }

  let result;
  try {
    result = await tool.handler(args, ctx || {});
  } catch (e) {
    // ★ 用 catch 全部异常是**故意的**：工具是"不可信输入的执行现场"，
    //   除零、文件不存在、进程起不来都可能发生，全都该由模型转述。
    return fail(`${(e && e.name) || 'Error'}: ${(e && e.message) || e}`);
  }

  let text;
  if (typeof result === 'string') text = result;
  else if (result == null) text = '已完成';
  else {
    try { text = JSON.stringify(result); } catch (e) { text = String(result); }
  }
  if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + '... (已截断)';
  return ok(text);
}

/* ══════════════════════ 四、内置工具 ══════════════════════
 * 全部通过 ctx.runAction 转给 capabilities.js，执行规则只有一份，
 * 不会出现"聊天里能开记事本、agent 里却开不了"这种两套规则打架的情况。
 *
 * 进程/程序相关的分工：
 *   list_processes  看**正在跑**的（关程序前找目标）
 *   list_programs   看**装了什么**（开程序前找名字）
 *   close_app       关（永远先发清单问人）
 *   open_app        开（预设 key / 索引里的名字 / 索引里出现过的 exe 路径）
 */

function appsOf(ctx) {
  const cfg = (ctx && ctx.config) || {};
  return normalizeApps(cfg.apps);
}

function needAction(ctx) {
  if (typeof ctx.runAction !== 'function') {
    throw new Error('这台宠物的动作执行器没接上');
  }
  return ctx.runAction;
}

registerTool({
  name: 'open_app',
  description:
    '在这台电脑上打开一个程序。用户明确说"打开/启动/运行某某"时使用（"记事本真难用"不是在让你打开它）。' +
    '★ 首选 target（预设里登记过的程序）；没有就先用 list_programs 查名字，再把它给的 name 或 path 填进来。' +
    '★ path 只能照抄 list_programs 返回的路径，不许自己拼、也不许猜别处的 exe。',
  // ★ parameters 写成函数：程序表是**用户可配置**的，enum 必须每轮按当前配置现算。
  //   如果写死成常量，用户新加的 UU 加速器要重启才生效，而且模型会拿到过期的枚举。
  parameters: (ctx) => {
    const apps = appsOf(ctx);
    return {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: apps.map((a) => a.key),
          description: '预设程序标识（有就直接用这些）：' + apps.map((a) => `${a.key}(${a.name})`).join('、')
        },
        name: {
          type: 'string',
          description: '程序名，用用户嘴里的说法（"网易云音乐"、"Steam"）。不在预设里时用它，会去本机已安装程序里找'
        },
        path: { type: 'string', description: '完整 exe 路径，**只能照抄 list_programs 给出的路径**' }
      }
    };
  },
  handler: async (args, ctx) => {
    const req = { type: 'open-app' };
    if (args.target) req.target = String(args.target);
    if (args.name) req.name = String(args.name).trim();
    if (args.path) {
      const p = String(args.path).trim();
      // ★ 模型给的路径必须是"这台电脑上真实存在的程序"（在索引里查得到）：
      //   否则等于让模型随手执行任意 exe —— 一条注入的网页就能变成远程执行。
      if (typeof ctx.programKnown !== 'function' || !ctx.programKnown(p)) {
        throw new Error('只能打开这台电脑上已安装的程序：先用 list_programs 查，再把它的路径原样填进来');
      }
      req.path = p;
    }
    if (!req.target && !req.name && !req.path) throw new Error('target / name / path 至少要给一个');
    const r = await needAction(ctx)(req);
    if (!r || r.ok === false) throw new Error((r && r.reason) || '打开失败');
    return `已打开${(r && r.name) || req.name || req.target}`;
  }
});

registerTool({
  name: 'list_programs',
  description:
    '列出这台电脑上安装/可启动的程序（开始菜单快捷方式 + 商店应用 + 注册表登记的程序）。' +
    '用户要打开的程序不在预设里、或你想确认某个名字到底对应什么程序时用它；' +
    '也能回答"我电脑上有什么程序"。它给的 name 可以直接填进 open_app。',
  parameters: {
    type: 'object',
    properties: {
      keyword: { type: 'string', description: '只列名字包含这个词的程序，例如 "steam"、"音乐"。不填就按名字列前 20 个' },
      limit: { type: 'integer', description: '最多返回几条，默认 20，最多 50' }
    }
  },
  enabled: (ctx) => typeof ctx.listPrograms === 'function',
  handler: async (args, ctx) => {
    const kw = String(args.keyword || '').trim();
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
    const r = await ctx.listPrograms(kw, limit);
    if (!r || r.ok === false) throw new Error((r && r.reason) || '列不出程序清单');
    if (!r.list || !r.list.length) {
      return kw ? `没有名字包含「${kw}」的程序。` : '程序清单还是空的（扫描可能还没跑完）。';
    }
    const rows = r.list.map((e) => {
      const how = e.kind === 'appid' ? '商店应用' : e.kind === 'lnk' ? '快捷方式' : 'exe';
      const target = e.kind === 'lnk' ? (e.exe || e.target) : e.target;
      return `· ${e.name}  [${how}]  ${target}`;
    });
    const head = kw
      ? `名字包含「${kw}」的程序 ${r.total} 个（显示前 ${r.list.length} 个）：`
      : `本机共 ${r.count} 个可启动程序，按名字列前 ${r.list.length} 个：`;
    return head + '\n' + rows.join('\n');
  }
});

registerTool({
  name: 'list_processes',
  description:
    '列出当前正在运行的程序（进程名、窗口标题、PID、占用内存）。' +
    '用户要你关闭某个程序时**先用它**找到准确的目标：用户说的往往是窗口标题里的中文（"边狱巴士"），' +
    '而进程名是 aalc.exe 这种，直接猜名字很容易关错或关不掉。' +
    '也可以用它回答"我现在开着什么"。不要拿系统进程列表当闲聊素材。',
  parameters: {
    type: 'object',
    properties: {
      keyword: { type: 'string', description: '只看名字或窗口标题包含这个词的进程，例如 "边狱" 或 "aalc"。不填就返回占内存最多的那些' },
      limit: { type: 'integer', description: '最多返回几条，默认 25，最多 60' }
    }
  },
  enabled: (ctx) => typeof ctx.listProcesses === 'function',
  handler: async (args, ctx) => {
    const r = await ctx.listProcesses();
    if (!r || r.ok === false) throw new Error((r && r.reason) || '列不出进程');

    const kw = String(args.keyword || '').trim();
    let list = kw
      ? r.procs.filter((p) => p.name.toLowerCase().includes(kw.toLowerCase()) ||
          p.title.toLowerCase().includes(kw.toLowerCase()))
      : r.procs.slice();

    const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 60);
    // 有窗口的排前面（用户说的"关掉那个程序"基本都指有窗口的），再按内存降序
    list.sort((a, b) => (!!b.title - !!a.title) || (b.mem - a.mem));
    const shown = list.slice(0, limit);

    if (!shown.length) {
      return kw ? `没有名字或标题包含「${kw}」的进程。` : '现在没有可列出的进程。';
    }
    const mb = (n) => Math.round((n || 0) / 1048576);
    const rows = shown.map((p) => {
      const title = p.title ? `「${p.title.slice(0, 40)}」` : '';
      return `· ${p.name}${title}  PID ${p.pid}  ${mb(p.mem)}MB`;
    });
    const head = kw
      ? `匹配「${kw}」的进程 ${list.length} 个：`
      : `共 ${r.procs.length} 个进程，按内存列前 ${shown.length} 个（有窗口的优先）：`;
    return head + '\n' + rows.join('\n');
  }
});

registerTool({
  name: 'close_app',
  description:
    '强制关闭正在运行的程序。用户明确说"关掉/退出/结束某个程序"时使用。' +
    '★ 规则一：先用 list_processes 确认目标，名字对不上就先问用户，**不要猜、不要凑**。' +
    '★ 规则二：只关用户点名的那一个，不要"顺手"多关几个；用户没点名的程序一律不动。' +
    '★ 规则三：调用后会在聊天里向用户发一条确认清单（用户可能人在外面、用手机看），' +
    '必须等用户回「关闭」才会真的关。返回 pending 就是还在等回复 —— ' +
    '这时回一句「已经问过老师了，等回复」就停，**不要重复询问、不要自己重试**。' +
    '系统进程、杀毒软件、宠物自己都会被拒绝，遇到拒绝就如实告诉用户。',
  parameters: {
    type: 'object',
    properties: {
      names: {
        type: 'array',
        items: { type: 'string' },
        description: '进程名或窗口标题关键词，例如 ["AALC.exe"] 或 ["边狱巴士"]。可以是多个'
      },
      pids: {
        type: 'array',
        items: { type: 'integer' },
        description: '精确 PID（list_processes 里看到的）。知道 PID 时优先用它，比名字准得多'
      },
      reason: { type: 'string', description: '一句话说明为什么关它，会显示在确认框里帮用户判断' }
    }
  },
  enabled: (ctx) => {
    // 缺省视为开启：老配置里没有 chat.allowClose 这一段也要能关程序
    const chat = ((ctx && ctx.config && ctx.config.chat) || {});
    return !!(chat.allowClose !== false && typeof ctx.runAction === 'function');
  },
  handler: async (args, ctx) => {
    const names = (Array.isArray(args.names) ? args.names : args.names ? [args.names] : [])
      .map((s) => String(s).trim()).filter(Boolean);
    const pids = (Array.isArray(args.pids) ? args.pids : args.pids ? [args.pids] : [])
      .map((n) => Number(n)).filter((n) => n > 0);
    if (!names.length && !pids.length) throw new Error('没说要关哪个进程（names 或 pids 至少给一个）');

    const r = await needAction(ctx)({ type: 'close-app', names, pids, reason: args.reason });
    const label = (p) => `${p.name}${p.title ? `「${p.title.slice(0, 20)}」` : ''}(PID ${p.pid})`;

    if (r && r.pending) {
      return '已经在聊天里向用户发出确认清单，等用户回「关闭」。现在什么都还没关，' +
        '回一句「清单已经发出去了，等老师确认」就停下，不要重复询问也不要重试。';
    }
    if (r && r.canceled) return '用户取消了这次关闭，没有关闭任何程序。这件事就到此为止，不要重试或追问。';
    if (!r || r.ok === false) {
      const partly = r && Array.isArray(r.closed) && r.closed.length
        ? `已关闭 ${r.closed.map(label).join('、')}，但`
        : '';
      throw new Error(partly + ((r && r.reason) || '关闭失败'));
    }
    return `已关闭：${r.closed.map(label).join('、')}`;
  }
});

registerTool({
  name: 'open_url',
  description:
    '用系统默认浏览器打开一个网址。用户给了具体网址或说"打开某网站"时使用；' +
    '只支持 http/https，不要用它做搜索（搜索请让用户自己决定关键词）。',
  parameters: {
    type: 'object',
    properties: { url: { type: 'string', description: '完整网址，必须 http:// 或 https:// 开头' } },
    required: ['url']
  },
  handler: async (args, ctx) => {
    const r = await needAction(ctx)({ type: 'open-url', url: args.url });
    if (!r || r.ok === false) throw new Error((r && r.reason) || '打开失败');
    return `已打开 ${args.url}`;
  }
});

registerTool({
  name: 'pet_control',
  description:
    '控制这个桌面宠物自己的显隐与位置。用户说"躲起来/回来/回到右下角"时使用。' +
    '注意：调用 hide 之后用户就看不到你了，除非用户明确要求，否则不要主动隐藏自己。',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        enum: ['hide', 'show', 'reset'],
        description: 'hide=隐藏起来；show=重新出现；reset=回到屏幕右下角原位'
      }
    },
    required: ['command']
  },
  handler: async (args, ctx) => {
    const r = await needAction(ctx)({ type: 'pet', cmd: args.command });
    if (!r || r.ok === false) throw new Error((r && r.reason) || '操作失败');
    return { hide: '已经躲起来了', show: '已经重新出现', reset: '已经回到右下角' }[args.command] || '已完成';
  }
});



registerTool({
  name: 'calculator',
  description:
    '计算只含四则运算、取模、乘方与括号的算术表达式，返回精确数值。' +
    '需要精确算数时使用；不要用它做单位换算、解方程、日期推算或任何需要外部数据的事。',
  parameters: {
    type: 'object',
    properties: { expression: { type: 'string', description: '要计算的表达式，例如 (12+5)*3/2 或 2**10' } },
    required: ['expression']
  },
  handler: async (args) => String(evaluate(args.expression))
});

registerTool({
  name: 'get_pet_state',
  description:
    '读取这只桌面宠物自己的状态：当前时间、日期、女仆等级、好感等级、陪伴时长。' +
    '这些是模型自己不知道的事实，被问到时必须查，不要编。',
  parameters: { type: 'object', properties: {} },
  handler: async (args, ctx) => {
    const p = (ctx && ctx.progress) || {};
    const now = new Date();
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    const parts = [
      `现在时间 ${pad(now.getHours())}:${pad(now.getMinutes())}`,
      `日期 ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
      '星期' + ['日', '一', '二', '三', '四', '五', '六'][now.getDay()]
    ];
    if (p.level != null) parts.push(`女仆等级 Lv.${p.level}（${p.levelInto || 0}/${p.levelNeed || 0}）`);
    if (p.affection != null) parts.push(`好感等级 Lv.${p.affection}（${p.affectionInto || 0}/${p.affectionNeed || 0}）`);
    if (p.years != null) parts.push(`已陪伴 ${p.years} 年 ${p.months} 月 ${p.dayOfSpan} 日`);
    return parts.join('；');
  }
});

/* ── 联网搜索 ─────────────────────────────────────────
 * 这是**唯一** scope:'safe' 的工具：只发 GET、只读、不碰本地任何东西。
 * 陪伴模式给模型的就是它一个 —— 所以这里的 description 要写得足够细，
 * 让模型知道什么时候该搜、什么时候别搜（搜一次有网络延迟，白搜会让
 * 陪伴对话变得很卡）。
 * ─────────────────────────────────────────────────────── */

const MAX_SNIPPET_CHARS = 160;

function formatSearchForModel(r) {
  const lines = [`搜索「${r.query}」（来源 ${r.engine}，共 ${r.items.length} 条）：`];
  r.items.forEach((it, i) => {
    lines.push(`${i + 1}. ${it.title}`);
    if (it.snippet) {
      const s = it.snippet.length > MAX_SNIPPET_CHARS
        ? it.snippet.slice(0, MAX_SNIPPET_CHARS) + '…'
        : it.snippet;
      lines.push(`   ${s}`);
    }
    if (it.url) lines.push(`   ${it.url}`);
  });
  return lines.join('\n');
}

registerTool({
  name: 'web_search',
  description:
    '在互联网上搜索网页。用户问实时或外部信息时使用：天气、新闻、价格、最近发生的事、' +
    '某个具体事物的事实（人名/作品/地点/软件用法）。' +
    '只返回标题和摘要，**不会**打开网页读正文。' +
    '不要用它来查你自己就能答的常识，也不要搜用户刚刚告诉过你的事。',
  scope: 'safe',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '搜索关键词，像人在搜索框里那样写，例如「深圳 今天 天气」「DeepSeek 价格」。不要加引号'
      },
      count: {
        type: 'integer',
        description: '要几条结果，1-10，默认 5。只想知道个大概就填 3，别贪多'
      }
    },
    required: ['query']
  },
  // 配置里可以整体关掉搜索（search.enabled = false）
  enabled: (ctx) => {
    const cfg = (ctx && ctx.config && ctx.config.search) || {};
    return cfg.enabled !== false;
  },
  handler: async (args) => {
    const r = await search.webSearch(args.query, { count: args.count });
    if (!r.ok) throw new Error(r.error);
    return formatSearchForModel(r);
  }
});

/* ══════════════════════ 五、安全计算器 ══════════════════════
 * ★ 红线：绝不用 eval / new Function。
 *   模型给的参数是**不可信输入**，`eval("require('child_process').exec(...)")`
 *   能直接在这个进程里执行任意代码 —— 而这个进程能开程序、跑脚本。
 *   正确做法是手写递归下降解析器，只放行数字和运算符，其余字符一律拒绝。
 */

const MAX_EXPR_CHARS = 200;
const MAX_ABS_RESULT = 1e15;

function evaluate(expression) {
  const s = String(expression == null ? '' : expression).replace(/\s+/g, '');
  if (!s) throw new Error('表达式为空');
  if (s.length > MAX_EXPR_CHARS) throw new Error('表达式过长');
  if (!/^[0-9+\-*/%().]+$/.test(s)) {
    throw new Error('只支持数字、小数点与 + - * / % ( )，不支持变量名或函数调用');
  }

  let i = 0;
  const peek = () => s[i];

  // expr  := term (('+' | '-') term)*
  function expr() {
    let v = term();
    while (peek() === '+' || peek() === '-') {
      const op = s[i++];
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }

  // term  := unary (('*' | '/' | '%') unary)*
  // ★ 这里必须是 unary 而不是 power：写 power 的话 `2*-3` 会在 '*' 后
  //   直接找 primary，碰到负号就报"语法有误" —— 而这是很常见的输入。
  function term() {
    let v = unary();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = s[i++];
      const r = unary();
      if (op === '*') v = v * r;
      else if (op === '/') {
        if (r === 0) throw new Error('除数不能为 0');
        v = v / r;
      } else {
        if (r === 0) throw new Error('取模的除数不能为 0');
        v = v % r;
      }
    }
    return v;
  }

  // power := primary ('**' unary)?   右结合：2**3**2 = 2**(3**2) = 512
  function power() {
    const base = primary();
    if (s[i] === '*' && s[i + 1] === '*') {
      i += 2;
      const e = unary();
      if (Math.abs(e) > 100) throw new Error('指数过大');
      return Math.pow(base, e);
    }
    return base;
  }

  function unary() {
    if (peek() === '-') { i++; return -unary(); }
    if (peek() === '+') { i++; return unary(); }
    return power();
  }

  function primary() {
    if (peek() === '(') {
      i++;
      const v = expr();
      if (s[i] !== ')') throw new Error('括号不匹配');
      i++;
      return v;
    }
    const m = /^\d+(\.\d+)?/.exec(s.slice(i));
    if (!m) throw new Error(`表达式语法有误（位置 ${i + 1}）`);
    i += m[0].length;
    return parseFloat(m[0]);
  }

  const value = expr();
  if (i < s.length) throw new Error(`表达式语法有误（位置 ${i + 1} 有多余字符）`);
  if (!Number.isFinite(value)) throw new Error('结果不是有限数');
  if (Math.abs(value) > MAX_ABS_RESULT) throw new Error('结果过大');
  return Number.isInteger(value) ? value : Number(value.toPrecision(12));
}

module.exports = {
  registerTool,
  unregisterTool,
  listTools,
  schemas,
  dispatch,
  evaluate,
  MAX_RESULT_CHARS
};
