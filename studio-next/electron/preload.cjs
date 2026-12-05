'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('studio', Object.freeze({
  platform: process.platform,
  data: (action, payload) => ipcRenderer.invoke('studio:database', action, payload),
  workStatus: status => ipcRenderer.send('studio:work-status', status),
  addImages: () => ipcRenderer.invoke('studio:add-images'),
  thumbnail: id => ipcRenderer.invoke('studio:thumbnail', id),
  importCollection: () => ipcRenderer.invoke('studio:import'),
  prepareText: id => ipcRenderer.invoke('studio:prepare-text', id),
  publicationAccount: () => ipcRenderer.invoke('studio:publication-account'),
  publicationHistory: (articleId, attemptId) => ipcRenderer.invoke('studio:publication-history', articleId, attemptId),
  resolveNotPublished: (articleId, attemptId, notes) => ipcRenderer.invoke('studio:publication-resolve-not-published', articleId, attemptId, notes),
  resolveSubmitted: (articleId, attemptId, workId, platformStatus, notes) => ipcRenderer.invoke('studio:publication-resolve-submitted', articleId, attemptId, workId, platformStatus, notes),
  publicationPrepare: (action, id) => ipcRenderer.invoke('studio:publication-prepare', action, id),
  selectPublicationImage: (id, index, kind) => ipcRenderer.invoke('studio:select-publication-image', id, index, kind),
  openBodyImage: (id, index) => ipcRenderer.invoke('studio:open-body-image', id, index),
  model: (action, payload) => ipcRenderer.invoke('studio:model', action, payload),
  update: action => ipcRenderer.invoke('studio:update', action),
  agentControl: action => ipcRenderer.invoke('studio:agent-control', action),
  onUpdateState: callback => { const listener = (_event, state) => callback(state); ipcRenderer.on('studio:update-state', listener); return () => ipcRenderer.removeListener('studio:update-state', listener); },
  onAutomationEvent: callback => { const listener = (_event, state) => callback(state); ipcRenderer.on('studio:automation-event', listener); return () => ipcRenderer.removeListener('studio:automation-event', listener); },
  browser: (action, value) => ipcRenderer.invoke('browser:command', action, value),
  browserLibrary: (action, value) => ipcRenderer.invoke('browser:library', action, value),
  browserPanel: visible => ipcRenderer.invoke('browser:panel', visible),
  browserBounds: bounds => ipcRenderer.invoke('browser:bounds', bounds),
  browserState: () => ipcRenderer.invoke('browser:state'),
  onBrowserState: callback => { const listener = (_event, state) => callback(state); ipcRenderer.on('browser:changed', listener); return () => ipcRenderer.removeListener('browser:changed', listener); }
}));
