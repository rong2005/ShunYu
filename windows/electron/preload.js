'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('landropDesktop', {
  isElectron: true,
  platform: process.platform,
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  pickFiles: () => ipcRenderer.invoke('landrop:pick-files'),
  pickFolder: () => ipcRenderer.invoke('landrop:pick-folder'),
  openExternal: (url) => ipcRenderer.invoke('landrop:open-external', url)
});
