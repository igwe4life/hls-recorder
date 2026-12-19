#!/usr/bin/env node
'use strict';
// Command-line recorder (same engine as the app).
//   node src/cli.js <m3u8-url> <output-file> [--format mp4|ts] [--duration SECONDS]
// Press Ctrl+C to stop; the file is finished cleanly.

const { HlsRecorder } = require('./recorder');

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, '0')).join(':');
}

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const format = opt('--format');
const duration = Number(opt('--duration') || 0);
const idle = Number(opt('--idle') || 0);
const verbose = args.includes('-v') ? (args.splice(args.indexOf('-v'), 1), true) : false;
const [url, out] = args;
if (!url || !out) {
  console.error('Usage: node src/cli.js <m3u8-url> <output-file> [--format mp4|ts] [--duration SECONDS] [-v]');
  process.exit(2);
}

const rec = new HlsRecorder({ url, outputPath: out, format, idleTimeoutMs: idle ? idle * 1000 : undefined });
let lastLine = '';
rec.on('status', (s) => {
  const line = `[${s.state}] ${fmtTime(s.elapsedMs)}  media ${s.mediaSeconds.toFixed(1)}s  ${fmtBytes(s.bytes)}  ${s.message}`;
  if (line !== lastLine) { console.log(line); lastLine = line; }
});
rec.on('notice', (m) => console.log(`NOTICE: ${m}`));
rec.on('log', (l) => { if (verbose || /reconnect|dropped|No new video|Playlist OK|switching/i.test(l)) console.log(`  ffmpeg| ${l}`); });
process.on('SIGINT', () => { console.log('Stopping…'); rec.stop(); });
if (duration > 0) setTimeout(() => { console.log(`--duration ${duration}s reached, stopping`); rec.stop(); }, duration * 1000);

rec.start().then((r) => {
  console.log(`RESULT state=${r.state} file=${r.outputPath || '-'} bytes=${r.bytes} message="${r.message}"`);
  process.exit(r.state === 'done' ? 0 : 1);
});
