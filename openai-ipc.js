'use strict';
const {ipcMain, app, dialog, safeStorage, net} = require('electron');
const {settings, endpoint, request, modelId, chat} = require('./openai-api');

module.exports = function register(getWindow, getPort, fetcher = (...args)=>net.fetch(...args)) {
  let vault;
  const active = new Map();
  ipcMain.handle('openai:call', async (event, action, payload={})=>{
    const win = getWindow();
    if (!win || event.sender!==win.webContents || event.senderFrame!==win.webContents.mainFrame ||
        event.senderFrame.url.split(/[?#]/)[0] !== 'http://127.0.0.1:'+getPort()+'/') throw Error('仅限 Hakimi 桌面主窗口');
    const dir = app.getPath('userData');
    vault ||= settings(dir,safeStorage);
    const config = vault.info();
    if (action==='settings') return config;
    if (action==='cancel') return active.get(payload.id)?.abort();
    if (action==='save' || action==='clear') {
      if (active.size) throw Error('请先停止正在生成的 API 回复');
      return action==='save' ? vault.save(payload) : vault.clear();
    }
    if (action==='models') {
      const base = endpoint(payload.base);
      const key = await vault.keyFor(base,payload.key);
      const res = await request(fetcher,base,key,null,AbortSignal.timeout(20000));
      const {data} = await res.json();
      if (!Array.isArray(data)) throw Error('无法识别模型列表，请检查 Base URL');
      return data.map(m=>m.id).filter(modelId).sort();
    }
    if (action!=='chat' || active.has(payload.id)) throw Error('无效请求');
    const key = await vault.keyFor(config.base);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(600000)]);
    const cancel = ()=>controller.abort();
    const emit = data => {
      if (!signal.aborted && !event.sender.isDestroyed()) event.sender.send('openai:event',payload.id,data);
    };
    const en = payload.lang === 'en';
    const ask = async (message,detail)=>{
      signal.throwIfAborted();
      const result = await dialog.showMessageBox(win,{type:'warning',title:'Hakimi · OpenAI API',message,
        detail:(en?'Results will be sent to ':'结果将发送给 ')+config.base+'\n\n'+detail,
        buttons:en?['Cancel','Allow once']:['取消','仅允许本次'],defaultId:0,cancelId:0,noLink:true,signal});
      if (result.response!==1) throw Error(en?'User denied this action. Do not retry.':'用户已拒绝，禁止重试此操作');
    };
    active.set(payload.id,controller);
    event.sender.once('destroyed',cancel);
    event.sender.once('did-start-navigation',cancel);
    try {
      await chat({config,key,dir,payload,emit,signal,fetcher,ask});
    } catch (err) {
      if (controller.signal.aborted) return;
      throw Error(String(err.message).replaceAll(key,'••••').replace(/sk-[\w-]+/g,'••••').slice(0,350));
    } finally {
      active.delete(payload.id);
      event.sender.removeListener('destroyed',cancel);
      event.sender.removeListener('did-start-navigation',cancel);
    }
  });
};
