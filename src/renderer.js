// 角色分两层：#pet 容器（翻转/浮动/拖拽都在它身上）+
//   #petParts 分层部件（头发/裙摆/手臂摆动 + 表情）和 #petImg 整图（序列帧/探头用）
const img = document.getElementById('petImg');
const pet = document.getElementById('pet');
const petParts = document.getElementById('petParts');
const bubble = document.getElementById('bubble');
const stage = document.getElementById('stage');
const panel = document.getElementById('panel');
const pMain = document.getElementById('p-main');
const pTime = document.getElementById('p-time');

// 聊天对话框
const dock = document.getElementById('dock');
const chatHandle = document.getElementById('chat-handle');
const chatEl = document.getElementById('chat');
const chatLog = document.getElementById('chat-log');
const chatInput = document.getElementById('chat-input');
const chatSendBtn = document.getElementById('chat-send');
const chatCloseBtn = document.getElementById('chat-close');

let lines = [];
let doneLines = [];
let lastDoneIndex = -1;
let soundVolume = 0.5;
let defaultSound = { url: '', file: '' };
let currentVoice = null;
let lastLineIndex = -1;
let dragging = false;
let movedFar = false;
let startScreenX = 0;
let startScreenY = 0;
let hoverState = null;
let bubbleTimer = null;
let lastSayAt = 0;
let pendingDelta = null;
let rafId = 0;
let panelHideMs = 8000;
let pressOnPanel = false;
let lastProgressJson = '';
let chatGreeting = '老师，随时可以找爱丽丝聊天哦～';

/* ── 悬停热区判定 ───────────────────────────────────────── */

function isHot(el) {
  if (!el) return false;
  if (el.id === 'bubble' || el.id === 'panel') return true;
  if (el.closest && el.closest('#pet')) return true; // 容器本体与所有部件层都可点
  if (el.id === 'chat-handle') return true;
  if (!el.closest) return false;
  return !!(el.closest('#panel') || el.closest('#chat') || el.closest('#chat-handle'));
}

/* ── 等级 / 好感 / 陪伴时间 面板 ────────────────────── */

function renderProgress(d) {
  if (!d) return;
  const json = JSON.stringify(d);
  if (json !== lastProgressJson) {
    lastProgressJson = json;
    pMain.innerHTML =
      `<span class="lp">Lv.${d.level}</span>(${d.levelInto}/${d.levelNeed})` +
      '<span class="gap"></span>' +
      `<span class="af">好感${d.affection}</span>(${d.affectionInto}/${d.affectionNeed})`;
    pTime.textContent = `陪伴 ${d.years}年${d.months}月${d.dayOfSpan}日`;
  }
}

// 显现逻辑与对话框一致：悬停停靠区时出现，离开后收起
function showPanel() {
  renderProgress(lastProgressJson ? JSON.parse(lastProgressJson) : null);
  panel.classList.add('show');
  reportHotRect();
}

function hidePanel() {
  panel.classList.remove('show');
  reportHotRect();
}

async function tapPet() {
  try {
    const d = await window.petAPI.tap();
    renderProgress(d);
    if (d && d.gained > 0) console.log('TAP-AFFECTION +' + d.gained);
  } catch (e) {}
}

/* ── 聊天气泡 ─────────────────────────────────────────── */

// 角色头顶为气泡预留的空间（stage 的 padding-top）；气泡绝不允许压到角色，
// 装不下就一级级缩小字号，直到放进去为止
const BUBBLE_TOP = 3;
const BUBBLE_SPACE = 64;
const BUBBLE_MAX_H = BUBBLE_SPACE - BUBBLE_TOP - 6; // 顶部 3px + 与角色间隔 6px
// 气泡实际占的高度上限：再长就截断，否则窗口会被一条长台词撑爆
const BUBBLE_PAD_MAX = 220;
const BUBBLE_TEXT_MAX = 220;
let bubblePad = BUBBLE_SPACE;

function fitBubble() {
  bubble.style.fontSize = '';
  bubble.style.lineHeight = '';
  let size = 12;
  let guard = 0;
  while (bubble.offsetHeight > BUBBLE_MAX_H && size > 9 && guard++ < 24) {
    size -= 0.5;
    bubble.style.fontSize = size + 'px';
    if (size < 11) bubble.style.lineHeight = '1.32';
  }
}

/**
 * 头顶给气泡留多高。
 *
 * 原来是写死的 64px（CSS 的 padding-top）。但长台词缩到 9px 字号仍然放不下，
 * 气泡是 absolute 定位、白底不透明，多出来的部分直接把角色的头和上半身盖住，
 * 看起来就是「上半身消失」。所以改成按气泡实际高度动态撑开，
 * 窗口跟着长高（主进程会同步上移 y，角色在屏幕上不动）。
 */
function applyBubblePad() {
  const shown = bubble.classList.contains('show') && !bubble.classList.contains('hidden');
  const need = shown
    ? Math.max(BUBBLE_SPACE, Math.ceil(bubble.offsetHeight) + BUBBLE_TOP + 6)
    : BUBBLE_SPACE;
  const pad = Math.min(BUBBLE_PAD_MAX, need);
  if (pad !== bubblePad) {
    bubblePad = pad;
    stage.style.paddingTop = pad + 'px';
  }
  return pad;
}

function say(text, duration) {
  if (!text) return;
  // 超长台词截断：完整内容在聊天框和手机上，气泡只做即时提示，
  // 不截的话一条长回复能把窗口撑到半屏高
  const raw = String(text);
  bubble.textContent = raw.length > BUBBLE_TEXT_MAX ? raw.slice(0, BUBBLE_TEXT_MAX) + '…' : raw;
  bubble.classList.remove('hidden');
  void bubble.offsetWidth;
  bubble.classList.add('show');
  fitBubble(); // 长台词缩字号，尽量放进 64px 里
  applyBubblePad(); // 还是放不下就让窗口长高，绝不许压到角色
  syncWindowHeight();
  hideBubbleAfter(duration || 2600);
  try {
  } catch (e) {}
}

function hideBubbleAfter(ms) {
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => {
    bubble.classList.remove('show');
    setExpr(FACE_DEFAULT); // 话（气泡）说完，表情恢复默认 bq01
    // 气泡收起后把头顶空间还回去，窗口跟着缩回原高度
    applyBubblePad();
    syncWindowHeight();
    setTimeout(() => bubble.classList.add('hidden'), 200);
  }, ms);
}

// 音频比默认气泡时间长时，延长到音频放完，避免话还没说完就消失
function extendBubble(ms) {
  if (!bubble.classList.contains('show')) return;
  hideBubbleAfter(ms);
}

// 跳一下：只播序列帧动作。形变引擎（motion.js）已移除，没有素材就什么都不做，
// 不再退回「窗口抛物线 + 挤压」那一套。
function bounce() {
  if (window.Frames && window.Frames.has('jump')) window.Frames.play('jump', { loop: false });
}

// 单声道播放：任何时刻只允许一个音频，新的一响，旧的立刻掐断
const voicePool = new Set();

function stopVoices() {
  if (!voicePool.size) return 0;
  let n = 0;
  for (const a of voicePool) {
    try {
      a.pause();
      a.currentTime = 0;
      a.removeAttribute('src');
      a.load(); // 释放解码器，确保不会残响
      n++;
    } catch (e) {}
  }
  voicePool.clear();
  currentVoice = null;
  console.log('VOICE-STOP ' + n);
  return n;
}

function playVoice(url, volume) {
  if (!url) return null;
  try {
    const killed = stopVoices();
    const a = new Audio(url);
    a.preload = 'auto';
    a.volume = typeof volume === 'number' ? Math.max(0, Math.min(1, volume)) : soundVolume;
    currentVoice = a;
    voicePool.add(a);
    const forget = () => {
      voicePool.delete(a);
      if (currentVoice === a) currentVoice = null;
    };
    a.addEventListener('ended', forget);
    a.addEventListener('error', () => {
      if (!a.getAttribute('src')) return; // 我们自己清空的，不算失败
      forget();
      console.log('VOICE-FAIL ' + url.split('/').pop().slice(0, 26));
    });
    a.addEventListener('loadedmetadata', () => {
      if (isFinite(a.duration) && a.duration > 0) extendBubble(a.duration * 1000 + 500);
    });
    const p = a.play();
    if (p && p.catch) p.catch((e) => console.log('VOICE-ERR ' + (e && e.name)));
    console.log('VOICE ' + a.volume.toFixed(2) + ' ' + url.split('/').pop().slice(0, 26) + (killed ? ' (cut ' + killed + ')' : ''));
    return a;
  } catch (e) {
    console.log('VOICE-EXC');
    return null;
  }
}

function hideBubble() {
  clearTimeout(bubbleTimer);
  bubble.classList.remove('show');
  bubble.classList.add('hidden');
}

// 一条台词 = { text, soundUrl, volume }
function speak(item, opts) {
  const it = typeof item === 'string' ? { text: item, soundUrl: '', volume: null } : item;
  if (!it) return '';
  const opts2 = opts || {};
  // 用户主动点角色时，放弃还没播完的播报队列（以当前互动为准）
  if (announceBusy || announceQueue.length) {
    announceQueue.length = 0;
    announceBusy = false;
  }
  const url = it.soundUrl || opts2.fallbackSound || '';
  if (it.text) say(it.text, opts2.duration || 2600);
  else if (url) hideBubble(); // 纯音频台词，不留上一条的文字在头上
  if (url) playVoice(url, it.volume != null ? it.volume : soundVolume);
  else stopVoices(); // 这条没声音，也要把上一条的残音掐掉，避免声音和文字对不上
  return it.text || '';
}

// 外部播报（任务完成 / 升级等）
// 多条同时到达时排队播放，前一条说完再接下一条，不会互相截断
const announceQueue = [];
let announceBusy = false;

function announce(text, tone, soundUrl, volume, strict, thenLine) {
  const job = { text, tone, soundUrl, volume, strict, thenLine };
  if (announceBusy) {
    announceQueue.push(job);
    console.log('ANNOUNCE-QUEUED ' + (text || ''));
    return;
  }
  runAnnounce(job);
}

function runAnnounce(job) {
  const { text, tone, soundUrl, volume, strict } = job;
  let msg = text || '';
  let url = soundUrl || '';
  let vol = typeof volume === 'number' ? volume : soundVolume;

  // strict：只播传进来的音频，没配就静音（升级台词用，避免串成完成音效）
  if (!msg && !url && !strict) {
    const it = pickDoneLine();
    if (it) {
      msg = it.text || '';
      url = it.soundUrl || defaultSound.url;
      if (it.volume != null) vol = it.volume;
    }
  }
  if (!url && !strict) url = defaultSound.url;
  if (!msg && !url) msg = '任务完成啦！';

  if (msg) {
    console.log('ANNOUNCE ' + msg);
    say(msg, 5200);
    bounce();
    setExpr(FACE_DONE); // 任务完成表情（bq03）。不固定时长——话（气泡）说完由 hideBubbleAfter 统一恢复默认
  }

  if (tone === 'silent' || !url) {
    // 没有音效可等：按气泡停留时间把 doneLine 接上
    if (job.thenLine) {
      setTimeout(() => {
        const it = pickDoneLine();
        if (it) announce(it.text || '', 'done', it.soundUrl || '', it.volume, true);
      }, 2800);
    }
    return;
  }

  const a = playVoice(url, vol);
  if (!a) return;

  announceBusy = true;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    announceBusy = false;
    // 完成音效播完 → 随机补一条 doneLine（带它自己的语音），排在其它播报前面
    if (job.thenLine) {
      const it = pickDoneLine();
      if (it) {
        announceQueue.unshift({
          text: it.text || '',
          tone: 'done',
          soundUrl: it.soundUrl || '',
          volume: it.volume,
          strict: true
        });
      }
    }
    const next = announceQueue.shift();
    if (next) setTimeout(() => runAnnounce(next), 260);
  };
  a.addEventListener('ended', finish);
  a.addEventListener('error', finish);
  // 兜底：万一 ended 没触发（音频异常），别把队列卡死
  setTimeout(finish, 15000);
}

function pickDoneLine() {
  if (!doneLines.length) return null;
  if (doneLines.length === 1) return doneLines[0];
  let i = Math.floor(Math.random() * doneLines.length);
  if (i === lastDoneIndex) i = (i + 1) % doneLines.length;
  lastDoneIndex = i;
  return doneLines[i];
}

function pickLine() {
  if (!lines.length) return null;
  if (lines.length === 1) return lines[0];
  let i = Math.floor(Math.random() * lines.length);
  if (i === lastLineIndex) i = (i + 1) % lines.length;
  lastLineIndex = i;
  return lines[i];
}

/* ── 连点彩蛋：20 秒内被点 20 下 → bq07 + 专属台词「老师，请不要这样」（老师 2026-12-07 指定）──
   语音文件老师自己生成，做好后放到 assets/爱丽丝（女仆）/sounds/dont_do_that_01.wav 即自动生效
   （角色专属语音都放角色素材目录，见 人设.md 的语音章节）；
   文件不存在时只显示气泡文字，不报错。这句话只在这一个场景出现，不进普通台词池 */
const TAP_WINDOW = 20000;
const TAP_LIMIT = 20;
const TAP_SOUND = new URL('../assets/爱丽丝（女仆）/sounds/dont_do_that_01.wav', location.href).href;
let tapTimes = [];

function countTap() {
  const now = Date.now();
  tapTimes = tapTimes.filter((t) => now - t < TAP_WINDOW);
  tapTimes.push(now);
  if (tapTimes.length < TAP_LIMIT) return false;
  tapTimes = []; // 触发后重新计数，凑满 20 下才会再来一次
  return true;
}

function tappedTooMuch() {
  speak({ text: '老师，请不要这样', soundUrl: TAP_SOUND });
  setExpr(FACE_HAPPY, 3200); // bq07 弯眼笑
}

function react() {
  const now = Date.now();
  if (countTap()) {
    tappedTooMuch(); // 彩蛋接管本次点击，不走普通反应（不随机溜达、不说普通台词）
    return;
  }
  setExpr(FACE_DEFAULT); // 点击只回默认表情（特殊表情留给摸头）
  playRandomAct();
  if (now - lastSayAt > 400) {
    lastSayAt = now;
    // 稍微让一下：气泡出现会改 dock 的 padding、进而让窗口长高，
    // 和动作启动挤在同一帧时看起来就是「先上下抖一下再开始播」。
    setTimeout(() => speak(pickLine()), 300);
  }
}

function flushDrag() {
  rafId = 0;
  if (pendingDelta && dragging) {
    window.petAPI.dragMove(pendingDelta.dx, pendingDelta.dy);
    pendingDelta = null;
  }
}

/* ── 聊天对话框 ───────────────────────────────────────── */

let chatOpen = false;
let dockHover = false;
let dockLeaveTimer = 0;

const MAX_CHAT_MSGS = 20; // 聊天框只保留最近 20 条，免得越聊越长把窗口撑爆

function scrollChatLog() {
  chatLog.scrollTop = chatLog.scrollHeight;
}

// 超出上限就从最早的一条开始删
function trimChatLog() {
  while (chatLog.childElementCount > MAX_CHAT_MSGS) {
    chatLog.removeChild(chatLog.firstElementChild);
  }
}

function addChatMsg(who, text) {
  const div = document.createElement('div');
  div.className = 'msg ' + who;
  div.textContent = text;
  chatLog.appendChild(div);
  trimChatLog();
  scrollChatLog();
  return div;
}

// 展开 / 收起时把窗口高度改成内容实际高度（顶部锚点不动，只向下长）
// 注意：渲染层的 CSS 像素就是窗口的 DIP，setBounds 用的也是 DIP，不要再乘 DPI
let syncRetryTimer = 0;
function syncWindowHeight() {
  const b = dock.getBoundingClientRect();
  const need = Math.ceil(b.bottom) + 3;
  if (need > 40 && Math.abs(need - window.innerHeight) > 3) {
    console.log('SYNC-H need=' + need + ' inner=' + window.innerHeight + ' dockBottom=' + Math.round(b.bottom));
    window.petAPI.resizeWindow(need, bubblePad);
    // 主进程有 300ms 防抖，可能把这次请求挡掉：稍后自己再核对一次
    clearTimeout(syncRetryTimer);
    syncRetryTimer = setTimeout(syncWindowHeight, 400);
  }
}

// 窗口高度被系统重算后兜底：内容放不下就再要一次
function fitWindowHeight() {
  const b = dock.getBoundingClientRect();
  if (b.bottom + 2 > window.innerHeight + 1) syncWindowHeight();
}

function openChat() {
  clearTimeout(dockLeaveTimer);
  if (chatOpen) return;
  chatOpen = true;
  chatEl.classList.remove('hidden');
  chatHandle.classList.add('active');
  showPanel();
  if (!chatLog.childElementCount) addChatMsg('pet', chatGreeting);
  requestAnimationFrame(() => {
    syncWindowHeight();
    reportHotRect();
    scrollChatLog();
  });
}

function closeChat() {
  clearTimeout(dockLeaveTimer);
  if (!chatOpen) return;
  chatOpen = false;
  chatEl.classList.add('hidden');
  chatHandle.classList.remove('active');
  hidePanel();
  if (document.activeElement === chatInput) chatInput.blur();
  requestAnimationFrame(() => {
    syncWindowHeight();
    reportHotRect();
  });
}

async function sendChat() {
  const text = chatInput.value.trim();
  if (!text) return;
  addChatMsg('me', text);
  chatInput.value = '';
  const pending = addChatMsg('pet', '…');
  try {
    const r = await window.petAPI.chatSend(text);
    const reply = r && r.text ? r.text : '（爱丽丝没有回话）';
    pending.textContent = reply;
    happyFace(2800); // 有人陪她说话，笑一下
    bounce();
  } catch (e) {
    pending.textContent = '爱丽丝这边出了点问题，稍后再试试吧。';
    console.log('CHAT-ERR ' + (e && e.message));
  }
  scrollChatLog();
}

// 悬停把手即展开；离开停靠区 600ms 后收起（正在输入时不收）
chatHandle.addEventListener('mouseenter', () => {
  dockHover = true;
  clearTimeout(dockLeaveTimer);
  openChat();
});
chatHandle.addEventListener('click', (e) => {
  e.stopPropagation();
  if (chatOpen) closeChat();
  else openChat();
});
dock.addEventListener('mouseenter', () => {
  dockHover = true;
  clearTimeout(dockLeaveTimer);
});
dock.addEventListener('mouseleave', () => {
  dockHover = false;
  if (document.activeElement === chatInput) return; // 正在打字，别收起来
  if (inlineHold()) return; // 刚被外部送字进来，留着给老师看
  clearTimeout(dockLeaveTimer);
  dockLeaveTimer = setTimeout(closeChat, 600);
});
chatInput.addEventListener('blur', () => {
  if (dockHover) return;
  if (inlineHold()) return; // 外部送字后窗口没激活，blur 是假的，别因此收起
  clearTimeout(dockLeaveTimer);
  dockLeaveTimer = setTimeout(closeChat, 400);
});
chatCloseBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  closeChat();
});
chatSendBtn.addEventListener('click', sendChat);
chatInput.addEventListener('keydown', (e) => {
  e.stopPropagation(); // 别让全局拖动/快捷键逻辑收到按键
  if (e.key === 'Enter') {
    e.preventDefault();
    sendChat();
  }
});

/* ── 自主活动：偶尔走两步、跳一下 ────────────────────────
 * 克制是关键。桌宠乱跑比不动更烦人，所以：
 *   - 每次走动不超过 2 秒，间隔 14~30 秒才考虑下一次
 *   - 有一定概率什么都不做，保持「有自己脾气」的感觉
 *   - 用户一交互（拖动 / 点击 / 聊天）就静默十几到二十几秒
 */
let actTimer = 0;
let actQuietUntil = 0;
// 自主活动总开关：默认关闭 —— 用户要求「空闲时不要自己播待机动作，只有点击才动」。
// 想恢复原来「每 5 分钟自己动一下」，在 pet.config.json 里加 "idleAutoAct": true 即可。
let idleAutoAct = false;

function actQuiet(ms) {
  actQuietUntil = Date.now() + (ms || 20000);
}

let walkStopTimer = 0;
let peekUrl = '';   // 贴边时显示的「探头」图
let idleUrl = '';   // 正常待机图
let snapped = false; // 当前是否吸附在屏幕边缘
let snapSideLocal = null;
let peekTimer = 0;

// 吸附到屏幕边缘：换成探头图；取消吸附：换回部件分层
window.petAPI.onSnap(({ side }) => {
  snapped = !!side;
  snapSideLocal = side || null;
  if (!snapped) {
    pet.style.alignSelf = 'center';
    pet.style.setProperty('--m-fx', '1');
    dock.style.alignItems = '';
    bubble.style.marginLeft = '';
    bubble.style.marginRight = '';
  } else {
    // 窗口现在只有聊天框那么宽，但气泡是随内容收缩的：
    // 吸附时让它跟着角色那一侧，别悬在半空
    dock.style.alignItems = side === 'left' ? 'flex-start' : 'flex-end';
    bubble.style.marginLeft = side === 'left' ? '3px' : 'auto';
    bubble.style.marginRight = side === 'left' ? 'auto' : '3px';
  }
  if (!window.Frames) return;
  if (snapped) {
    window.Frames.stop();
    if (peekUrl) window.Frames.setIdle(peekUrl);
    // 吸附右边缘：图靠右，让她的右侧（身体那侧）压到屏幕外，只露出朝左看的脸和上身；
    // 吸附左边缘：镜像 + 靠左，效果对称
    pet.style.alignSelf = side === 'right' ? 'flex-end' : 'flex-start';
    pet.style.setProperty('--m-fx', side === 'left' ? '-1' : '1');
  } else if (idleUrl) {
    window.Frames.setIdle(idleUrl);
  }
});

// 吸附状态下鼠标进出可见部分：探出 / 缩回。
// 缩回要延迟：窗口一移动，鼠标相对位置就变了，会立刻触发 mouseleave，
// 不延迟就会在「探出/缩回」之间来回抖。
if (dock) {
  dock.addEventListener('mouseenter', () => {
    if (!snapped) return;
    clearTimeout(peekTimer);
    window.petAPI.peek(true);
    // 探出时也保持贴边，不能改回居中 —— 居中会让角色离屏幕边缘空出十几像素
  });
  dock.addEventListener('mouseleave', () => {
    if (!snapped) return;
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => {
      if (!snapped) return;
      window.petAPI.peek(false);
      pet.style.alignSelf = snapSideLocal === 'right' ? 'flex-end' : 'flex-start';
    }, 700);
  });
}

function actWalk() {
  if (!window.Frames || !window.Frames.has('walk_right')) return;
  const dir = Math.random() < 0.5 ? -1 : 1;
  const ms = 1200 + Math.random() * 1800;
  const speed = 60 + Math.random() * 30;
  // 帧里已经自带迈步动作，窗口只负责平移，角色本身不做任何形变
  window.Frames.play('walk_right', { loop: true, flipX: dir < 0 });
  window.petAPI.walk({ dir, speed, ms });
  clearTimeout(walkStopTimer);
  walkStopTimer = setTimeout(() => {
    window.petAPI.walk({ stop: true });
    if (window.Frames) window.Frames.stop();
  }, ms);
}

// 待机飘浮：整段播一次就停回静态图（最后一帧就是静态图，接得上没有突变）
function actIdle() {
  if (!window.Frames || !window.Frames.has('idle_float')) return;
  window.Frames.play('idle_float', { loop: false });
}

function actTick() {
  actTimer = 0;
  if (!idleAutoAct) return; // 开关关掉后不再续期，彻底停掉自动动作
  scheduleAct();
  if (dragging || chatOpen) return;
  if (document.visibilityState !== 'visible') return; // 全屏应用时窗口被藏了，别在后台乱跑
  if (window.Frames && window.Frames.busy) return; // 正在播动作，别打断
  playRandomAct();
}

/* 三个动作统一入口：点击和定时都从这里进来，随机挑一个。
 * - 播放中（含加载中）直接忽略，保证「一个动作播完才能换下一个」。
 * - 走路要配合窗口平移，否则就是原地滑步。
 */
// 走路已移除（用户反馈素材里角色比例仍不对，2026-11-26）。
// 素材 assets/anim/walk_right 保留着，以后修好再把它加回这个数组即可。
// 2026-12-06：用户明确不要 idle_float 那套飘浮序列了（点击时会随机触发，看着像"旧视频"）。
// 只留 jump 当最小反馈；若要彻底静默，把数组清空即可（playRandomAct 会直接返回 false）。
const RANDOM_ACTS = ['jump'];
async function playRandomAct() {
  if (!window.Frames) return false;
  if (window.Frames.busy) return false;
  // 吸附在屏幕边缘时不要播动作：那时只有探头图贴着边，播全身动作会把布局撑坏
  if (snapped) return false;
  const pool = RANDOM_ACTS.filter((n) => window.Frames.has(n));
  // 没有可用素材就什么都不播：形变引擎已移除，不再用挤压/抛物线兜底
  if (!pool.length) return false;
  const name = pool[Math.floor(Math.random() * pool.length)];
  if (name === 'walk_right') {
    // 方向在渲染层定：这里能读到窗口位置，贴边就反着走，避免原地空走 + 朝向和移动方向打架
    const sw = (window.screen && window.screen.availWidth) || 1920;
    let dir = Math.random() < 0.5 ? -1 : 1;
    if (dir > 0 && window.screenX + window.innerWidth > sw - 24) dir = -1;
    if (dir < 0 && window.screenX < 24) dir = 1;
    const ms = 1000 + Math.random() * 900;  // 1.0~1.9 秒
    const speed = 45 + Math.random() * 20;  // 45~65 px/s，一次最多横移约 120px
    // 时长交给播放器自己管（maxMs）。之前用外部 setTimeout，一旦撞到屏幕边
    // 主进程提前把窗口停住、停止通知又没走到渲染层，帧就会一直循环下去。
    // 必须先等帧加载完再让窗口动：play() 第一次要解码 62 张图（约几百毫秒），
    // 而窗口平移是立即生效的，不等就会「先横向滑一段待机图，然后才开始播走路帧」。
    await window.Frames.play('walk_right', { loop: true, flipX: dir < 0, maxMs: ms });
    window.petAPI.walk({ dir, speed, ms });
    clearTimeout(walkStopTimer);
    walkStopTimer = setTimeout(() => {
      window.petAPI.walk({ stop: true });
    }, ms);
    return true;
  }
  window.Frames.play(name, { loop: false });
  return true;
}

function scheduleAct() {
  if (!idleAutoAct) return; // 未开启自主活动就永远不排期
  if (actTimer) clearTimeout(actTimer);
  // 五分钟一次（±30 秒浮动）。之前是 14~30 秒，太频繁，一直在动反而烦人。
  actTimer = setTimeout(actTick, 300000 + Math.random() * 60000 - 30000);
}

/* ── 初始化 ───────────────────────────────────────────── */

async function init() {
  const { config, image, sound, anims, peek } = await window.petAPI.init();
  lines = Array.isArray(config.lines) ? config.lines : [];
  doneLines = Array.isArray(config.doneLines) ? config.doneLines : [];
  if (config && config.chat && config.chat.greeting) chatGreeting = String(config.chat.greeting);
  if (sound && sound.url) {
    defaultSound = sound;
    console.log('SOUND-SRC ' + sound.file);
  }
  if (typeof config.soundVolume === 'number') soundVolume = Math.max(0, Math.min(1, config.soundVolume));
  if (typeof config.panelHideMs === 'number') panelHideMs = config.panelHideMs;
  idleAutoAct = !!(config && config.idleAutoAct === true);
  if (image && image.url) {
    img.src = image.url;
  }
  // 序列帧播放器初始化：记录待机图（动作播完要回到这张）
  if (window.Frames) window.Frames.init(image && image.url, anims);
  initParts(); // 分层部件 + 表情（素材缺失会自动回退整图模式）
  peekUrl = (peek && String(peek)) || '';
  idleUrl = (image && image.url) || '';
  console.log('LINES ' + lines.length + '/' + doneLines.length);
  try {
    renderProgress(await window.petAPI.progress());
  } catch (e) {}
  setTimeout(reportHotRect, 60);
  setTimeout(() => speak(pickLine(), { duration: 4200 }), 1500);
  scheduleAct(); // 自主活动调度（idleAutoAct 为 false 时内部直接返回，不会排期）
}

window.petAPI.onNotify(({ text, tone, sound, volume, strict, thenLine }) =>
  announce(text, tone, sound, volume, strict, thenLine)
);

// 主进程每 30 秒推一次（跨天时等级/陪伴时间要跟着变）
window.petAPI.onProgress((d) => renderProgress(d));

// 走到屏幕边被自动停住：把动画状态收回来，否则会原地一直颠簸 / 一直播走行帧
window.petAPI.onWalkEnd(() => {
  if (window.Frames && window.Frames.playing) window.Frames.stop();
  clearTimeout(walkStopTimer);
});

// 托盘菜单"打开聊天框"
window.petAPI.onChatOpen(() => openChat());

// 外部送字进来（HTTP /chat）：展开对话框 → 写入输入框 → 需要时直接发出去
// 只填不发送时，字留在输入框里等老师自己按回车
// 注意：外部送字时窗口往往不是前台，focus() 会立刻触发 blur → 自动收起，
// 所以这里挂一段"暂不收起的宽限时间"，并把焦点只在窗口已激活时才抢
let inlineHoldUntil = 0;
const INLINE_HOLD_MS = 20000;
function inlineHold() {
  return Date.now() < inlineHoldUntil;
}

window.petAPI.onChatInline(({ text, send }) => {
  openChat();
  inlineHoldUntil = Date.now() + INLINE_HOLD_MS;
  chatInput.value = String(text || '');
  if (document.hasFocus()) {
    try {
      chatInput.focus();
      chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
    } catch (e) {}
  }
  console.log('CHAT-INLINE ' + (send ? 'send' : 'fill') + ' ' + chatInput.value.slice(0, 30));
  if (send) sendChat();
});

// 窗口在鼠标进入前是点击穿透态，进/出停靠区都不产生鼠标事件，
// 由主进程轮询光标位置后通知（这是悬停显现能生效的关键）
window.petAPI.onHoverRegion((hot) => {
  if (hot) {
    dockHover = true;
    clearTimeout(dockLeaveTimer);
    openChat();
  } else {
    dockHover = false;
    if (document.activeElement === chatInput) return; // 正在打字，别收起来
    if (inlineHold()) return; // 外部送字刚进来，先不收
    clearTimeout(dockLeaveTimer);
    dockLeaveTimer = setTimeout(closeChat, 600);
  }
});

window.petAPI.onReload(({ config, image, sound, anims }) => {
  if (config && Array.isArray(config.lines)) lines = config.lines;
  if (config && Array.isArray(config.doneLines)) doneLines = config.doneLines;
  if (config && config.chat && config.chat.greeting) chatGreeting = String(config.chat.greeting);
  if (window.Frames && anims) window.Frames.setAnims(anims);
  if (sound && sound.url) {
    defaultSound = sound;
    console.log('SOUND-SRC ' + sound.file);
  }
  if (config && typeof config.soundVolume === 'number') {
    soundVolume = Math.max(0, Math.min(1, config.soundVolume));
  }
  if (config) {
    idleAutoAct = config.idleAutoAct === true;
    if (!idleAutoAct && actTimer) {
      clearTimeout(actTimer);
      actTimer = 0;
    }
  }
  if (image && image.url) {
    img.src = image.url;
    say('素材已更新');
    setTimeout(reportHotRect, 60);
  }
});

/* ── 分层部件 + 表情 ─────────────────────────────────────
 * 素材在 assets/parts/（AI 生成分件，老师用拼装编辑器手动拼装，2026-12-06 定稿）。
 * 布局 = 老师导出的 JSON；部件画布 330x640，整体 scale 到容器大小。
 * 任一素材加载失败 → partsMode=false 回退整图模式（body.png），绝不裸奔。
 * 日常待机：马尾 ±1.6°（7s+2.8s 双频）、裙摆 ±1.5°、双臂 ±3° 反相、整体浮动；
 * 表情：默认 bq01 睁眼，随机眨眼，点击/聊天回话/任务完成切换 bq07 弯眼笑。
 */
// 2026-12-06 深夜：老师用编辑器（editor.html v5）重拼的布局 JSON，全量同步。
// 摆动件轴心（ox/oy）不在导出 JSON 里，由渲染端保留：hair/skirt 尺寸变化时按比例换算
const PARTS = [
  { id: 'hair',     x: -4.64,  y: 50,     w: 256, h: 483.8, z: 1, ox: 173.97, oy: 56 },   // 轴心=发包中心（尺寸未变，轴心沿用）
  { id: 'legL',     x: 97.03,  y: 423,    w: 36,  h: 170,   z: 2 },
  { id: 'legR',     x: 144.03, y: 427.7,  w: 34,  h: 170,   z: 2 },
  { id: 'skirt',    x: 28.33,  y: 269.04, w: 209, h: 165,   z: 3, ox: 105.4,  oy: 16 },   // 轴心=腰部（230×182→209×165 等比换算）
  { id: 'armL',     x: 37.33,  y: 224.67, w: 68,  h: 148,   z: 3, ox: 34,     oy: 11 },   // 轴心=肩
  { id: 'armR',     x: 171,    y: 235.33, w: 66,  h: 148,   z: 3, ox: 33,     oy: 10 },
  { id: 'torso',    x: 69.03,  y: 149.37, w: 136, h: 248,   z: 4 },
  { id: 'headbare', x: 105.9,  y: 66.8,   w: 59.1, h: 82.2, z: 8 },
  { id: 'face',     x: 102.1,  y: 70.8,   w: 72,  h: 92.7,  z: 9, dir: 'expr' },             // 表情叠加层（放大版，眼下移6px 右移3px）
  { id: 'hairtop',  x: 75.7,   y: 31.7,   w: 127, h: 190,   z: 10 },
  // 光环：老师指定直接用 lab/spine-out/images/halo.png 原图（97×87 透明背景，勿抠图）。
  // 位置 = 编辑器重拼结果：整体左移到 (52, 4)
  { id: 'halo',     x: 52,     y: 4,      w: 97,  h: 87,    z: 11 },
];
const FACE_DEFAULT = 'bq01';
const FACE_HAPPY = 'bq07';
const FACE_DONE = 'bq03';  // 点击反应 / 任务完成专用（老师指定）
const FACE_PAT = 'bq03';   // 摸头专用开心表情，与任务完成共用 bq03（老师 2026-12-07 指定）
const PARTS_DIR = '爱丽丝（女仆）'; // assets/ 下的角色素材目录（见该目录的 人设.md）
let partsMode = false;
const ptEls = {};

function partUrl(name, dir) {
  return new URL('../assets/' + PARTS_DIR + '/' + (dir || 'parts') + '/' + name + '.png', location.href).href;
}

function applyPartsLayout() {
  // 摆动动画的部件每帧重写 transform，基础旋转/翻转不生效（编辑器里已提示保持 0）
  const SWING = { hair: 1, skirt: 1, armL: 1, armR: 1 };
  for (const p of PARTS) {
    const el = ptEls[p.id];
    if (!el) return false;
    el.style.left = p.x + 'px';
    el.style.top = p.y + 'px';
    el.style.width = p.w + 'px';
    el.style.height = p.h + 'px';
    el.style.zIndex = p.z;
    if (p.ox != null) el.style.transformOrigin = p.ox + 'px ' + p.oy + 'px';
    // 编辑器导出的 r（旋转°）/ f（水平翻转）：静态部件直接落在 transform 上
    p._base = ((p.f ? 'scaleX(-1) ' : '') + (p.r ? 'rotate(' + p.r + 'deg)' : '')).trim();
    if (p._base && !SWING[p.id]) el.style.transform = p._base;
    el._base = p._base || '';
  }
  return true;
}

function initParts() {
  Promise.all(
    PARTS.map(
      (p) =>
        new Promise((res) => {
          const el = document.getElementById('pt-' + p.id);
          ptEls[p.id] = el;
          if (!el) return res(false);
          el.onload = () => res(true);
          el.onerror = () => res(false);
          // face 部件在 expr/ 子目录，默认文件是睁眼 bq01
          el.src = partUrl(p.id === 'face' ? FACE_DEFAULT : p.id, p.dir);
        })
    )
  ).then((oks) => {
    if (oks.every(Boolean)) {
      partsMode = true;
      fixPetSize();
      applyPartsLayout();
      // face 的 src 已在上方 Promise.all 里按 expr/ 目录赋过值（bq01），
      // 这里绝不能再重设一次：少传 dir 会指向不存在的 parts/bq01.png，
      // 表情层立刻变空白，直到几秒后第一次眨眼才被写回（= 启动后脸部就位慢的根因）
      scheduleBlink();
      console.log('PARTS-ON ' + PARTS.length + ' layers');
    } else {
      partsMode = false;
      console.log('PARTS-OFF missing assets, fallback to single image');
    }
    reportHotRect();
  });
}

/* ── 表情与眨眼 ── */
let exprTimer = 0;
let blinkTimer = 0;
let exprName = FACE_DEFAULT;

function setExpr(name, ms) {
  if (!partsMode) return;
  exprName = name;
  ptEls.face.src = partUrl(name, 'expr');
  clearTimeout(exprTimer);
  if (ms) exprTimer = setTimeout(() => setExpr(FACE_DEFAULT), ms);
}

// 随机眨眼：半闭 → 全闭 → 半闭 → 回当前表情。开心（弯眼笑）时不眨
function scheduleBlink() {
  clearTimeout(blinkTimer);
  blinkTimer = setTimeout(() => {
    if (!partsMode) return;
    if (exprName !== FACE_DEFAULT) return scheduleBlink();
    const seq = ['blink_half', 'blink_closed', 'blink_half'];
    let i = 0;
    const step = () => {
      if (i < seq.length) {
        ptEls.face.src = partUrl(seq[i], 'expr');
        i++;
        setTimeout(step, i === 2 ? 60 : 110);
      } else {
        ptEls.face.src = partUrl(exprName, 'expr');
        scheduleBlink();
      }
    };
    step();
  }, 2600 + Math.random() * 3400);
}

// 开心表情入口：点击、聊天回话、任务完成时叫一声
function happyFace(ms) {
  setExpr(FACE_HAPPY, ms || 2400);
}

/* ── 摸头交互（2026-12-07）：鼠标在头部区域来回蹭 → bq03 开心 3s + 头顶冒爱心 ── */
let patAccum = 0;      // 蹭动距离累计（屏幕 px）
let patAccumAt = 0;    // 累计窗口起点
let lastPatX = -1, lastPatY = -1;
let lastPatAt = 0;     // 上次触发时间（冷却用）

// 头部判定区（部件画布 330×640 坐标）：盖住 hairtop 上半 + headbare + 光环下部，
// y 上限 150 是为了避开垂到胸前的鬓发——摸那里不算摸头
const PAT_ZONE = { x0: 78, y0: 25, x1: 205, y1: 150 };

// 屏幕坐标 → 部件画布坐标（petParts 被 scale，直接用 rect 宽反推比例）
function canvasPoint(e) {
  const r = petParts.getBoundingClientRect();
  if (!r.width) return null;
  const s = r.width / 330;
  return { x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s, s };
}

function checkPat(e) {
  if (Date.now() - lastPatAt < 3000) return; // 冷却 3s，与表情持续时间一致
  const p = canvasPoint(e);
  if (!p) return;
  const inZone = p.x >= PAT_ZONE.x0 && p.x <= PAT_ZONE.x1 &&
    p.y >= PAT_ZONE.y0 && p.y <= PAT_ZONE.y1;
  if (!inZone) { patAccum = 0; lastPatX = -1; return; }
  if (lastPatX >= 0) {
    if (Date.now() - patAccumAt > 800) patAccum = 0; // 停顿超 0.8s 重新累计
    else patAccum += Math.hypot(e.clientX - lastPatX, e.clientY - lastPatY);
    if (patAccum >= 36) doPat();
  }
  patAccumAt = Date.now();
  lastPatX = e.clientX;
  lastPatY = e.clientY;
}

function doPat() {
  lastPatAt = Date.now();
  patAccum = 0;
  lastPatX = -1;
  setExpr(FACE_PAT, 3000); // 3 秒后自动回待机表情（setExpr 自带恢复）
  spawnHearts();
}

// 头顶冒爱心：5 颗错峰上浮，位置/大小/漂移/时长都带随机
function spawnHearts() {
  const r = petParts.getBoundingClientRect();
  if (!r.width) return;
  const s = r.width / 330;
  const HEAD_CX = 140;  // 头顶中心（画布坐标）
  const HEAD_TOP = 30;
  for (let i = 0; i < 5; i++) {
    setTimeout(() => {
      const h = document.createElement('div');
      h.className = 'heart';
      h.textContent = '♥';
      h.style.fontSize = (12 + Math.random() * 9) + 'px';
      h.style.left = ((HEAD_CX - 34 + Math.random() * 68) * s) + 'px';
      h.style.top = ((HEAD_TOP - Math.random() * 18) * s) + 'px';
      h.style.setProperty('--dx', (Math.random() * 24 - 12).toFixed(1) + 'px');
      h.style.animationDuration = (1.2 + Math.random() * 0.6).toFixed(2) + 's';
      h.addEventListener('animationend', () => h.remove());
      pet.appendChild(h);
    }, i * 140);
  }
}

/* ── 悬停热区上报（角色 + 把手 + 展开时的对话框/信息栏）─── */

function reportHotRect() {
  const r = pet.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return;
  let left = r.left;
  let top = r.top;
  let right = r.right;
  let bottom = r.bottom;
  const grow = (el, visible) => {
    if (!visible) return;
    const b = el.getBoundingClientRect();
    if (b.width < 1 || b.height < 1) return;
    left = Math.min(left, b.left);
    top = Math.min(top, b.top);
    right = Math.max(right, b.right);
    bottom = Math.max(bottom, b.bottom);
  };
  grow(chatHandle, true); // 把手常驻可悬停
  grow(chatEl, chatOpen);
  grow(panel, panel.classList.contains('show'));
  window.petAPI.setHotRect({
    left: Math.round(left),
    top: Math.round(top),
    right: Math.round(right),
    bottom: Math.round(bottom),
    // 停靠区（把手 / 对话框 / 信息栏）的上边：主进程据此判断光标是否悬停在下方这一块
    dockTop: Math.round(dock.getBoundingClientRect().top),
    cssW: window.innerWidth,
    cssH: window.innerHeight
  });
}

// 角色尺寸固定成像素值：窗口高度随后会随对话框变化，
// 用百分比限高会让角色跟着一起变大
function fixPetSize() {
  // 必须和 frames.js 的 applySize 一致，否则切动作时会突然大一圈
  const availW = Math.max(80, dock.clientWidth * 0.96);
  const maxH = 240;
  let natW, natH;
  if (partsMode) {
    natW = 330;
    natH = 640; // 部件画布固定比例
  } else {
    natW = img.naturalWidth;
    natH = img.naturalHeight;
  }
  if (!natW || !natH) return;
  // 以身高为准，超宽才按宽度缩
  let h = maxH;
  let w = Math.round((h * natW) / natH);
  if (w > availW) {
    w = Math.round(availW);
    h = Math.round((w * natH) / natW);
  }
  pet.style.width = w + 'px';
  pet.style.height = h + 'px';
  if (partsMode) petParts.style.transform = 'scale(' + h / 640 + ')';
}

img.addEventListener('load', () => {
  // 播放序列帧时每换一帧都会触发 load，尺寸和热区由 frames.js 统一管，
  // 这里再算一遍会每帧上报热区、白烧 CPU
  if (window.Frames && window.Frames.busy) return; // 加载中/播放中都不做布局计算，否则窗口会跟着 resize 一下（看起来就是上下抖）
  console.log('IMG-LOADED ' + img.naturalWidth + 'x' + img.naturalHeight + ' src=' + img.src.slice(-30));
  fixPetSize();
  reportHotRect();
  syncWindowHeight();
});

window.addEventListener('resize', () => {
  reportHotRect();
  fitWindowHeight();
});

img.addEventListener('error', () => {
  say('图片加载失败，请检查 assets 文件夹');
  console.log('IMG-ERROR');
});

window.addEventListener('mousemove', (e) => {
  // 拖动期间不切换穿透状态，否则鼠标事件会中断导致拖动卡死
  if (dragging) {
    const dx = e.screenX - startScreenX;
    const dy = e.screenY - startScreenY;
    if (!movedFar && Math.abs(dx) + Math.abs(dy) > 4) movedFar = true;
    if (movedFar) {
      pendingDelta = { dx, dy };
      if (!rafId) rafId = requestAnimationFrame(flushDrag);
    }
    return;
  }

  const hot = isHot(document.elementFromPoint(e.clientX, e.clientY));
  if (hot !== hoverState) {
    hoverState = hot;
    window.petAPI.setHover(hot);
  }
  checkPat(e); // 摸头检测：头部区域内蹭动累计距离
});

window.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  // 对话框和把手不参与拖动（否则没法输入文字）
  if (e.target.closest && (e.target.closest('#chat') || e.target.closest('#chat-handle'))) return;
  if (!isHot(e.target)) return;
  pressOnPanel = !!(e.target.closest && e.target.closest('#panel'));
  dragging = true;
  movedFar = false;
  startScreenX = e.screenX;
  startScreenY = e.screenY;
  // 用户上手了，正在播的动作立刻让位（否则会一边播走路一边被拖）
  if (window.Frames && window.Frames.playing) window.Frames.stop();
  hoverState = true;
  window.petAPI.setHover(true);
  if (!pressOnPanel) pet.classList.add('dragging');
  window.petAPI.dragBegin();
  e.preventDefault();
});

window.addEventListener('mouseup', (e) => {
  if (!dragging) return;
  dragging = false;
  pet.classList.remove('dragging');
  window.petAPI.dragEnd(movedFar);
  // 松手就是站定：形变引擎已移除，不再补落地回弹，也不会上下弹
  actQuiet(25000); // 刚被摆弄过，别马上又自己溜达
  if (movedFar) return;

  if (pressOnPanel) {
    // 点信息栏本身：只收起，不再说话
    pressOnPanel = false;
    return;
  }
  // 左键点角色：记好感 + 说话（信息栏改为悬停显现，与对话框一致）
  tapPet();
  react();
  actQuiet(15000);
});

window.addEventListener('contextmenu', (e) => {
  // 对话框内保留系统右键菜单（复制/粘贴）
  if (e.target.closest && e.target.closest('#chat')) return;
  e.preventDefault();
  window.petAPI.contextMenu();
});

window.addEventListener('blur', () => {
  if (dragging) {
    dragging = false;
    pet.classList.remove('dragging');
    window.petAPI.dragEnd();
  }
});

// —— 待机微动画：整体浮动 + 分层部件摆动 ——
// 整体（浮动/呼吸/翻转）写 #pet 容器；马尾/裙摆/手臂旋转写在各自部件 img 上。
// 参数与检验页 swing-anim.html 一致（2026-12-06 老师逐项确认：马尾 ±1.6°、
// 裙摆 ±1.5°、手臂 ±3° 反相、整体浮动 ±4px/12s）。
// 这里用 JS 每帧写 inline transform，而不是 CSS animation——#pet 上的 transform
// 还要管翻转（--m-fx），挂 animation 会和它打架（见 style.css 里的警告）。
(function idleMotion() {
  const FLOAT_PERIOD = 12;     // 整体上下浮动
  const FLOAT_AMP = 4;
  const BREATH_PERIOD = 5.6;   // 纵向呼吸
  const BREATH_AMP = 0.012;
  const HAIR_MAIN = 7;         // 马尾主频
  const HAIR_MAIN_AMP = 1.2;
  const HAIR_SUB = 2.8;        // 马尾副频（叠加出甩动的层次感）
  const HAIR_SUB_AMP = 0.4;
  const SKIRT_AMP = 1.5;
  const ARM_PERIOD = 5.2;      // 双臂反相摆
  const ARM_AMP = 5;           // 2026-12-06 老师要求加大（原 3）
  const D2R = Math.PI * 2;
  const t0 = performance.now();

  pet.style.transformOrigin = '50% 100%';   // 以脚底为轴

  function tick(now) {
    const t = (now - t0) / 1000;
    const lift = Math.sin((t / FLOAT_PERIOD) * D2R) * FLOAT_AMP;
    const breath = 1 + Math.sin((t / BREATH_PERIOD) * D2R) * BREATH_AMP;
    const mfx = parseFloat(pet.style.getPropertyValue('--m-fx')) || 1;
    // 顺序：先旋转再平移——translateY 是屏幕像素，不受缩放影响
    pet.style.transform = `translateY(${-lift}px) scale(${mfx}, ${breath})`;

    const showParts = partsMode && !snapped && !(window.Frames && window.Frames.playing);
    petParts.style.display = showParts ? '' : 'none';
    img.style.display = showParts ? 'none' : '';

    if (showParts) {
      const hair = HAIR_MAIN_AMP * Math.sin((t / HAIR_MAIN) * D2R) +
        HAIR_SUB_AMP * Math.sin((t / HAIR_SUB) * D2R + 1.3);
      ptEls.hair.style.transform = 'rotate(' + hair.toFixed(3) + 'deg)';
      ptEls.skirt.style.transform =
        'rotate(' + (SKIRT_AMP * Math.sin((t / HAIR_MAIN) * D2R + 0.6)).toFixed(3) + 'deg)';
      const arm = ARM_AMP * Math.sin((t / ARM_PERIOD) * D2R);
      ptEls.armL.style.transform = 'rotate(' + arm.toFixed(3) + 'deg)';
      ptEls.armR.style.transform = 'rotate(' + (-arm).toFixed(3) + 'deg)';
      // 光环悬浮微动：只有 ±1.5px 的慢速升降，不转不晃（老师要求动作克制）
      // 前面拼上编辑器导出的基础旋转/翻转（el._base）
      if (ptEls.halo) {
        const b = ptEls.halo._base ? ptEls.halo._base + ' ' : '';
        ptEls.halo.style.transform =
          b + 'translateY(' + (1.5 * Math.sin((t / 7) * D2R)).toFixed(3) + 'px)';
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();

init();
