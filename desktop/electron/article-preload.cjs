const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('articlePicker', Object.freeze({
  list: () => ipcRenderer.invoke('article-picker:list'),
  choose: id => ipcRenderer.invoke('article-picker:choose', id),
  cancel: () => ipcRenderer.invoke('article-picker:cancel'),
}))
