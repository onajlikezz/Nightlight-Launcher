'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nightlightKey', Object.freeze({
  returnToLauncher(payload) {
    ipcRenderer.send('nightlight:key-window-return', payload || {});
  },
  closeWindow() {
    ipcRenderer.send('nightlight:key-window-return', {});
  },
}));