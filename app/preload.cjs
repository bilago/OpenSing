// What the app's pages may ask for besides a new window: start the server and helper again, say whether a song is
// playing, and close the app once the host has said yes. The app asks admin before closing during a song (onClose).
// Settings: choose the music folder, and install or use an add-on. These run here on the host's computer, so what
// an add-on is told (a key, say) never goes through the OpenSing server.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('opensing', {
  chrome: process.argv.includes('--opensing-chrome'), // new windows open in Chrome, which can cast; else the default browser
  restart: () => ipcRenderer.send('restart'),
  answer: (choice) => ipcRenderer.send('answer', !!choice), // the setup screen's buttons, for a question main.mjs asked
  playing: (on) => ipcRenderer.send('playing', !!on),
  close: () => ipcRenderer.send('close'),
  onClose: (ask) => ipcRenderer.on('ask-close', () => ask()),
  // A question from the app, shown in admin's style; ask answers true for yes.
  onConfirm: (ask) => ipcRenderer.on('confirm', async (e, q) => ipcRenderer.send('confirm-answer', q.id, !!(await ask(q)))),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  // After an update: { version, notes: [{ version, lines }] } for what's new since the last Got it, or null.
  whatsNew: () => ipcRenderer.invoke('whats-new'),
  dismissWhatsNew: () => ipcRenderer.invoke('whats-new-dismiss'),
  // Add-ons (docs/addons.md): what's installed and what the host's marketplaces offer, and changing that. run is a
  // button on an add-on's card.
  addons: {
    list: () => ipcRenderer.invoke('addons-list'),
    addMarket: (source, sure) => ipcRenderer.invoke('addons-market-add', String(source), sure === true),
    removeMarket: (source) => ipcRenderer.invoke('addons-market-remove', String(source)),
    install: (source, name) => ipcRenderer.invoke('addons-install', String(source), String(name)),
    remove: (name) => ipcRenderer.invoke('addons-remove', String(name)),
    turn: (name, on) => ipcRenderer.invoke('addons-switch', String(name), !!on),
    folder: () => ipcRenderer.invoke('addons-folder'),
    run: (name, action, values) => ipcRenderer.invoke('addons-run', String(name), String(action), values),
    onProgress: (show) => ipcRenderer.on('addon-progress', (e, update) => show(update)), // how far a button's work has got
  },
});
