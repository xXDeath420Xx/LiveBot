'use strict';
/* 0.2.23: the question window's bridge (prompts.js): read the question, send one answer. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cfPrompt', {
    get: () => ipcRenderer.invoke('prompt:get'),
    answer: (value) => ipcRenderer.send('prompt:answer', value),
});
