#!/usr/bin/env node
// log-sink — S02.4 (rev-7 roadmap): the only writer of a worker's log file.
//
//   node log-sink.mjs <logPath> [maxBytes]
//
// spawnWorker starts this process first and hands its stdin pipe to the
// worker as the worker's stdout AND stderr, so nothing the worker prints
// reaches disk without passing through the secret redactor. It writes
// "ready\n" to its own stdout only AFTER the log file is open; spawnWorker
// waits for that (bounded) and refuses the launch without it. It is detached
// alongside a fire-and-forget worker, keeps running after the caller exits,
// and ends when every writer (the worker and any descendant holding the
// pipe) has closed it.
//
// What it does to the stream:
//   - decodes UTF-8 across chunk boundaries (a split multi-byte character is
//     never mangled; invalid bytes become U+FFFD);
//   - redacts whole lines only, so a secret split across writes, or a
//     `password: value` pair, is seen in one piece;
//   - tracks private-key blocks with one state machine across lines and
//     within a line (BEGIN mid-line, END followed by another BEGIN, several
//     blocks, unterminated to end of stream): every block is replaced by one
//     marker and its body is never written;
//   - a line longer than LINE_MAX is discarded WHOLE and replaced by one
//     marker. Any cut would split redaction context (a key/value pair, URL
//     userinfo, a BEGIN … PRIVATE KEY marker), so none of it is written.
//     Key-block state is still tracked over the intact discarded text, with
//     a carry so a marker straddling two chunks is still seen;
//   - stops writing after maxBytes (default 64 MiB) with one marker, but keeps
//     reading, so the worker never blocks or dies on a full pipe.
//
// Limit (documented): redaction is pattern-based (secret-scan). A secret in a
// shape it does not know is written as is. Stays standalone: imports
// secret-scan only (stdlib-pure).

import { openSync, writeSync, closeSync, fstatSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { redactText } from './secret-scan.mjs';

export const LOG_MAX_BYTES = 64 * 1024 * 1024;
export const LINE_MAX = 1024 * 1024;
const PEM_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const PEM_END = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const PEM_MARKER = '[REDACTED:private-key-block]';
// While discarding, key-block state is decided by the LAST complete marker
// seen; the carry is the text after that marker, so a marker split across
// chunks is completed on the next one. The carry is capped at CARRY_MAX, so a
// single marker longer than 64 KiB split across chunks is the only one not
// recognised (documented limit).
const CARRY_MAX = 65536;
const PEM_ANY = /-----(BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;

// Pure, testable core: feed(text) / end() return redacted text to write.
export function createRedactingSplitter({ lineMax = LINE_MAX } = {}) {
  let buf = '';
  let inPem = false;
  let discarding = false; // inside the dropped remainder of an over-long line
  let scanTail = '';      // carry for marker detection while discarding

  // One segment of a line (no newline): key-block state machine + redaction.
  // Returns the text to write for it (no trailing newline).
  function segment(s, emit = true) {
    let out = '';
    while (s.length) {
      if (inPem) {
        const m = PEM_END.exec(s);
        if (!m) return out;               // whole rest is key body
        inPem = false;
        s = s.slice(m.index + m[0].length);
        continue;
      }
      const m = PEM_BEGIN.exec(s);
      if (!m) { if (emit) out += redactText(s).text; return out; }
      if (emit) out += (m.index ? redactText(s.slice(0, m.index)).text : '') + PEM_MARKER;
      inPem = true;
      s = s.slice(m.index + m[0].length);
    }
    return out;
  }
  // State-only scan of discarded text (markers may straddle feeds).
  function scanDiscarded(s) {
    const t = scanTail + s;
    let last = null, m;
    PEM_ANY.lastIndex = 0;
    while ((m = PEM_ANY.exec(t))) last = m;
    if (last) {
      inPem = last[1] === 'BEGIN';
      scanTail = t.slice(last.index + last[0].length);
    } else {
      scanTail = t;
    }
    if (scanTail.length > CARRY_MAX) scanTail = scanTail.slice(-CARRY_MAX);
  }
  function line(l) {
    const wasPem = inPem;
    const o = segment(l);
    // A line entirely inside a key block writes nothing (not even a newline).
    if (wasPem && o === '') return '';
    return o + '\n';
  }

  return {
    feed(text) {
      let out = '';
      if (discarding) {
        const i = text.indexOf('\n');
        if (i < 0) { scanDiscarded(text); return ''; }
        scanDiscarded(text.slice(0, i));
        discarding = false; scanTail = '';
        text = text.slice(i + 1);
      }
      buf += text;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (l.length > lineMax) {
          // A complete over-long line is discarded whole too (S02.4 r3).
          out += `[maddu: line longer than ${lineMax} characters discarded]\n`;
          segment(l, false);
        } else {
          out += line(l);
        }
      }
      if (buf.length > lineMax) {
        // Over-long line: discard all of it (no cut can keep redaction
        // context whole); track key-block state over the intact text.
        out += `[maddu: line longer than ${lineMax} characters discarded]\n`;
        discarding = true; scanTail = '';
        scanDiscarded(buf);
        buf = '';
      }
      return out;
    },
    end() {
      if (discarding) { discarding = false; buf = ''; return ''; }
      const l = buf; buf = '';
      if (!l) return '';
      return line(l).replace(/\n$/, '');
    },
  };
}

function main() {
  const [, , logPath, maxArg] = process.argv;
  if (!logPath) { process.exitCode = 2; return; }
  const max = Number(maxArg) > 0 ? Number(maxArg) : LOG_MAX_BYTES;
  let fd;
  // On Windows a folder opens too; only a regular file is a usable log.
  try { fd = openSync(logPath, 'a'); if (!fstatSync(fd).isFile()) { closeSync(fd); throw new Error('not a file'); } } catch { process.exitCode = 3; return; }
  // Ready only once the log is open: spawnWorker refuses the launch without it.
  try { process.stdout.write('ready\n'); } catch {}
  const dec = new StringDecoder('utf8');
  const sp = createRedactingSplitter();
  let written = 0, capped = false;
  const write = (s) => {
    if (!s || capped) return;
    const b = Buffer.from(s, 'utf8');
    if (written + b.length > max) {
      // Cut on a line boundary inside the room left, never mid-line.
      const room = Math.max(0, max - written);
      const head = b.subarray(0, room);
      const nl = head.lastIndexOf(10);
      if (nl >= 0) writeSync(fd, head.subarray(0, nl + 1));
      writeSync(fd, `[maddu: log capped at ${max} bytes; further output discarded]\n`);
      capped = true;
      return;
    }
    writeSync(fd, b);
    written += b.length;
  };
  process.stdin.on('data', (chunk) => { try { write(sp.feed(dec.write(chunk))); } catch {} });
  process.stdin.on('end', () => {
    try { write(sp.feed(dec.end())); write(sp.end()); } catch {}
    try { closeSync(fd); } catch {}
  });
  process.stdin.on('error', () => { try { closeSync(fd); } catch {} });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
