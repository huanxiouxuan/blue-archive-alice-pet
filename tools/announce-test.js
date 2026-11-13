// 验证"完成音效响完 → 随机补一条 doneLine 语音"这条链路
// 用法：electron tools/announce-test.js
// 不依赖真实宠物窗口：用离屏窗口 + 假 IPC，观察气泡文字随时间的变化
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

// 与宠物 workspace 隔离，避免抢 userData
app.setPath('userData', path.join(os.tmpdir(), 'pet-announce-test-' + process.pid));

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fileUrl = (rel) => 'file:///' + path.join(ROOT, rel).replace(/\\/g, '/');
const DONE = [
  { text: '老师，任务完成啦！', soundUrl: fileUrl('assets/sounds/done_ja_01.wav'), soundFile: '', volume: 0.5 },
  { text: '完成了，请验收～', soundUrl: fileUrl('assets/sounds/done_ja_02.wav'), soundFile: '', volume: 0.5 },
  { text: '报告，作业已经交上去了！', soundUrl: fileUrl('assets/sounds/done_ja_03.wav'), soundFile: '', volume: 0.5 },
  { text: '任务结束，爱丽丝待命。', soundUrl: fileUrl('assets/sounds/done_ja_04.wav'), soundFile: '', volume: 0.5 }
];

ipcMain.handle('pet:init', () => ({
  config: { lines: [], doneLines: DONE, chat: { greeting: '' }, soundVolume: 0.5 },
  image: { url: '', file: '' },
  sound: { url: fileUrl('assets/sounds/bang.wav'), file: 'bang.wav' }
}));
ipcMain.handle('pet:progress', () => ({}));
ipcMain.handle('pet:tap', () => ({}));
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit', 'pet:set-hot-rect', 'pet:resize-window'].forEach((ch) =>
  ipcMain.on(ch, () => {})
);

const bubbleText = (win) =>
  win.webContents.executeJavaScript(
    `(() => { const b = document.getElementById('bubble'); return b.classList.contains('hidden') ? '' : b.textContent; })()`
  );

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 230,
    height: 332,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      offscreen: true
    }
  });
  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await sleep(1200);

  const first = '老师，「夜间构建」完成了！';
  win.webContents.send('pet:notify', {
    tone: 'done',
    text: first,
    sound: fileUrl('assets/sounds/bang.wav'),
    volume: 0.5,
    strict: false,
    thenLine: true
  });

  // ① 应当先看到自定义文案
  await sleep(600);
  const t1 = await bubbleText(win);
  const ok1 = t1.includes('夜间构建');
  console.log(`${ok1 ? 'PASS' : 'FAIL'} 第一段气泡 = ${JSON.stringify(t1)}`);

  // ② 完成音效播完后，应自动换成某条 doneLine
  let t2 = '';
  let waited = 0;
  while (waited < 13000) {
    await sleep(400);
    waited += 400;
    const cur = await bubbleText(win);
    if (cur && !cur.includes('夜间构建')) {
      t2 = cur;
      break;
    }
  }
  const texts = DONE.map((d) => d.text);
  const ok2 = texts.includes(t2) && t2 !== first;
  console.log(`${ok2 ? 'PASS' : 'FAIL'} 补播气泡 = ${JSON.stringify(t2)}（等待 ${waited}ms）`);

  // ③ 对照：thenLine=false 时不应补播
  await sleep(6200); // 等气泡自然消失
  win.webContents.send('pet:notify', { tone: 'done', text: '对照文案', sound: '', volume: 0.5, strict: true, thenLine: false });
  await sleep(300);
  const t3 = await bubbleText(win);
  await sleep(4000);
  const t4 = await bubbleText(win);
  const ok3 = t3.includes('对照文案') && (!t4 || t4 === t3);
  console.log(`${ok3 ? 'PASS' : 'FAIL'} 对照组未补播（${JSON.stringify(t3)} → ${JSON.stringify(t4)}）`);

  const allOk = ok1 && ok2 && ok3;
  console.log(allOk ? 'RESULT 全部通过' : 'RESULT 有失败');
  const shot = await win.capturePage();
  fs.writeFileSync(path.join(ROOT, '.announce-test.png'), shot.toPNG());
  app.exit(allOk ? 0 : 1);
});
