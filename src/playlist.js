'use strict';
// Small, dependency-free HLS playlist checker.
// Used before recording (to give clear errors for bad links / 403 / 404 / network)
// and during recording (to tell a dropped connection from a stream that has ended).

const http = require('http');
const https = require('https');
const { URL } = require('url');

const USER_AGENT = 'HLS-Recorder/1.0';

function validateUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, message: 'Paste an HLS link (it usually ends in .m3u8).' };
  let u;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, message: 'That does not look like a valid link. Paste the full address, starting with http:// or https://.' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, message: `Only http:// and https:// links are supported (got ${u.protocol}). For RTMP, record the HLS output of the server instead.` };
  }
  return { ok: true, url: u.toString() };
}

// GET a URL as text, following redirects. Resolves { status, body, finalUrl } or rejects with a network error.
function fetchText(url, { timeoutMs = 10000, maxBytes = 2 * 1024 * 1024, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { headers: { 'User-Agent': USER_AGENT, Accept: '*/*' }, timeout: timeoutMs }, (res) => {
      const { statusCode, headers } = res;
      if (statusCode >= 300 && statusCode < 400 && headers.location && redirects > 0) {
        res.resume();
        const next = new URL(headers.location, u).toString();
        fetchText(next, { timeoutMs, maxBytes, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); resolve({ status: statusCode, body: Buffer.concat(chunks).toString('utf8'), finalUrl: u.toString(), truncated: true }); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: statusCode, body: Buffer.concat(chunks).toString('utf8'), finalUrl: u.toString() }));
      res.on('error', reject);
    });
    req.on('timeout', () => { const e = new Error('Timed out waiting for the server'); e.code = 'ETIMEDOUT'; req.destroy(e); });
    req.on('error', reject);
  });
}

function networkMessage(err) {
  switch (err && err.code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN': return 'Could not find the server. Check the link and your internet connection.';
    case 'ECONNREFUSED': return 'The server refused the connection (is the streaming server running?).';
    case 'ECONNRESET': return 'The connection was reset by the server or the network.';
    case 'ETIMEDOUT': return 'The server did not respond in time.';
    case 'ENETUNREACH':
    case 'EHOSTUNREACH': return 'The network is unreachable. Check your internet connection.';
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': return `The server's HTTPS certificate is not valid (${err.code}).`;
    default: return `Network error: ${(err && (err.code || err.message)) || 'unknown'}`;
  }
}

function httpMessage(status) {
  if (status === 401) return 'The server requires a login for this stream (HTTP 401).';
  if (status === 403) return 'The server refused access (HTTP 403). The link may be private, expired, or only allowed from the website it is embedded in.';
  if (status === 404) return 'Stream not found (HTTP 404). Check the link — or the broadcast has not started yet, or has already ended.';
  if (status === 410) return 'The stream is gone (HTTP 410). The broadcast has probably ended.';
  if (status >= 500) return `The streaming server had an error (HTTP ${status}). Try again in a moment.`;
  return `The server answered HTTP ${status}.`;
}

function parseAttrs(line) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(line.slice(line.indexOf(':') + 1)))) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

// From a master (multi-quality) playlist, pick the best video variant and its audio track.
// Giving FFmpeg one variant instead of the master avoids it downloading and probing every quality.
function pickVariant(body, baseUrl) {
  const lines = body.split(/\r?\n/).map((l) => l.trim());
  const variants = [];
  const audio = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(l);
      let uri = null;
      for (let j = i + 1; j < lines.length; j++) { if (lines[j] && !lines[j].startsWith('#')) { uri = lines[j]; break; } }
      if (uri) variants.push({ ...a, uri: new URL(uri, baseUrl).toString() });
    } else if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(l);
      if (a.TYPE === 'AUDIO') audio.push(a);
    }
  }
  if (!variants.length) return null;
  const hasVideo = (v) => v.RESOLUTION || /avc|hvc|hev|vp0|av01/i.test(v.CODECS || '');
  const pool = variants.some(hasVideo) ? variants.filter(hasVideo) : variants;
  pool.sort((a, b) => Number(b.BANDWIDTH || 0) - Number(a.BANDWIDTH || 0));
  const best = pool[0];
  let audioUrl = null;
  if (best.AUDIO) {
    const group = audio.filter((a) => a['GROUP-ID'] === best.AUDIO);
    const def = group.find((a) => a.DEFAULT === 'YES') || group[0];
    if (def && def.URI) audioUrl = new URL(def.URI, baseUrl).toString();
  }
  return { videoUrl: best.uri, audioUrl, label: best.RESOLUTION ? `${best.RESOLUTION}` : `${Math.round(Number(best.BANDWIDTH || 0) / 1000)} kbps` };
}

// Parse the bits of a playlist we care about.
function parsePlaylist(body, baseUrl) {
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
  const endlist = lines.includes('#EXT-X-ENDLIST');
  const seqLine = lines.find((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  const tdLine = lines.find((l) => l.startsWith('#EXT-X-TARGETDURATION:'));
  const uris = lines.filter((l) => !l.startsWith('#'));
  return {
    isMaster,
    endlist,
    mediaSequence: seqLine ? Number(seqLine.split(':')[1]) : 0,
    targetDuration: tdLine ? Number(tdLine.split(':')[1]) : null,
    firstUri: uris.length ? new URL(uris[0], baseUrl).toString() : null,
    lastUri: uris.length ? uris[uris.length - 1] : null,
    segmentCount: isMaster ? 0 : uris.length,
  };
}

// Check a playlist. Returns:
//  { ok: true, live, endlist, isMaster, fingerprint, targetDuration }
//  { ok: false, kind: 'badUrl' | 'http' | 'network' | 'notHls', status?, message }
async function probePlaylist(rawUrl, opts = {}) {
  const v = validateUrl(rawUrl);
  if (!v.ok) return { ok: false, kind: 'badUrl', message: v.message };
  let res;
  try {
    res = await fetchText(v.url, opts);
  } catch (err) {
    return { ok: false, kind: 'network', code: err.code, message: networkMessage(err) };
  }
  if (res.status >= 400) return { ok: false, kind: 'http', status: res.status, message: httpMessage(res.status) };
  if (!res.body.trimStart().startsWith('#EXTM3U')) {
    return { ok: false, kind: 'notHls', message: 'The link opened, but it is not an HLS playlist (no #EXTM3U header). Make sure you copied the .m3u8 link, not the web page.' };
  }
  const pl = parsePlaylist(res.body, res.finalUrl);
  let media = pl;
  let selection = { videoUrl: res.finalUrl, audioUrl: null, label: null };
  // For a master playlist, choose the best variant and look at it to learn whether the stream is live.
  if (pl.isMaster) {
    selection = pickVariant(res.body, res.finalUrl) || selection;
    try {
      const vr = await fetchText(selection.videoUrl, opts);
      if (vr.status >= 400) return { ok: false, kind: 'http', status: vr.status, message: httpMessage(vr.status) + ' (variant playlist)' };
      media = parsePlaylist(vr.body, vr.finalUrl);
    } catch (err) {
      return { ok: false, kind: 'network', code: err.code, message: networkMessage(err) };
    }
  }
  return {
    ok: true,
    isMaster: pl.isMaster,
    endlist: media.endlist,
    live: !media.endlist,
    targetDuration: media.targetDuration,
    fingerprint: `${media.mediaSequence}|${media.segmentCount}|${media.lastUri}`,
    selection,
  };
}

module.exports = { validateUrl, probePlaylist, pickVariant, fetchText, httpMessage, networkMessage, USER_AGENT };
