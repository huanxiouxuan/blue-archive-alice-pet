/* 预设对话编辑窗口的桥 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('presetAPI', {
  get: () => ipcRenderer.invoke('presets:get'),
  save: (payload) => ipcRenderer.invoke('presets:save', payload),
  // 打开系统文件对话框选一个 .exe，加进程序白名单（不用手改 JSON）
  pickApp: () => ipcRenderer.invoke('apps:pick'),
  close: () => ipcRenderer.send('presets:close')
});
