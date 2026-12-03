const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  show: name => ipcRenderer.invoke('shell:show', name),
  identify: () => ipcRenderer.invoke('shell:identify'),
  prepare: () => ipcRenderer.invoke('shell:prepare'),
  onStatus: callback => { if (typeof callback === 'function') ipcRenderer.on('shell:status', (_event, message) => callback(message)) },
}))
