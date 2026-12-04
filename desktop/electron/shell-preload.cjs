const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  show: name => ipcRenderer.invoke('shell:show', name),
  identify: () => ipcRenderer.invoke('shell:identify'),
  prepare: () => ipcRenderer.invoke('shell:prepare'),
  publishLocal: () => ipcRenderer.invoke('shell:publish-local'),
  update: () => ipcRenderer.invoke('shell:update'),
  navigate: action => ipcRenderer.invoke('shell:navigate', action),
  openAddress: value => ipcRenderer.invoke('shell:open-address', value),
  onStatus: callback => { if (typeof callback === 'function') ipcRenderer.on('shell:status', (_event, message) => callback(message)) },
  onUpdateProgress: callback => { if (typeof callback === 'function') ipcRenderer.on('shell:update-progress', (_event, message) => callback(message)) },
  onPage: callback => { if (typeof callback === 'function') ipcRenderer.on('shell:page', (_event, name) => callback(name)) },
  onNavigation: callback => { if (typeof callback === 'function') ipcRenderer.on('shell:navigation', (_event, state) => callback(state)) },
  onAssociation: callback => { if (typeof callback === 'function') ipcRenderer.on('shell:association', (_event, enabled) => callback(enabled)) },
}))
