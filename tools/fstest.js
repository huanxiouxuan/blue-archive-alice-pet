// 测试用：造一个铺满屏幕的无边框窗口，模拟全屏应用
const { app, BrowserWindow, screen } = require('electron');
const path = require('path');
const os = require('os');

// 用独立 profile，避免和宠物进程抢 Chromium 单例锁
app.setPath('userData', path.join(os.tmpdir(), 'alice-fs-test'));

app.whenReady().then(() => {
  const d = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    x: d.bounds.x,
    y: d.bounds.y,
    width: d.bounds.width,
    height: d.bounds.height,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: false,
    backgroundColor: '#101820',
    webPreferences: { textAreasAreResizable: false }
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadURL(
    'data:text/html,<body style="margin:0;background:%23101820;color:%23fff;font:16px sans-serif;display:flex;align-items:center;justify-content:center">FULLSCREEN TEST</body>'
  );
  win.once('ready-to-show', () => {
    win.show();
    win.setFullScreen(true);
    win.focus();
    console.log('FS-TEST-FULLSCREEN-ON');
    setTimeout(() => console.log('NOW', JSON.stringify(win.getBounds()), JSON.stringify(win.isFullScreen())), 1500);
  });
  setTimeout(() => app.quit(), 8000);
});
