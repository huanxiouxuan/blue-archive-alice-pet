/* AI 设置窗口的桥 —— 只暴露这一屏需要的四个动作，不给它碰别的东西 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('llmAPI', {
  get: () => ipcRenderer.invoke('llm:get-config'),
  save: (cfg) => ipcRenderer.invoke('llm:save-config', cfg),
  test: (cfg) => ipcRenderer.invoke('llm:test', cfg),
  // 余额查询用表单当前值，允许「先查再存」
  balance: (cfg) => ipcRenderer.invoke('llm:balance', cfg),
  close: () => ipcRenderer.send('settings:close')
});
