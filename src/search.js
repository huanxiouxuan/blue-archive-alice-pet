/* 网页搜索 —— 陪伴模式里唯一被允许碰外部世界的入口
 *
 * ══ 为什么用 Bing 的 RSS 输出，而不是抓 HTML ══
 *   实测同一个 query：
 *     HTML  https://cn.bing.com/search?q=...          103 KB，10 条结果
 *     RSS   https://cn.bing.com/search?q=...&format=rss 6.7 KB，10 条结果
 *   体积差 15 倍，而且 HTML 里全是混淆过的 class 名和成千上万个 <link>，
 *   搜索引擎一改版解析就废；<item><title><link><description> 这个结构十几年没变。
 *   解析越简单，坏得越晚 —— 这是选 RSS 的唯一理由，不是因为它更"高级"。
 *
 * ══ 为什么不设第二个引擎兜底 ══
 *   实测过，都不行：
 *     搜狗   www.sogou.com/web?query=... → 返回 405 字节的验证码页
 *     百度   同类反爬
 *     DDG    duckduckgo.com → CONNECT tunnel failed 502（本机网络不可达）
 *   硬加兜底只会把"搜索失败"变成"搜索超时"，用户等 20 秒还是搜不到。
 *   所以宁可老实报错。
 *
 * ══ 边界 ══
 *   本文件只发 GET、只读、不落盘、不碰本地文件系统。
 *   它返回的是**搜索结果摘要**，不是网页正文 —— 模型拿不到也不该拿到整页。
 */

'use strict';

const DEFAULT_TIMEOUT_MS = 9000;
const DEFAULT_COUNT = 5;
const MAX_COUNT = 10;

// 用桌面浏览器的 UA：不带 UA 会被 Bing 送一个空 RSS（HTTP 200 但 0 条 item），
// 那种"成功但没结果"比直接报错更难查。
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ensp: ' ', emsp: ' ', thinsp: ' ',
  middot: '·', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', times: '×'
};

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const n = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      // 越界码点会让 fromCodePoint 抛异常，直接原样保留
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    const v = NAMED_ENTITIES[body.toLowerCase()];
    return v === undefined ? whole : v;
  });
}

/** 先剥标签再解实体：反过来会把 `&lt;b&gt;` 解成真标签然后被自己吃掉。 */
function textOf(block, tagName) {
  const re = new RegExp('<' + tagName + '>([\\s\\S]*?)</' + tagName + '>');
  const m = re.exec(block);
  if (!m) return '';
  return decodeEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 解析 RSS。只认 <item>，不引 XML 库（本项目零新增依赖）。 */
function parseRss(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(String(xml))) !== null) {
    const block = m[1];
    const title = textOf(block, 'title');
    const url = textOf(block, 'link');
    const snippet = textOf(block, 'description');
    if (!title && !url) continue;
    items.push({ title: title || '(无标题)', url, snippet });
  }
  return items;
}

function clampCount(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_COUNT;
  return Math.max(1, Math.min(MAX_COUNT, Math.round(n)));
}

/**
 * 搜一下。**不抛异常**，统一返回 {ok, ...} —— 调用方是工具层，
 * 它需要把失败原因原样转给模型，让模型自己改口，而不是让整轮对话 500。
 *
 * @param {string} query
 * @param {{count?:number, timeoutMs?:number, signal?:AbortSignal}} [opts]
 * @returns {Promise<{ok:boolean, engine?:string, query?:string, items?:Array<{title:string,url:string,snippet:string}>, error?:string}>}
 */
async function webSearch(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: '搜索词是空的' };
  if (q.length > 200) return { ok: false, error: '搜索词太长（超过 200 字），说短一点' };

  const count = clampCount(opts.count);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;

  // setmkt=zh-CN 让 Bing 出中文结果；不传的话国内站有时会给英文或港台站点
  const url =
    'https://cn.bing.com/search?q=' + encodeURIComponent(q) +
    '&format=rss&setmkt=zh-CN&setlang=zh-CN';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (opts.signal) {
    if (opts.signal.aborted) { clearTimeout(timer); return { ok: false, error: '搜索已取消' }; }
    opts.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  }

  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'application/rss+xml, application/xml, text/xml'
      },
      signal: ctrl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    const aborted = (e && e.name === 'AbortError') || /abort/i.test(String((e && e.message) || ''));
    return { ok: false, error: aborted ? `搜索超时（${Math.round(timeoutMs / 1000)} 秒没响应）` : '连不上搜索引擎，检查一下网络' };
  }
  clearTimeout(timer);

  if (!res.ok) {
    return { ok: false, error: `搜索引擎返回 HTTP ${res.status}` };
  }

  let xml = '';
  try {
    xml = await res.text();
  } catch (e) {
    return { ok: false, error: '读取搜索结果时断开了' };
  }

  const items = parseRss(xml);
  if (!items.length) {
    // 两种可能：真的没结果，或者被反爬拦了（返回了空壳 / 验证页）。
    // 两种情况对用户是同一句人话，也不该让模型以为"网上什么都没有"。
    return { ok: false, error: '没搜到结果（也可能被搜索引擎临时拦了），换个说法再试试' };
  }

  return {
    ok: true,
    engine: 'Bing',
    query: q,
    items: items.slice(0, count)
  };
}

module.exports = { webSearch, parseRss, decodeEntities, DEFAULT_COUNT, MAX_COUNT };
