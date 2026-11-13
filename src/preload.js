const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petAPI', {
  init: () => ipcRenderer.invoke('pet:init'),
  progress: () => ipcRenderer.invoke('pet:progress'),
  tap: () => ipcRenderer.invoke('pet:tap'),
  setHover: (hover) => ipcRenderer.send('pet:hover', hover),
  setHotRect: (rect) => ipcRenderer.send('pet:set-hot-rect', rect),
  dragBegin: () => ipcRenderer.send('pet:drag-begin'),
  dragMove: (dx, dy) => ipcRenderer.send('pet:drag-move', { dx, dy }),
  dragEnd: () => ipcRenderer.send('pet:drag-end'),
  contextMenu: () => ipcRenderer.send('pet:contextmenu'),
  quit: () => ipcRenderer.send('pet:quit'),
  resetPosition: () => ipcRenderer.send('pet:reset-position'),
  // 聊天对话框（agent 接入后的对话入口）
  chatSend: (text) => ipcRenderer.invoke('chat:send', text),
  // 对话框展开时按内容高度改窗口大小（只改高度，顶部锚点不动）
  resizeWindow: (height) => ipcRenderer.send('pet:resize-window', height),
  onReload: (cb) => ipcRenderer.on('pet:reload', (event, payload) => cb(payload)),
  onNotify: (cb) => ipcRenderer.on('pet:notify', (event, payload) => cb(payload)),
  onProgress: (cb) => ipcRenderer.on('pet:progress', (event, payload) => cb(payload)),
  onChatOpen: (cb) => ipcRenderer.on('pet:chat-open', (event, payload) => cb(payload)),
  // 外部（HTTP /chat）送字进来：展开对话框 → 写入输入框 → 可选自动发送
  onChatInline: (cb) => ipcRenderer.on('pet:chat-inline', (event, payload) => cb(payload)),
  onHoverRegion: (cb) => ipcRenderer.on('pet:hover-region', (event, hot) => cb(hot))
});
