const { ipcRenderer, contextBridge } = require('electron')

contextBridge.exposeInMainWorld('tb', {
  cmd: (name, arg) => ipcRenderer.send('tb:cmd', name, arg),
  onState: (cb) => ipcRenderer.on('tb-state', (e, s) => cb(s)),
  onToast: (cb) => ipcRenderer.on('tb-toast', (e, m) => cb(m)),
  onFocusAddr: (cb) => ipcRenderer.on('tb-focus-addr', () => cb()),
  onShowHelp: (cb) => ipcRenderer.on('tb-show-help', () => cb()),
  netInfo: () => ipcRenderer.invoke('net:info'),
  netTest: () => ipcRenderer.invoke('net:test'),
  netApply: (opt) => ipcRenderer.invoke('net:apply', opt),
  mtInfo: () => ipcRenderer.invoke('motrix:info'),
  mtTest: () => ipcRenderer.invoke('motrix:test'),
  mtSet: (opt) => ipcRenderer.invoke('motrix:set', opt)
})
