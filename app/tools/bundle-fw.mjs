// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 B0z0dcl0wn and the SignalSweep contributors
// Put the signed board updates inside the Android app:
//   node app/tools/bundle-fw.mjs s3.ssu c5.ssu     (after `cap sync`, which wipes the folder)
// Android only, so the hosted app stays small and keeps using the flasher.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const out = new URL('../android/app/src/main/assets/public/fw/', import.meta.url);
const heads = process.argv.slice(2).map(p => {
  const b = readFileSync(p);
  if (b.length <= 152 || b.toString('latin1', 0, 4) !== 'SSU1') throw new Error(p + ' is not a board update');
  return { b, chip: { 1: 's3', 2: 'c5' }[b[4]], num: b.readUInt32LE(12), ver: b.toString('utf8', 48, 80).replace(/\0+$/, '') };
});
if (heads.map(h => h.chip).sort().join() !== 'c5,s3') throw new Error('need one s3 and one c5 file');
if (heads[0].num !== heads[1].num || heads[0].ver !== heads[1].ver) throw new Error('the two boards are on different versions');
mkdirSync(out, { recursive: true });
for (const h of heads) writeFileSync(new URL(h.chip + '.ssu', out), h.b);
writeFileSync(new URL('info.json', out), JSON.stringify({ ver: heads[0].ver, num: heads[0].num }));
console.log('bundled board updates:', heads[0].ver);
