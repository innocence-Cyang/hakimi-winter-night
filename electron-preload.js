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
// Only encrypted credentials are retained by the main process.
contextBridge.exposeInMainWorld('openaiDesktop', {
  call: (action,payload)=>ipcRenderer.invoke('openai:call',action,payload),
  listen: (id,cb)=>{
    const handler = (_event,requestId,data)=>{ if (id===requestId) cb(data); };
    ipcRenderer.on('openai:event',handler);
    return ()=>ipcRenderer.removeListener('openai:event',handler);
  }
});
