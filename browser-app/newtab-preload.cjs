'use strict';
const { contextBridge, ipcRenderer } = require('electron');
if (location.protocol === 'file:' && location.pathname.endsWith('/ui/newtab.html')) {
  contextBridge.exposeInMainWorld('newtab', Object.freeze({
    navigate: text => ipcRenderer.invoke('newtab:navigate', text),
    newTab: url => ipcRenderer.invoke('newtab:new-tab', url),
  }));
}
