/* AI 设置窗口的桥 —— 只暴露这一屏需要的那几个动作，不给它碰别的东西 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('llmAPI', {
  get: () => ipcRenderer.invoke('llm:get-config'),
  save: (cfg) => ipcRenderer.invoke('llm:save-config', cfg),
  test: (cfg) => ipcRenderer.invoke('llm:test', cfg),
  // 余额查询用表单当前值，允许「先查再存」
  balance: (cfg) => ipcRenderer.invoke('llm:balance', cfg),
  // 今日花费：本机记账，不需要参数（单价取已保存配置）
  usage: () => ipcRenderer.invoke('llm:usage'),
  // 权限模式：读当前状态 / 换权限重启（restart 会让本窗口随宠物一起关闭）
  privilege: () => ipcRenderer.invoke('pet:privilege'),
  switchPrivilege: (mode) => ipcRenderer.invoke('pet:privilege-switch', mode),
  close: () => ipcRenderer.send('settings:close')
});
