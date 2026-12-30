'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('jam', {
  do: (name, args) => ipcRenderer.invoke('do', name, args),
  onView: (fn) => ipcRenderer.on('view', (_e, v) => fn(v)),
  onReaction: (fn) => ipcRenderer.on('reaction', (_e, r) => fn(r)),
});
