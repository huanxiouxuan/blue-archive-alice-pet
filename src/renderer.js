const img = document.getElementById('pet');
const bubble = document.getElementById('bubble');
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
  if (el.id === 'pet' || el.id === 'bubble' || el.id === 'panel') return true;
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
      `<span class="lp">Lv.${d.level}</span>（${d.levelInto}/${d.levelNeed}）` +
      '<span class="gap"></span>' +
      `<span class="af">好感 Lv.${d.affection}</span>（${d.affectionInto}/${d.affectionNeed}）`;
    pTime.textContent = `陪伴 ${d.years} 年 ${d.months} 月 ${d.dayOfSpan} 日`;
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

function say(text, duration) {
  if (!text) return;
  bubble.textContent = text;
  bubble.classList.remove('hidden');
  void bubble.offsetWidth;
  bubble.classList.add('show');
  fitBubble(); // 长台词缩字号，保证不压角色头顶
  hideBubbleAfter(duration || 2600);
}

function hideBubbleAfter(ms) {
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => {
    bubble.classList.remove('show');
    setTimeout(() => bubble.classList.add('hidden'), 200);
  }, ms);
}

// 音频比默认气泡时间长时，延长到音频放完，避免话还没说完就消失
function extendBubble(ms) {
  if (!bubble.classList.contains('show')) return;
  hideBubbleAfter(ms);
}

function bounce() {
  img.classList.remove('bounce');
  void img.offsetWidth;
  img.classList.add('bounce');
  setTimeout(() => img.classList.remove('bounce'), 460);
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

function react() {
  const now = Date.now();
  bounce();
  if (now - lastSayAt > 400) {
    lastSayAt = now;
    speak(pickLine());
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
    window.petAPI.resizeWindow(need);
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
    pending.textContent = r && r.text ? r.text : '（爱丽丝没有回话）';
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

/* ── 初始化 ───────────────────────────────────────────── */

async function init() {
  const { config, image, sound } = await window.petAPI.init();
  lines = Array.isArray(config.lines) ? config.lines : [];
  doneLines = Array.isArray(config.doneLines) ? config.doneLines : [];
  if (config && config.chat && config.chat.greeting) chatGreeting = String(config.chat.greeting);
  if (sound && sound.url) {
    defaultSound = sound;
    console.log('SOUND-SRC ' + sound.file);
  }
  if (typeof config.soundVolume === 'number') soundVolume = Math.max(0, Math.min(1, config.soundVolume));
  if (typeof config.panelHideMs === 'number') panelHideMs = config.panelHideMs;
  if (image && image.url) {
    img.src = image.url;
  }
  console.log('LINES ' + lines.length + '/' + doneLines.length);
  try {
    renderProgress(await window.petAPI.progress());
  } catch (e) {}
  setTimeout(reportHotRect, 60);
  setTimeout(() => speak(pickLine(), { duration: 4200 }), 1500);
}

window.petAPI.onNotify(({ text, tone, sound, volume, strict, thenLine }) =>
  announce(text, tone, sound, volume, strict, thenLine)
);

// 主进程每 30 秒推一次（跨天时等级/陪伴时间要跟着变）
window.petAPI.onProgress((d) => renderProgress(d));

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

window.petAPI.onReload(({ config, image, sound }) => {
  if (config && Array.isArray(config.lines)) lines = config.lines;
  if (config && Array.isArray(config.doneLines)) doneLines = config.doneLines;
  if (config && config.chat && config.chat.greeting) chatGreeting = String(config.chat.greeting);
  if (sound && sound.url) {
    defaultSound = sound;
    console.log('SOUND-SRC ' + sound.file);
  }
  if (config && typeof config.soundVolume === 'number') {
    soundVolume = Math.max(0, Math.min(1, config.soundVolume));
  }
  if (image && image.url) {
    img.src = image.url;
    say('素材已更新');
    setTimeout(reportHotRect, 60);
  }
});

/* ── 悬停热区上报（角色 + 把手 + 展开时的对话框/信息栏）─── */

function reportHotRect() {
  const r = img.getBoundingClientRect();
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
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) return;
  const availW = Math.max(80, dock.clientWidth * 0.96);
  let w = Math.min(natW, availW);
  let h = Math.round((w * natH) / natW);
  const maxH = 240;
  if (h > maxH) {
    h = maxH;
    w = Math.round((h * natW) / natH);
  }
  img.style.width = w + 'px';
  img.style.height = h + 'px';
}

img.addEventListener('load', () => {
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
  hoverState = true;
  window.petAPI.setHover(true);
  if (!pressOnPanel) img.classList.add('dragging');
  window.petAPI.dragBegin();
  e.preventDefault();
});

window.addEventListener('mouseup', () => {
  if (!dragging) return;
  dragging = false;
  img.classList.remove('dragging');
  window.petAPI.dragEnd();
  if (movedFar) return;

  if (pressOnPanel) {
    // 点信息栏本身：只收起，不再说话
    pressOnPanel = false;
    return;
  }
  // 左键点角色：记好感 + 说话（信息栏改为悬停显现，与对话框一致）
  tapPet();
  react();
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
    img.classList.remove('dragging');
    window.petAPI.dragEnd();
  }
});

init();
