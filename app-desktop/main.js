// MAR Desktop : l'interface MAR (la même que `npm run app`) dans une fenêtre Electron.
// Le serveur tourne dans le processus principal, sur 127.0.0.1 et un port libre ; la fenêtre ne charge que cette adresse
// et ne suit aucun lien vers l'extérieur. Electron n'est pas compilé ni lancé dans le dépôt : le build est fait par CI (desktop.yml).
const { app, BrowserWindow, Menu, dialog, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

/** @type {{ url: string, close: () => Promise<void> } | null} */
let mar = null;
/** @type {string} */
let dataDir = '';
/** @type {BrowserWindow | null} */
let win = null;

// Un seul exemplaire : deux serveurs sur le même dossier de données se gêneraient.
const gotLock = app.requestSingleInstanceLock();
if (gotLock) {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

function createWindow(url) {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'MAR',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  // La page ne garde pas le titre qu'elle se donne : la fenêtre reste « MAR ».
  win.on('page-title-updated', (event) => event.preventDefault());
  // Aucune fenêtre ni navigation vers l'extérieur : seule l'adresse locale de MAR est chargée.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(url)) event.preventDefault();
  });
  win.on('closed', () => { win = null; });
  void win.loadURL(url);
}

function buildMenu() {
  const template = [
    {
      label: 'Fichier',
      submenu: [
        { label: 'Ouvrir le dossier des données', click: () => { void shell.openPath(dataDir); } },
        { type: 'separator' },
        { role: 'quit', label: 'Quitter' },
      ],
    },
    {
      label: 'Aide',
      submenu: [
        {
          label: 'À propos de MAR',
          click: () => {
            void dialog.showMessageBox(win ?? undefined, {
              type: 'info',
              title: 'MAR',
              message: `MAR Desktop ${app.getVersion()}`,
              detail: "Mémoire vérifiable pour l'IA locale. Tout reste sur cet ordinateur. Licence : AGPL-3.0-only OR LicenseRef-SCEAU-Commercial.",
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function boot() {
  dataDir = process.env.MAR_APP_DATA || path.join(app.getPath('userData'), 'data');
  const { startMarServer } = await import(pathToFileURL(path.join(__dirname, 'server-host.mjs')).href);
  mar = await startMarServer({ dataDir });
  createWindow(mar.url);
}

app.whenReady().then(async () => {
  if (!gotLock) {
    app.quit();
    return;
  }
  buildMenu();
  try {
    await boot();
  } catch (err) {
    dialog.showErrorBox('MAR', `Le serveur local n'a pas démarré : ${err && err.message ? err.message : err}`);
    app.quit();
  }
});

app.on('window-all-closed', () => app.quit());

app.on('activate', () => {
  if (mar && BrowserWindow.getAllWindows().length === 0) createWindow(mar.url);
});

app.on('before-quit', () => {
  if (mar) void mar.close();
});
