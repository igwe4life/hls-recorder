'use strict';
// HLS recording engine: drives FFmpeg, watches progress, retries on network drops,
// and stitches the pieces into one clean file when recording stops.
//
// Plain Node.js (no Electron), so it can run from the desktop app, the CLI, or tests.
//
// How a recording works:
//   1. Check the playlist (clear errors for bad link / 403 / 404 / offline).
//   2. FFmpeg copies the stream (no re-encode) into "<name>.part1.mp4" as *fragmented* MP4,
//      which stays playable even if FFmpeg is killed or the network dies mid-write.
//   3. If the connection drops during a live stream, we wait briefly and start "<name>.part2.mp4", ...
//   4. On Stop / stream end, the parts are joined and remuxed into "<name>.mp4" (normal MP4 with
//      +faststart, plays everywhere). If MP4 can't hold the stream's codecs, we fall back to MPEG-TS.

const { spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { probePlaylist, validateUrl, USER_AGENT } = require('./playlist');

function resolveFfmpeg() {
  const fromEnv = process.env.HLS_RECORDER_FFMPEG;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  try {
    let p = require('ffmpeg-static');
    if (p) {
      // Inside a packaged Electron app the binary lives in app.asar.unpacked.
      p = p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* not installed */ }
  for (const c of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    if (fs.existsSync(c)) return c;
  }
  return 'ffmpeg';
}

function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 2; i < 1000; i++) {
    const c = path.join(dir, `${name} (${i})${ext}`);
    if (!fs.existsSync(c)) return c;
  }
  return path.join(dir, `${name}-${Date.now()}${ext}`);
}

function withExt(p, ext) {
  const { dir, name } = path.parse(p);
  return path.join(dir, `${name}.${ext}`);
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

const MUX_INCOMPATIBLE = /not currently supported in container|Could not find tag for codec|Could not write header|codec not currently supported|not supported by the bitstream filter/i;
const FFMPEG_FATAL = /Error muxing a packet|Error submitting a packet|Conversion failed|Invalid data found when processing input/i;

class HlsRecorder extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.url            HLS playlist URL (.m3u8)
   * @param {string} o.outputPath     Where to save (extension is replaced to match the format)
   * @param {'mp4'|'ts'} [o.format]   Preferred container (default mp4, auto-falls back to ts)
   * @param {number} [o.maxRetries]   Reconnect attempts in a row before giving up (default 5)
   * @param {number} [o.idleTimeoutMs] No new media for this long -> check whether the stream ended (default 45s)
   * @param {string} [o.ffmpegPath]
   */
  constructor(o) {
    super();
    this.url = String(o.url || '').trim();
    this.format = o.format === 'ts' ? 'ts' : 'mp4';
    this.requestedPath = o.outputPath;
    this.maxRetries = o.maxRetries ?? 5;
    this.idleTimeoutMs = o.idleTimeoutMs ?? 45000;
    this.ffmpegPath = o.ffmpegPath || resolveFfmpeg();

    this.state = 'idle';
    this.message = '';
    this.parts = [];          // { path, format }
    this.proc = null;
    this.userStopped = false;
    this.startedAt = 0;
    this.mediaSecondsDone = 0; // media seconds in finished parts
    this.partMediaUs = 0;
    this.lastProgressAt = 0;
    this.retries = 0;          // consecutive retries
    this.totalReconnects = 0;
    this._wake = null;
    this._ticker = null;
  }

  get outputPath() { return this.finalPath; }

  _set(state, message) {
    this.state = state;
    if (message !== undefined) this.message = message;
    this._emitStatus();
  }

  _bytes() {
    return this.parts.reduce((n, p) => n + fileSize(p.path), 0);
  }

  _emitStatus() {
    this.emit('status', {
      state: this.state,
      message: this.message,
      elapsedMs: this.startedAt ? Date.now() - this.startedAt : 0,
      mediaSeconds: this.mediaSecondsDone + this.partMediaUs / 1e6,
      bytes: this._bytes(),
      format: this.format,
      outputPath: this.finalPath,
      reconnects: this.totalReconnects,
    });
  }

  _log(line) { this.emit('log', line); }

  // FFmpeg can repeat the same warning thousands of times (e.g. "Invalid timestamps").
  // Show each kind a few times, then hide the repeats.
  _ffmpegLog(line) {
    const key = line.replace(/@ [0-9a-fx]+/gi, '').replace(/[0-9.]+/g, '#');
    this._seen = this._seen || new Map();
    const n = (this._seen.get(key) || 0) + 1;
    this._seen.set(key, n);
    if (n <= 3) this._log(line);
    else if (n === 4) this._log('(further repeats of the message above are hidden)');
  }

  _fail(message) {
    this._set('failed', message);
    this.emit('failed', message);
  }

  /** Start recording. Resolves when recording is completely finished (done/failed/stopped). */
  async start() {
    if (this.state !== 'idle') throw new Error('Recorder already started');
    const v = validateUrl(this.url);
    if (!v.ok) { this._fail(v.message); return this._result(); }
    if (!this.requestedPath) { this._fail('Choose where to save the recording.'); return this._result(); }
    const dir = path.dirname(this.requestedPath);
    if (!fs.existsSync(dir)) { this._fail(`The folder does not exist: ${dir}`); return this._result(); }

    this.finalPath = uniquePath(withExt(this.requestedPath, this.format));
    this._set('checking', 'Checking the link…');
    const probe = await probePlaylist(this.url);
    if (this.userStopped) { this._set('stopped', 'Cancelled.'); return this._result(); }
    if (!probe.ok) { this._fail(probe.message); return this._result(); }
    this._log(`Playlist OK: ${probe.isMaster ? `multi-quality playlist, recording best quality (${probe.selection.label})` : 'single-quality playlist'}, ${probe.live ? 'LIVE' : 'on-demand (VOD)'}${probe.selection.audioUrl ? ', separate audio track' : ''}`);
    this.selection = probe.selection;
    this.isLive = probe.live;

    this.startedAt = Date.now();
    this._ticker = setInterval(() => this._tick(), 1000);
    try {
      await this._loop();
    } finally {
      clearInterval(this._ticker);
      this._ticker = null;
    }
    return this._result();
  }

  _result() {
    return { state: this.state, message: this.message, outputPath: this.finalPath, bytes: fileSize(this.finalPath) };
  }

  /** Stop recording and finish the file cleanly. */
  stop() {
    if (this.userStopped) return;
    this.userStopped = true;
    if (this.state === 'recording' || this.state === 'reconnecting') this._set('finishing', 'Stopping…');
    if (this.proc) this._stopProcess(this.proc);
    if (this._wake) this._wake();
  }

  _stopProcess(proc) {
    // 'q' is FFmpeg's own clean shutdown. If it is stuck waiting on the network, follow up with a signal.
    const t0 = Date.now();
    try { proc.stdin.write('q'); } catch { /* closed */ }
    proc.once('exit', () => this._log(`FFmpeg stopped after ${((Date.now() - t0) / 1000).toFixed(1)}s`));
    const t1 = setTimeout(() => { try { proc.kill('SIGINT'); } catch { /* gone */ } }, 3000);
    const t2 = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 8000);
    proc.once('exit', () => { clearTimeout(t1); clearTimeout(t2); });
  }

  _tick() {
    if (this.state === 'recording' && this.proc && !this._idleKill &&
        Date.now() - this.lastProgressAt > this.idleTimeoutMs) {
      this._idleKill = true;
      this._log(`No new video for ${Math.round(this.idleTimeoutMs / 1000)}s — checking the stream…`);
      this._stopProcess(this.proc);
    }
    this._emitStatus();
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done() { clearTimeout(t); resolve(); }
      this._wake = () => { this._wake = null; done(); };
    });
  }

  _ffmpegArgs(partPath) {
    const sel = this.selection || { videoUrl: this.url, audioUrl: null };
    const inputOpts = [
      '-user_agent', USER_AGENT,
      '-rw_timeout', '15000000',               // 15 s socket timeout (microseconds)
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '4',
      '-seg_max_retry', '3',                   // retry a failed segment download a few times
    ];
    const input = ['-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1', ...inputOpts, '-i', sel.videoUrl];
    if (sel.audioUrl) input.push(...inputOpts, '-i', sel.audioUrl, '-map', '0:v:0?', '-map', '1:a:0');
    input.push(
      '-sn', '-dn',                            // skip subtitle/ID3-data tracks (MP4 can't take them as-is)
      '-c', 'copy',                            // no re-encoding: exact copy of the stream, low CPU
    );
    const out = this.format === 'mp4'
      // aac_adtstoasc: HLS carries AAC in ADTS form; MP4 needs it converted (lossless).
      ? ['-bsf:a', 'aac_adtstoasc', '-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov+default_base_moof']
      : ['-f', 'mpegts'];
    return [...input, ...out, '-y', partPath];
  }

  _runPart() {
    const n = this.parts.length + 1;
    const partPath = withExt(this.finalPath, `part${n}.${this.format}`);
    const part = { path: partPath, format: this.format };
    this.parts.push(part);
    this.partMediaUs = 0;
    this.lastProgressAt = Date.now();
    this._idleKill = false;

    return new Promise((resolve) => {
      const args = this._ffmpegArgs(partPath);
      this._log(`Starting FFmpeg (part ${n}, ${this.format.toUpperCase()})`);
      let proc;
      try {
        proc = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (err) {
        resolve({ spawnError: err, part, stderr: '' });
        return;
      }
      this.proc = proc;
      let stderr = '';
      let outBuf = '';
      proc.stdout.on('data', (d) => {
        outBuf += d.toString();
        const lines = outBuf.split('\n');
        outBuf = lines.pop();
        for (const line of lines) {
          const [k, val] = line.trim().split('=');
          if (k === 'out_time_us' || k === 'out_time_ms') {
            const us = Number(val);
            if (Number.isFinite(us) && us > this.partMediaUs) {
              this.partMediaUs = us;
              this.lastProgressAt = Date.now();
              if (this.state === 'reconnecting' || this.state === 'checking') this._set('recording', this.totalReconnects ? 'Recording (reconnected)' : 'Recording');
            }
          }
        }
      });
      proc.stderr.on('data', (d) => {
        const s = d.toString();
        stderr = (stderr + s).slice(-8000);
        for (const l of s.split(/\r?\n/)) if (l.trim()) this._ffmpegLog(l.trim());
      });
      proc.on('error', (err) => { this.proc = null; resolve({ spawnError: err, part, stderr }); });
      proc.on('close', (code, signal) => {
        this.proc = null;
        resolve({ code, signal, part, stderr, idle: this._idleKill, mediaUs: this.partMediaUs });
      });
      if (this.userStopped) this._stopProcess(proc);
      else if (this.state === 'reconnecting') this._set('reconnecting', 'Reconnecting…');
      else this._set('recording', 'Recording');
    });
  }

  async _loop() {
    let endReason = null;
    for (;;) {
      const r = await this._runPart();
      this.mediaSecondsDone += (r.mediaUs || 0) / 1e6;
      this.partMediaUs = 0;
      const partBytes = fileSize(r.part.path);

      if (r.spawnError) {
        this._fail(r.spawnError.code === 'ENOENT'
          ? `FFmpeg was not found (${this.ffmpegPath}). Run "npm install", or install it with "brew install ffmpeg".`
          : `Could not start FFmpeg: ${r.spawnError.message}`);
        break;
      }
      if (this.userStopped) { endReason = 'Recording stopped.'; break; }

      // On-demand (VOD) stream read to the end. (For a live stream, FFmpeg also exits "successfully"
      // when it loses the playlist, so live streams are always double-checked below.)
      if (!r.idle && r.code === 0 && !this.isLive) {
        endReason = 'Finished — the whole stream was recorded.';
        break;
      }

      // MP4 can't hold some codecs (e.g. some audio formats). Fall back to MPEG-TS, which takes anything HLS carries.
      if (this.format === 'mp4' && (r.mediaUs || 0) === 0 && MUX_INCOMPATIBLE.test(r.stderr)) {
        this._log('This stream cannot be stored as MP4 — switching to MPEG-TS (.ts).');
        this.parts.pop();
        try { fs.unlinkSync(r.part.path); } catch { /* none */ }
        this.format = 'ts';
        this.finalPath = uniquePath(withExt(this.finalPath, 'ts'));
        this.emit('notice', 'This stream cannot be saved as MP4, so it is being saved as MPEG-TS (.ts) instead.');
        continue;
      }

      // Something interrupted FFmpeg. Look at the playlist to decide: ended, forbidden, or a transient drop?
      const probe = await probePlaylist(this.url);
      if (probe.ok) this.selection = probe.selection;
      if (this.userStopped) { endReason = 'Recording stopped.'; break; }
      const recordedSomething = this.mediaSecondsDone > 0 || partBytes > 0;

      if (!r.idle && FFMPEG_FATAL.test(r.stderr) && probe.ok) {
        const last = r.stderr.trim().split(/\r?\n/).filter((l) => /error|invalid|failed/i.test(l)).pop() || `exit code ${r.code}`;
        this._fail(`FFmpeg stopped with an error: ${last.replace(/^\[[^\]]*\]\s*/, '')}` + (recordedSomething ? ' What was recorded so far is saved.' : ''));
        break;
      }
      if (probe.ok && probe.endlist) { endReason = 'The live stream ended.'; break; }
      if (!probe.ok && probe.kind === 'http' && (probe.status === 404 || probe.status === 410) && recordedSomething) {
        endReason = 'The stream ended (the server removed the playlist).'; break;
      }
      if (!probe.ok && probe.kind === 'http' && probe.status < 500) {
        this._fail(recordedSomething ? `${probe.message} Recording stopped; what was recorded so far is saved.` : probe.message);
        break;
      }

      if (probe.ok) {
        // Playlist still reachable, but FFmpeg stopped (or no new video arrived). Is the playlist still moving?
        // A frozen playlist means the broadcaster stopped sending, so don't reconnect forever.
        const wait = Math.max(10, 2 * (probe.targetDuration || 4)) * 1000;
        this._set('reconnecting', 'No new video — checking whether the broadcast has ended…');
        await this._sleep(wait);
        if (this.userStopped) { endReason = 'Recording stopped.'; break; }
        const again = await probePlaylist(this.url);
        if (again.ok && (again.endlist || again.fingerprint === probe.fingerprint)) {
          endReason = 'The broadcast stopped sending video, so recording ended.'; break;
        }
      }

      if (probe.ok && !r.idle && (r.mediaUs || 0) === 0 && !this.mediaSecondsDone && this.parts.length === 1) {
        // Playlist is fine but FFmpeg could not record even one second: not a network problem.
        const last = r.stderr.trim().split(/\r?\n/).filter(Boolean).pop() || `exit code ${r.code}`;
        this._fail(`FFmpeg could not record this stream: ${last}`);
        break;
      }

      // Transient: retry. A part that recorded a good while resets the counter.
      if ((r.mediaUs || 0) / 1e6 >= 20) this.retries = 0;
      this.retries += 1;
      if (this.retries > this.maxRetries) {
        this._fail(`Lost the connection to the stream and could not reconnect after ${this.maxRetries} tries. ${probe.ok ? '' : probe.message}`.trim() +
          (recordedSomething ? ' What was recorded so far is saved.' : ''));
        break;
      }
      const delay = Math.min(2000 * this.retries, 10000);
      this.totalReconnects += 1;
      this._set('reconnecting', `Connection dropped — reconnecting in ${Math.round(delay / 1000)}s (try ${this.retries} of ${this.maxRetries})…`);
      this._log(this.message + (probe.ok ? '' : ` [${probe.message}]`));
      await this._sleep(delay);
      if (this.userStopped) { endReason = 'Recording stopped.'; break; }
    }

    const failed = this.state === 'failed';
    const failMessage = this.message;
    await this._finalize();
    if (failed) {
      this.message = failMessage;
      this.state = 'failed';
      this._emitStatus();
    } else if (this.state !== 'failed') {
      this._set('done', endReason || 'Done.');
      this.emit('done', this._result());
    }
  }

  async _finalize() {
    const good = this.parts.filter((p) => fileSize(p.path) > 0);
    for (const p of this.parts) if (!good.includes(p)) { try { fs.unlinkSync(p.path); } catch { /* none */ } }
    this.parts = good;
    if (!good.length) {
      if (this.state !== 'failed') this._fail('Nothing was recorded.');
      return;
    }
    const prev = this.state;
    if (prev !== 'failed') this._set('finishing', 'Saving the file…');

    // All parts share one format (a fallback only happens before anything is recorded).
    const fmt = good[good.length - 1].format;
    if (good.length === 1 && fmt === 'ts') {
      fs.renameSync(good[0].path, this.finalPath);
      this.parts = [{ path: this.finalPath, format: fmt }];
      return;
    }

    const listPath = withExt(this.finalPath, 'parts.txt');
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (good.length === 1) {
      args.push('-i', good[0].path);
    } else {
      fs.writeFileSync(listPath, good.map((p) => `file '${p.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');
      args.push('-f', 'concat', '-safe', '0', '-i', listPath);
    }
    args.push('-map', '0', '-c', 'copy');
    args.push(...(fmt === 'mp4' ? ['-f', 'mp4', '-movflags', '+faststart'] : ['-f', 'mpegts']));
    args.push(this.finalPath);

    const { code, stderr } = await new Promise((resolve) => {
      let err = '';
      const p = spawn(this.ffmpegPath, args, { windowsHide: true });
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => resolve({ code: -1, stderr: e.message }));
      p.on('exit', (c) => resolve({ code: c, stderr: err }));
    });
    try { fs.unlinkSync(listPath); } catch { /* none */ }

    if (code === 0 && fileSize(this.finalPath) > 0) {
      for (const p of good) { try { fs.unlinkSync(p.path); } catch { /* none */ } }
      this.parts = [{ path: this.finalPath, format: fmt }];
    } else {
      // Keep the raw parts — they are playable on their own.
      this._log(`Could not join the recording into one file: ${stderr.trim()}`);
      if (good.length === 1) {
        try { fs.unlinkSync(this.finalPath); } catch { /* none */ }
        fs.renameSync(good[0].path, this.finalPath);
        this.parts = [{ path: this.finalPath, format: fmt }];
      } else {
        this.emit('notice', `The recording was saved as ${good.length} separate files next to ${path.basename(this.finalPath)}.`);
        this.finalPath = good[0].path;
      }
    }
  }
}

module.exports = { HlsRecorder, resolveFfmpeg };
