// 开发辅助：验证聊天记录只保留最近 20 条（用真实 renderer + 真实 preload 跑离屏窗口）
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const MAX = 20;
let win = null;

ipcMain.handle('pet:init', () => ({
  config: { lines: [], doneLines: [], chat: { greeting: '老师，随时可以找爱丽丝聊天哦～' } },
  image: { url: '', file: '' },
  sound: { url: '', file: '' }
}));
ipcMain.handle('pet:progress', () => ({
  level: 3, levelInto: 1, levelNeed: 4,
  affection: 2, affectionInto: 2, affectionNeed: 3,
  years: 0, months: 0, dayOfSpan: 5
}));
ipcMain.handle('pet:tap', () => ({ gained: 2 }));
ipcMain.handle('chat:send', async (e, text) => ({ text: '（测试回复）' + text }));
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit'].forEach((ch) =>
  ipcMain.on(ch, () => {})
);
ipcMain.on('pet:set-hot-rect', () => {});
ipcMain.on('pet:resize-window', (e, h) => {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  win.setBounds({ x: b.x, y: b.y, width: b.width, height: Math.round(h) });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failed++;
}

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 230,
    height: 340,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: true
    }
  });
  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await sleep(1600);

  await win.webContents.executeJavaScript('openChat()');
  await sleep(400);

  const count = () =>
    win.webContents.executeJavaScript(`document.getElementById('chat-log').childElementCount`);
  const texts = () =>
    win.webContents.executeJavaScript(
      `Array.from(document.getElementById('chat-log').children).map(d => d.textContent)`
    );

  // ① 加 5 条：不该被裁（含开场问候 1 条 + 5 = 6）
  for (let i = 1; i <= 5; i++) {
    await win.webContents.executeJavaScript(`addChatMsg('me', '第${i}条')`);
  }
  let c = await count();
  check('少量消息不裁剪', c === 6, `条数=${c}（问候1 + 5）`);

  // ② 再加 25 条，共 30 条 → 应稳定在 20 条
  for (let i = 6; i <= 30; i++) {
    await win.webContents.executeJavaScript(`addChatMsg('me', '第${i}条')`);
  }
  c = await count();
  check('超出上限后固定为 20 条', c === MAX, `条数=${c}`);

  // ③ 保留的必须是最新的 20 条（第 11 条 ~ 第 30 条）
  const list = await texts();
  check('首条是最早的保留项（第11条）', list[0] === '第11条', `实际=${list[0]}`);
  check('末条是最新一条（第30条）', list[list.length - 1] === '第30条', `实际=${list[list.length - 1]}`);
  check('顺序未被破坏', list.join('|') === Array.from({ length: 20 }, (_, i) => `第${i + 11}条`).join('|'), '');

  // ④ 继续加也不会超过上限（反复裁剪不累积）
  for (let i = 31; i <= 60; i++) {
    await win.webContents.executeJavaScript(`addChatMsg('pet', '第${i}条')`);
  }
  c = await count();
  const list2 = await texts();
  check('继续聊仍为 20 条', c === MAX, `条数=${c}`);
  check('最新一条正确', list2[list2.length - 1] === '第60条', `实际=${list2[list2.length - 1]}`);

  // ⑤ 窗口高度不受条数影响（#chat-log 固定内容高 132px，超出部分内部滚动）
  const geom = await win.webContents.executeJavaScript(`(() => {
    const log = document.getElementById('chat-log');
    return JSON.stringify({
      winH: window.innerHeight,
      logH: Math.round(log.getBoundingClientRect().height),
      clientH: log.clientHeight,
      scrollH: log.scrollHeight,
      canScroll: log.scrollHeight > log.clientHeight
    });
  })()`);
  const g = JSON.parse(geom);
  // 注意 clientHeight 含 padding（6*2），所以 132 的内容高实测 144；关键是它不随条数增长
  check('聊天区高度固定（内部滚动）', g.clientH >= 132 && g.clientH <= 150 && g.canScroll, JSON.stringify(g));

  // ⑥ 截图留证
  const img = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.chat-limit.png'), img.toPNG());

  console.log(failed ? `RESULT FAILED(${failed})` : 'RESULT ALL-PASS');
  app.quit();
});
