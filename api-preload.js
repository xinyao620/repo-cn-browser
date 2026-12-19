// 免墙浏览窗口的数据通路：主进程代取 api.github.com（不受网页被封影响）
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ghcn', {
  // 取 GitHub 官方接口，返回 { status, body }
  api: (p) => ipcRenderer.invoke('api:get', p),
  // 批量英译中，返回中文数组（翻不了的为 null）
  zh: (texts) => ipcRenderer.invoke('tr:zh', texts),
  // 下载：自动走 gh-proxy + Motrix
  download: (url) => ipcRenderer.invoke('dl:url', url),
  // 打开网页版主窗口
  openWeb: () => ipcRenderer.invoke('api:open-web')
})
