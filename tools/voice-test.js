// 验证：任何时刻只播放一个音频，新的立刻截断旧的
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const bang = 'file:///' + path.join(ROOT, 'assets', 'sounds', 'bang.wav').replace(/\\/g, '/');

const cfg = {
  window: { width: 230, height: 232 },
  soundVolume: 0.5,
  lines: [
    { text: '第一条（有音频）', soundUrl: bang, volume: 0.5 },
    { text: '第二条（有音频）', soundUrl: bang, volume: 0.5 },
    { text: '第三条（纯文字）', soundUrl: '', volume: null }
  ],
  doneLines: []
};

ipcMain.handle('pet:init', () => ({ config: cfg, image: { url: '' }, sound: { url: bang, file: 'bang.wav' } }));
['pet:hover', 'pet:drag-begin', 'pet:drag-move', 'pet:drag-end', 'pet:contextmenu', 'pet:quit', 'pet:set-hot-rect'].forEach((c) =>
  ipcMain.on(c, () => {})
);

const logs = [];
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 230,
    height: 232,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload.js'),
      contextIsolation: true,
      backgroundThrottling: false,
      offscreen: true
    }
  });
  win.webContents.on('console-message', (e, level, message) => logs.push(message));

  await win.loadFile(path.join(ROOT, 'src', 'index.html'));
  await new Promise((r) => setTimeout(r, 1200));

  // 用例 1：长音频（1.05s）播到一半，插入下一条 → 旧的必须被掐断
  logs.length = 0;
  await win.webContents.executeJavaScript('speak(lines[0]); "go"');
  await new Promise((r) => setTimeout(r, 350));
  const stillPlaying = await win.webContents.executeJavaScript('voicePool.size');
  await win.webContents.executeJavaScript('speak(lines[1]); "go"');
  await new Promise((r) => setTimeout(r, 500));
  const after = await win.webContents.executeJavaScript('voicePool.size');
  console.log('CASE1 插入前池内=' + stillPlaying + ' 插入后池内=' + after + ' 日志=' + JSON.stringify(logs));

  // 用例 2：音频正在放，切到纯文字台词 → 必须静音
  logs.length = 0;
  await win.webContents.executeJavaScript('speak(lines[1]); "go"');
  await new Promise((r) => setTimeout(r, 300));
  await win.webContents.executeJavaScript('speak(lines[2]); "go"');
  await new Promise((r) => setTimeout(r, 400));
  const pool2 = await win.webContents.executeJavaScript('voicePool.size');
  console.log('CASE2 池内=' + pool2 + ' 日志=' + JSON.stringify(logs));

  // 用例 3：连续快速插入 5 条，池内始终应为 1
  const sizes = [];
  for (let i = 0; i < 5; i++) {
    await win.webContents.executeJavaScript('speak(lines[1]); "go"');
    await new Promise((r) => setTimeout(r, 80));
    sizes.push(await win.webContents.executeJavaScript('voicePool.size'));
  }
  console.log('CASE3 连续播放时池内=' + JSON.stringify(sizes));

  // 用例 4：等音频自然播完，池应自动清空
  await new Promise((r) => setTimeout(r, 1600));
  console.log('CASE4 播完后池内=' + (await win.webContents.executeJavaScript('voicePool.size')));

  app.quit();
});
