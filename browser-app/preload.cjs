'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('browser', Object.freeze({
  platform: process.platform,
  command: (name, payload) => ipcRenderer.invoke('browser:command', name, payload),
  getState: () => ipcRenderer.invoke('browser:state'),
  onState: callback => { if (typeof callback === 'function') ipcRenderer.on('browser:state', (_event, state) => callback(state)); },
}));
