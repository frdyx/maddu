// declared-checks-worker (v1.162.0) — runs ONE pattern check's regex over its
// files, off the main thread, so lib/declared-checks.mjs can stop a
// catastrophic pattern with worker.terminate() when its time is up. A
// synchronous RegExp cannot be interrupted any other way.
//
// workerData: { root, files: [rel], pattern, flags, mode: 'absent'|'present',
//               maxBytes, maxHits }
// posts:      { evaluated, skipped: [{ path, reason }], hits: [{ path, line,
//               text, hash }], missing: [path], tooManyHits }
//
// Text is compared with CRLF and lone CR turned into LF. 'absent' tests line
// by line (a hit has a line number and a stable ratchet hash); 'present' tests
// the whole file (so the m and s flags mean what they say).

import { parentPort, workerData } from 'node:worker_threads';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';

const { root, files, pattern, flags, mode, maxBytes, maxHits } = workerData;
const re = new RegExp(pattern, flags);
const SNIFF = 8192;
const rootReal = await realpath(root);

async function readText(rel) {
  const abs = join(root, rel);
  let st;
  try { st = await lstat(abs); } catch (err) { return { skip: `unreadable (${err.code || 'error'})` }; }
  if (!st.isFile()) return { skip: 'not a regular file' };
  // The file list was taken before the checks ran; a folder on the way may
  // have become a link since. Read only what still resolves inside the root,
  // and size-check the file actually opened.
  let real;
  try { real = await realpath(abs); } catch (err) { return { skip: `unreadable (${err.code || 'error'})` }; }
  const inRoot = relative(rootReal, real);
  if (inRoot === '..' || inRoot.startsWith(`..${sep}`) || isAbsolute(inRoot)) return { skip: 'resolves outside the repository' };
  let fh;
  try {
    fh = await open(real, 'r');
    const fst = await fh.stat();
    if (!fst.isFile()) return { skip: 'not a regular file' };
    // Re-resolve after opening and require the same file, still inside: a
    // folder swapped between realpath and open is caught here. What remains is
    // a swap-and-swap-back inside this window, which only a process already
    // running with the operator's own rights (a cmd check) could do, and that
    // process can read the file itself; the scanner adds no reach.
    let again;
    try { again = await realpath(abs); } catch { return { skip: 'changed while being read' }; }
    const againRel = relative(rootReal, again);
    if (againRel === '..' || againRel.startsWith(`..${sep}`) || isAbsolute(againRel)) return { skip: 'resolves outside the repository' };
    const ast = await lstat(again).catch(() => null);
    if (!ast || (fst.ino && ast.ino && (fst.ino !== ast.ino || fst.dev !== ast.dev))) return { skip: 'changed while being read' };
    if (fst.size > maxBytes) return { skip: `larger than ${Math.round(maxBytes / 1024)} KiB` };
    const buf = Buffer.alloc(fst.size);
    let off = 0;
    while (off < fst.size) {
      const { bytesRead } = await fh.read(buf, off, fst.size - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    const body = buf.subarray(0, off);
    if (body.subarray(0, SNIFF).includes(0)) return { skip: 'binary' };
    return { text: body.toString('utf8').replace(/\r\n?/g, '\n') };
  } catch (err) {
    return { skip: `unreadable (${err.code || 'error'})` };
  } finally {
    await fh?.close().catch(() => {});
  }
}

const out = { evaluated: 0, skipped: [], hits: [], missing: [], tooManyHits: false };
for (const rel of files) {
  const r = await readText(rel);
  if (r.skip) { out.skipped.push({ path: rel, reason: r.skip }); continue; }
  out.evaluated++;
  if (mode === 'present') {
    if (!re.test(r.text)) out.missing.push(rel);
    continue;
  }
  const lines = r.text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    if (out.hits.length >= maxHits) { out.tooManyHits = true; break; }
    const trimmed = lines[i].trim();
    out.hits.push({
      path: rel,
      line: i + 1,
      text: trimmed.length > 120 ? trimmed.slice(0, 119) + '…' : trimmed,
      hash: createHash('sha256').update(trimmed).digest('hex'),
    });
  }
  if (out.tooManyHits) break;
}
parentPort.postMessage(out);
