'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { HlsRecorder } = require('./recorder');

let win = null;
let rec = null;
let quitting = false;

function defaultFolder() {
  for (const d of [path.join(os.homedir(), 'Movies'), path.join(os.homedir(), 'Videos'), path.join(os.homedir(), 'Downloads'), os.homedir()]) {
    if (fs.existsSync(d)) return d;
  }
  return os.homedir();
}

function defaultName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `stream-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 620,
    height: 640,
    minWidth: 480,
    minHeight: 480,
    title: 'HLS Recorder',
    backgroundColor: '#f5f5f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'index.html'));

  win.on('close', async (e) => {
    if (rec && !['done', 'failed', 'stopped', 'idle'].includes(rec.state) && !quitting) {
      e.preventDefault();
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['Stop and save', 'Keep recording'],
        defaultId: 0,
        cancelId: 1,
        message: 'A recording is in progress.',
        detail: 'Stop the recording and save the file before closing?',
      });
      if (response === 0) {
        quitting = true;
        const r = rec;
        r.stop();
        const finish = () => { if (win && !win.isDestroyed()) win.destroy(); };
        r.once('done', finish);
        r.once('failed', finish);
        setTimeout(finish, 30000);
      }
    }
  });
}

ipcMain.handle('defaults', () => ({ path: path.join(defaultFolder(), `${defaultName()}.mp4`) }));

ipcMain.handle('choose-path', async (_e, { current, format }) => {
  const ext = format === 'ts' ? 'ts' : 'mp4';
  const base = current ? path.parse(current) : { dir: defaultFolder(), name: defaultName() };
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Save recording as',
    defaultPath: path.join(base.dir, `${base.name}.${ext}`),
    filters: ext === 'mp4' ? [{ name: 'MP4 video', extensions: ['mp4'] }] : [{ name: 'MPEG-TS video', extensions: ['ts'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('start', async (_e, { url, outputPath, format }) => {
  if (rec && !['done', 'failed', 'stopped'].includes(rec.state)) return { ok: false, message: 'Already recording.' };
  rec = new HlsRecorder({ url, outputPath, format });
  rec.on('status', (s) => send('status', s));
  // Batch log lines so a chatty FFmpeg can never flood the window.
  let pending = [];
  let timer = null;
  rec.on('log', (l) => {
    pending.push(l);
    if (!timer) timer = setTimeout(() => { send('log', pending.slice(-200).join('\n')); pending = []; timer = null; }, 300);
  });
  rec.on('notice', (m) => send('notice', m));
  rec.start().then((r) => send('finished', r));
  return { ok: true };
});

ipcMain.handle('stop', () => { if (rec) rec.stop(); });
ipcMain.handle('reveal', (_e, p) => { if (p && fs.existsSync(p)) shell.showItemInFolder(p); });

app.on('will-quit', () => { if (rec && rec.proc) { try { rec.proc.kill('SIGKILL'); } catch { /* gone */ } } });
app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
