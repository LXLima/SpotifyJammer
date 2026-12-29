'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('jam', {
  do: (name, args) => ipcRenderer.invoke('do', name, args),
  onView: (fn) => ipcRenderer.on('view', (_e, v) => fn(v)),
});
