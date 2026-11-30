const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petAPI', {
  init: () => ipcRenderer.invoke('pet:init'),
  progress: () => ipcRenderer.invoke('pet:progress'),
  tap: () => ipcRenderer.invoke('pet:tap'),
  setHover: (hover) => ipcRenderer.send('pet:hover', hover),
  setHotRect: (rect) => ipcRenderer.send('pet:set-hot-rect', rect),
  dragBegin: () => ipcRenderer.send('pet:drag-begin'),
  dragMove: (dx, dy) => ipcRenderer.send('pet:drag-move', { dx, dy }),
  dragEnd: (moved) => ipcRenderer.send('pet:drag-end', !!moved),
  // 自主活动：走动由主进程平移窗口；动作形变已移除，跳跃只播序列帧
  walk: (opt) => ipcRenderer.send('pet:walk', opt),
  // 主进程撞到屏幕边自动停走时通知渲染层复位动画状态
  onWalkEnd: (cb) => ipcRenderer.on('pet:walk-end', () => cb()),
  contextMenu: () => ipcRenderer.send('pet:contextmenu'),
  quit: () => ipcRenderer.send('pet:quit'),
  resetPosition: () => ipcRenderer.send('pet:reset-position'),
  // 聊天对话框（agent 接入后的对话入口）
  chatSend: (text) => ipcRenderer.invoke('chat:send', text),
  // 对话框展开时按内容高度改窗口大小（只改高度，顶部锚点不动）
  resizeWindow: (height, pad) => ipcRenderer.send('pet:resize-window', height, pad),
  onReload: (cb) => ipcRenderer.on('pet:reload', (event, payload) => cb(payload)),
  onSnap: (cb) => ipcRenderer.on('pet:snap', (event, payload) => cb(payload)),
  peek: (show) => ipcRenderer.send('pet:peek', !!show),
  onNotify: (cb) => ipcRenderer.on('pet:notify', (event, payload) => cb(payload)),
  onProgress: (cb) => ipcRenderer.on('pet:progress', (event, payload) => cb(payload)),
  onChatOpen: (cb) => ipcRenderer.on('pet:chat-open', (event, payload) => cb(payload)),
  // 外部（HTTP /chat）送字进来：展开对话框 → 写入输入框 → 可选自动发送
  onChatInline: (cb) => ipcRenderer.on('pet:chat-inline', (event, payload) => cb(payload)),
  onHoverRegion: (cb) => ipcRenderer.on('pet:hover-region', (event, hot) => cb(hot)),
  // 把当前气泡文字上报给主进程，手机端才能同步显示爱丽丝在说什么
  reportBubble: (text) => ipcRenderer.send('pet:bubble', text),
  // 聊天回复单独上报：聊天走的是聊天框，不经过气泡，手机端拿不到
  reportChatReply: (text) => ipcRenderer.send('pet:chat-reply', text)
});
