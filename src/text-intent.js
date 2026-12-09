/* 一句话的「方向」：让某个东西开始，还是让它停下。
 *
 * 为什么单独一个模块：脚本触发（scripts.js）、预设对话（agent.js 的 matchPreset）、
 * 本地指令解析（agent.js 的 parseIntent）三处都要用同一条判断。
 * 三处各写一份必然走偏 —— 事实上就是这么出的 bug：
 *   chat:send 先查 registry 里的触发词，"关闭边狱巴士" 里含子串 "边狱巴士"，
 *   于是被当成 "打开边狱巴士" 老老实实启动了。
 *
 * 判定规则（只看"第一个出现的动作动词"）：
 *   关闭词 / 否定+启动词 出现在启动词之前（或句中没有启动词） → 'stop'
 *   启动词在前                                             → 'start'
 *   先有关闭、后面又跟着启动（"关掉再打开"）                  → 'mixed'
 *
 *   为什么要 'mixed' 这一档：这种句子真正的意思是"重启"，只关不开会让人莫名其妙。
 *   本地没法安全地做两步（关了之后起不起得来、起哪一个都不确定），所以 mixed
 *   一律不本地执行，交给模型分两步做。
 *
 * ★ 别把裸「关」「开」放进正则：网关、关于、相关 / 开心、开始、开会 都会中招。
 *   这里只认两字以上的动词。
 */

'use strict';

// 关闭类动词
const CLOSE_RE = /(关闭|关掉|关了|关上|关一下|退出|结束掉|结束|停止|停掉|停下|杀掉|杀死|终止|卸载|下线)/;

// 启动类动词
const START_RE = /(打开|开启|启动|运行|跑一下|跑起来|来个|来一把|开一下|登录|重连|连上|上线|召唤)/;

// 否定 + 启动动词：「别打开」「不要启动」「不用跑了」
const NEG_START_RE = /(别|不要|不用|甭|不必|没必要|先别|暂时别)\s*(打开|开启|开一下|启动|运行|执行|跑)/;

/**
 * @param {string} text 用户原话
 * @returns {'start'|'stop'|'mixed'|'none'}
 */
function intentDirection(text) {
  const t = String(text || '');
  if (!t) return 'none';
  const closeAt = t.search(CLOSE_RE);
  const negAt = t.search(NEG_START_RE);
  const startAt = t.search(START_RE);

  // 「别打开 X」里的"打开"是被否定的，不能算作"要启动"——
  // 先把它摘出去，否则会被误判成 mixed（先关后开）
  if (negAt >= 0) return 'stop';

  const stopAt = closeAt < 0 ? Infinity : closeAt;
  if (stopAt === Infinity) return startAt >= 0 ? 'start' : 'none';
  if (startAt < 0) return 'stop';        // 只有关闭，没有启动
  if (startAt < stopAt) return 'start';  // 先开（后面那个"关掉"是附带要求）
  return 'mixed'; // 先关后开 → 重启
}

/* ── 对话式确认：上一句问「要关掉这些吗」，这一句是同意还是算了 ──
 *
 * 为什么规则要这么窄：确认关程序是**破坏性**操作，
 *   「好的，顺便帮我打开记事本」这种句子如果被当成"同意关掉"，代价太大。
 * 所以：整句去掉标点后必须是一句单纯的回应（且不长），否则一律当「没回答」——
 * 上层会把它当取消处理（宁可不关），然后照常走正常对话。
 * 出现任何否定词直接判 no，哪怕后半句说了别的。
 */
const NO_RE = /(不|别|取消|算了|等等|先不|不要|免了|甭|停一下|等一下|回头)/;
// ★ 「运行 / 跑 / 开始」是给"要不要跑这个脚本"那句询问用的（capabilities 的脚本确认闸）；
//   加到同一个表里是因为确认渠道只有一个：老师回一句短话，我们只判断"是/不是"。
const YES_RE = /^(好|好嘞|嗯+|可以|行|对|是|是的|确认|确定|同意|没问题|ok|okay|yes|y|关闭|关掉|关|干掉|杀掉|杀|动手|执行|确认关闭|就这么办|来|运行|跑|开始|试试)$/i;

/**
 * @param {string} text 用户这一句原话
 * @returns {'yes'|'no'|null} null = 不是在回答，交给正常流程
 */
function answerOf(text) {
  const t = String(text == null ? '' : text).replace(/[\s。！!，,、~～…\.?？:：]+/g, '');
  if (!t || t.length > 12) return null;
  if (NO_RE.test(t)) return 'no';
  // 「好的 / 关了吧 / 可以呀」这类语气尾巴要先摘掉，否则核心词匹配不上
  const core = t.replace(/(吧|了|啊|呀|哦|哈|嘛|呢|的)+$/g, '');
  return YES_RE.test(core) ? 'yes' : null;
}

module.exports = { intentDirection, answerOf, CLOSE_RE, START_RE, NEG_START_RE };
