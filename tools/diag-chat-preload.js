'use strict';
/**
 * 诊断用的 petAPI 桩：只为让 src/index.html + renderer.js 能在不启动真宠物的情况下跑起来。
 * 关键是把 resizeWindow 转发给诊断进程，由它按 main.js 的真实逻辑改窗口尺寸，
 * 这样才能复现「聊天框变长 → 窗口变高 → 角色被挤出画面」的完整链路。
 */
const { contextBridge, ipcRenderer } = require('electron');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const noop = () => {};

// 用 data URL 而不是 file://：index.html 的 CSP 对 file: 的处理在离屏窗口里不稳定，
// 之前就是这样导致立绘没加载、角色被量成 41x24，整份数据不可信。CSP 里 data: 是明确放行的。
function petImageUrl() {
  try {
    const buf = fs.readFileSync(path.join(ROOT, 'assets', 'pet.png'));
    return 'data:image/png;base64,' + buf.toString('base64');
  } catch (e) {
    return '';
  }
}

contextBridge.exposeInMainWorld('petAPI', {
  init: () =>
    Promise.resolve({
      config: {
        lines: [],
        doneLines: [],
        chat: { greeting: '老师，随时可以找爱丽丝聊天哦～' },
        soundVolume: 0.6,
        panelHideMs: 4000
      },
      image: { url: petImageUrl() },
      sound: null
    }),
  progress: () =>
    Promise.resolve({
      level: 5,
      levelInto: 0,
      levelNeed: 6,
      affection: 6,
      affectionInto: 5,
      affectionNeed: 7,
      days: 15
    }),
  resizeWindow: (h, pad) => ipcRenderer.send('diag:resize', h, pad),
  setHotRect: noop,
  setHover: noop,
  dragBegin: noop,
  dragEnd: noop,
  dragMove: noop,
  contextMenu: noop,
  tap: () => Promise.resolve({ gained: 1 }),
  chatSend: (t) => Promise.resolve({ text: '（桩回复）收到：' + String(t || '').slice(0, 20) }),
  reportBubble: noop,
  reportChatReply: noop,
  // 让诊断进程能真正触发 say()：主进程那边是 webContents.send('pet:notify', ...)
  onNotify: (cb) => ipcRenderer.on('pet:notify', (e, payload) => cb(payload)),
  onProgress: noop,
  onChatOpen: noop,
  onChatInline: noop,
  onHoverRegion: noop,
  onReload: noop
});
