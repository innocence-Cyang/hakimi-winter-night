const { contextBridge, ipcRenderer } = require('electron');

/**
 * 向主窗口暴露安全的导航控制与系统原生文件夹选择器 API
 */
contextBridge.exposeInMainWorld('hakimiShell', {
  switchTab: (tab) => ipcRenderer.invoke('shell:switch-tab', tab),
  navAction: (action) => ipcRenderer.invoke('shell:nav-action', action),
  pickFolder: () => ipcRenderer.invoke('shell:pick-folder'),
  onTabChanged: (cb) => {
    ipcRenderer.on('shell:tab-changed', (_evt, tab) => cb(tab));
  },
  onGeminiLoading: (cb) => {
    ipcRenderer.on('shell:gemini-loading', (_evt, loading) => cb(loading));
  }
});
