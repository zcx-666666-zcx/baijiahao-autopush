'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('studio', Object.freeze({
  platform: process.platform,
  data: (action, payload) => ipcRenderer.invoke('studio:database', action, payload),
  addImages: () => ipcRenderer.invoke('studio:add-images'),
  importCollection: () => ipcRenderer.invoke('studio:import'),
  model: (action, payload) => ipcRenderer.invoke('studio:model', action, payload),
  browser: (action, value) => ipcRenderer.invoke('browser:command', action, value),
  browserBounds: bounds => ipcRenderer.invoke('browser:bounds', bounds),
  browserState: () => ipcRenderer.invoke('browser:state'),
  onBrowserState: callback => { const listener = (_event, state) => callback(state); ipcRenderer.on('browser:changed', listener); return () => ipcRenderer.removeListener('browser:changed', listener); }
}));
