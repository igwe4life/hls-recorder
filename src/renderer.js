'use strict';
const $ = (id) => document.getElementById(id);
const api = window.recorder;

const LABELS = { idle: 'Ready', checking: 'Checking link…', recording: 'Recording', reconnecting: 'Reconnecting…', finishing: 'Saving…', done: 'Saved', failed: 'Error', stopped: 'Stopped' };
let lastFile = null;
let running = false;

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, '0')).join(':');
}
function fmtMedia(sec) {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s % 60).padStart(2, '0')}`;
}
function setRunning(on) {
  running = on;
  $('record').disabled = on;
  $('stop').disabled = !on;
  for (const id of ['url', 'path', 'choose', 'format']) $(id).disabled = on;
}
function log(line) {
  const el = $('log');
  el.textContent += line + '\n';
  if (el.textContent.length > 20000) el.textContent = el.textContent.slice(-15000);
  el.scrollTop = el.scrollHeight;
}
function setExt(p, fmt) {
  return p.replace(/\.(mp4|ts)$/i, '') + (fmt === 'ts' ? '.ts' : '.mp4');
}

api.defaults().then((d) => { $('path').value = d.path; });

$('format').addEventListener('change', () => { $('path').value = setExt($('path').value, $('format').value); });

$('choose').addEventListener('click', async () => {
  const p = await api.choosePath($('path').value, $('format').value);
  if (p) $('path').value = p;
});

$('record').addEventListener('click', async () => {
  const url = $('url').value.trim();
  const outputPath = $('path').value.trim();
  $('message').classList.remove('error');
  $('reveal').hidden = true;
  $('log').textContent = '';
  if (!url) { showError('Paste an HLS link first (it usually ends in .m3u8).'); return; }
  if (!outputPath) { showError('Choose where to save the recording.'); return; }
  setRunning(true);
  const r = await api.start({ url, outputPath, format: $('format').value });
  if (!r.ok) { setRunning(false); showError(r.message); }
});

$('stop').addEventListener('click', () => { $('stop').disabled = true; api.stop(); });
$('reveal').addEventListener('click', () => api.reveal(lastFile));

function showError(msg) {
  $('dot').className = 'failed';
  $('stateText').textContent = 'Error';
  $('message').textContent = msg;
  $('message').classList.add('error');
}

api.on('status', (s) => {
  $('dot').className = s.state;
  $('stateText').textContent = LABELS[s.state] || s.state;
  $('message').textContent = s.message || '';
  $('message').classList.toggle('error', s.state === 'failed');
  $('elapsed').textContent = fmtClock(s.elapsedMs);
  $('media').textContent = fmtMedia(s.mediaSeconds);
  $('size').textContent = fmtBytes(s.bytes);
  if (s.outputPath) { $('file').textContent = s.outputPath; lastFile = s.outputPath; }
});
api.on('log', log);
api.on('notice', (m) => { log('NOTICE: ' + m); });
api.on('finished', (r) => {
  setRunning(false);
  if (r.outputPath && r.bytes > 0) {
    lastFile = r.outputPath;
    $('file').textContent = r.outputPath;
    $('size').textContent = fmtBytes(r.bytes);
    $('reveal').hidden = false;
  }
});
