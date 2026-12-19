'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('recorder', {
  defaults: () => ipcRenderer.invoke('defaults'),
  choosePath: (current, format) => ipcRenderer.invoke('choose-path', { current, format }),
  start: (opts) => ipcRenderer.invoke('start', opts),
  stop: () => ipcRenderer.invoke('stop'),
  reveal: (p) => ipcRenderer.invoke('reveal', p),
  on: (channel, fn) => {
    if (!['status', 'log', 'notice', 'finished'].includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => fn(payload));
  },
});
