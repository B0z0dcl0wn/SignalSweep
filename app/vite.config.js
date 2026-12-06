// SPDX-License-Identifier: GPL-3.0-or-later
// Relative base so the built app works both at a GitHub Pages subpath
// (/SignalSweep/app/) and inside the Capacitor Android WebView.
import { execSync } from 'node:child_process';

// The version shown in Settings, substituted into index.html as %VITE_APP_VERSION%.
// A build sitting exactly on a release tag with a clean tree is that release;
// anything else (a bench build, a branch, uncommitted edits) is alpha.
export function appVersion() {
  const ref = process.env.GITHUB_REF_NAME || '';
  if (/^v\d+\.\d+\.\d+$/.test(ref)) return ref;              // CI tag build
  try {
    const d = execSync('git describe --tags --dirty', { encoding: 'utf8' }).trim();
    if (/^v\d+\.\d+\.\d+$/.test(d)) return d;
    return d.replace(/^(v\d+\.\d+\.\d+)-?/, '$1 alpha ');      // v0.13.1 alpha 3-gaaebcba-dirty
  } catch {
    return 'alpha ' + (process.env.GITHUB_SHA || '').slice(0, 7); // CI shallow clone, no tags
  }
}
process.env.VITE_APP_VERSION = appVersion();

export default { base: './' };
