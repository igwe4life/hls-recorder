'use strict';
// electron-builder "afterSign" hook (runs after the .app is assembled, before the .dmg/.zip are made).
// The app has no Apple Developer ID, so we give it an *ad-hoc* signature. Without any valid
// signature, Apple Silicon Macs refuse to run it ("is damaged and can't be opened").
// Ad-hoc signing does NOT get past Gatekeeper's "unidentified developer" warning - see README.
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // Sign the bundled FFmpeg first (it lives outside the places `--deep` looks).
  const unpacked = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) {
    for (const f of walk(unpacked)) {
      if (path.basename(f) === 'ffmpeg') {
        fs.chmodSync(f, 0o755);
        execFileSync('codesign', ['--force', '--sign', '-', f], { stdio: 'inherit' });
      }
    }
  }
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
  console.log(`  • ad-hoc signed ${app}`);
};
