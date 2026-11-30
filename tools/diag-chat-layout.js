'use strict';
/**
 * 复现「聊天框变长后角色上半身消失」。
 *
 * 做法：用真实的 src/index.html + style.css + renderer.js，窗口尺寸取 .pet-state.json 的
 * 真实值，把 resizeWindow 接到本进程并按 main.js 的同一套逻辑改窗口尺寸，
 * 然后在「聊天框关闭 / 打开 / 灌满消息」三种状态下量布局并截图。
 *
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS electron tools/diag-chat-layout.js
 */
const { app, BrowserWindow, screen } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '.shots');

function readState() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, '.pet-state.json'), 'utf8'));
  } catch (e) {
    return {};
  }
}

let win = null;
let frame = null;
let chatShift = 0;
let lastBubblePad = 64;

// 完全照抄 main.js 的 pet:resize-window（含气泡空间补偿）
function applyResize(h, pad) {
  if (!win || win.isDestroyed()) return;
  const next = Math.max(80, Math.min(1200, Math.round(Number(h) || 0)));
  if (!next) return;
  const b = win.getBounds();
  if (Math.abs(b.height - next) <= 2) return;

  const nextPad = Number(pad) > 0 ? Math.min(260, Math.round(Number(pad))) : lastBubblePad;
  const deltaPad = nextPad - lastBubblePad;
  lastBubblePad = nextPad;

  const area = screen.getDisplayNearestPoint({ x: b.x, y: b.y }).workArea;
  const maxY = area.y + area.height - next;
  let y = b.y - deltaPad;
  const natural = y;

  if (y > maxY) {
    y = Math.max(area.y, maxY);
    chatShift = natural - y;
  } else if (chatShift > 0) {
    y = Math.min(natural + chatShift, maxY);
    chatShift = 0;
  }
  if (y < area.y) y = area.y;

  win.setBounds({ x: b.x, y, width: b.width, height: next });
  console.log(
    `RESIZE ${b.height} -> ${next}` +
      (deltaPad ? `  pad ${nextPad - deltaPad} -> ${nextPad}` : '') +
      (y !== b.y ? `  y ${b.y} -> ${y}` : '') +
      `  workArea=${area.y}..${area.y + area.height}`
  );
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

  const st = readState();
  const bounds = st.bounds || { x: 1289, y: 270, width: 177, height: 330 };
  // 可通过命令行覆盖 y，用来复现「宠物贴在屏幕底边时打开聊天框」
  const yOverride = Number(process.argv[2]);
  if (yOverride) bounds.y = yOverride;
  console.log('真实窗口位置:', JSON.stringify(bounds));
  const disp = screen.getPrimaryDisplay();
  console.log('屏幕:', disp.size.width + 'x' + disp.size.height, '工作区:', JSON.stringify(disp.workArea));

  win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'diag-chat-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // 桩里要读 assets/pet.png 转 data URL，沙箱下 require('fs') 不可用
      offscreen: true
    }
  });
  win.webContents.setFrameRate(20);
  win.webContents.on('console-message', (e, level, message) => {
    console.log('[page]', message);
  });
  win.webContents.on('paint', (e, d, image) => {
    if (image && !image.isEmpty()) frame = image;
  });
  // 渲染层会把 resizeWindow 发过来
  require('electron').ipcMain.on('diag:resize', (e, h, pad) => applyResize(h, pad));

  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await new Promise((r) => setTimeout(r, 2200));

  async function metrics(tag) {
    const m = await win.webContents.executeJavaScript(`(() => {
      const g = (s) => {
        const el = document.querySelector(s);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height), w: Math.round(r.width) };
      };
      const st = document.querySelector('#stage');
      const im = document.querySelector('#pet');
      return JSON.stringify({
        innerH: window.innerHeight,
        innerW: window.innerWidth,
        stageScrollH: st ? st.scrollHeight : null,
        stageClientH: st ? st.clientHeight : null,
        bubble: g('#bubble'),
        pet: g('#pet'),
        dock: g('#dock'),
        chat: g('#chat'),
        chatLog: g('#chat-log'),
        petCssH: getComputedStyle(document.querySelector('#pet')).height,
        petCssW: getComputedStyle(document.querySelector('#pet')).width,
        imgNat: im ? im.naturalWidth + 'x' + im.naturalHeight : null,
        imgComplete: im ? im.complete : null,
        imgSrcLen: im ? (im.src || '').length : null,
        imgInlineW: im ? im.style.width : null,
        chatHidden: document.querySelector('#chat').classList.contains('hidden')
      });
    })()`);
    console.log('METRICS', tag, m);
    const img = frame || (await win.webContents.capturePage());
    fs.writeFileSync(path.join(OUT, 'chat-' + tag + '.png'), img.toPNG());
  }

  await metrics('1-closed');

  // 打开聊天框
  await win.webContents.executeJavaScript(`document.querySelector('#chat-handle').click(); 'ok'`);
  await new Promise((r) => setTimeout(r, 900));
  await metrics('2-open');

  // 灌满消息，模拟「聊天框过长」
  await win.webContents.executeJavaScript(`(() => {
    const log = document.querySelector('#chat-log');
    for (let i = 1; i <= 10; i++) {
      const a = document.createElement('div');
      a.className = 'msg me';
      a.textContent = '第 ' + i + ' 条消息，用来把聊天记录撑长一些测试布局';
      log.appendChild(a);
    }
    log.scrollTop = log.scrollHeight;
    return 'ok';
  })()`);
  await new Promise((r) => setTimeout(r, 900));
  await metrics('3-many');

  // 关掉聊天框，改测「长气泡」：气泡是 absolute 定位，超过预留的 64px 就会压到角色
  await win.webContents.executeJavaScript(`document.querySelector('#chat-close').click(); 'ok'`);
  await new Promise((r) => setTimeout(r, 700));

  const longText =
    '老师，这个任务我已经跑完了。先把编译日志从头翻了一遍，发现有 3 个警告是关于未使用变量的，' +
    '另外还有一个链接错误出现在第 142 行，看起来是缺少一个符号定义。我把这些都整理成了清单，' +
    '你可以直接照着改。';
  // 走真实链路：main 的 notify() 就是 webContents.send('pet:notify', ...) → 渲染层 say()
  win.webContents.send('pet:notify', { text: longText, tone: 'done', thenLine: false });
  await new Promise((r) => setTimeout(r, 1200));

  const bm = await win.webContents.executeJavaScript(`(() => {
    const g = (s) => { const e = document.querySelector(s); const r = e.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) }; };
    const b = g('#bubble'), p = g('#pet');
    return JSON.stringify({
      winH: window.innerHeight,
      winY: window.screenY,
      bubble: b,
      pet: p,
      padTop: getComputedStyle(document.querySelector('#stage')).paddingTop,
      // 角色在屏幕上的绝对位置：窗口 y + 元素 top
      petScreenTop: Math.round(window.screenY + p.top),
      overlap: Math.max(0, b.bottom - p.top),
      fontSize: getComputedStyle(document.querySelector('#bubble')).fontSize
    });
  })()`);
  console.log('BUBBLE-TEST', bm);
  console.log('BOUNDS', JSON.stringify(win.getBounds()));

  // 等气泡自动消失，确认窗口缩回去、角色回到原位（不能留下永久变高的窗口）
  await new Promise((r) => setTimeout(r, 5000));
  const after = await win.webContents.executeJavaScript(`(() => {
    const p = document.querySelector('#pet').getBoundingClientRect();
    return JSON.stringify({
      winH: window.innerHeight,
      padTop: getComputedStyle(document.querySelector('#stage')).paddingTop,
      petTop: Math.round(p.top),
      bubbleShown: document.querySelector('#bubble').classList.contains('show')
    });
  })()`);
  console.log('AFTER-HIDE', after, 'BOUNDS', JSON.stringify(win.getBounds()));

  // 极端情况：超长台词（会被截到 220 字），确认仍然不压角色
  const huge = '这是一段特别长的台词用来测试上限。'.repeat(30);
  win.webContents.send('pet:notify', { text: huge, tone: 'done', thenLine: false });
  await new Promise((r) => setTimeout(r, 1500));
  const hm = await win.webContents.executeJavaScript(`(() => {
    const g = (s) => document.querySelector(s).getBoundingClientRect();
    const b = g('#bubble'), p = g('#pet');
    return JSON.stringify({
      winH: window.innerHeight,
      padTop: getComputedStyle(document.querySelector('#stage')).paddingTop,
      bubbleH: Math.round(b.height),
      petTop: Math.round(p.top),
      overlap: Math.max(0, Math.round(b.bottom - p.top)),
      shownChars: document.querySelector('#bubble').textContent.length
    });
  })()`);
  console.log('HUGE-TEST', hm, 'BOUNDS', JSON.stringify(win.getBounds()));
  const im2 = frame || (await win.webContents.capturePage());
  fs.writeFileSync(path.join(OUT, 'chat-5-huge.png'), im2.toPNG());
  const imgs = frame || (await win.webContents.capturePage());
  fs.writeFileSync(path.join(OUT, 'chat-4-bubble.png'), imgs.toPNG());

  console.log('DONE');
  app.quit();
});

app.on('window-all-closed', () => {});
