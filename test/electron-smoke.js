'use strict';
// UI smoke test: launches the real app window, records bipbop for ~12s through the UI, stops,
// saves a screenshot of the window, and quits.   npx electron test/electron-smoke.js
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
require('../src/main.js');

const OUT = path.join(__dirname, '..', 'test-output');
fs.mkdirSync(OUT, { recursive: true });
const URL = 'https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.on('browser-window-created', (_e, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = (code) => win.webContents.executeJavaScript(code);
    await sleep(500);
    await js(`document.getElementById('url').value = ${JSON.stringify(URL)};
              document.getElementById('path').value = ${JSON.stringify(path.join(OUT, 'ui-smoke.mp4'))};
              document.getElementById('record').click();`);
    await sleep(8000);
    fs.writeFileSync(path.join(OUT, 'ui-recording.png'), (await win.webContents.capturePage()).toPNG());
    console.log('UI while recording:', await js(`[stateText.textContent, elapsed.textContent, media.textContent, size.textContent].join(' | ')`));
    await js(`document.getElementById('stop').click()`);
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      const s = await js(`stateText.textContent`);
      if (s === 'Saved' || s === 'Error') break;
    }
    fs.writeFileSync(path.join(OUT, 'ui-done.png'), (await win.webContents.capturePage()).toPNG());
    console.log('UI after stop:', await js(`[stateText.textContent, message.textContent, size.textContent, file.textContent, String(!reveal.hidden)].join(' | ')`));
    app.exit(0);
  });
});
