#!/usr/bin/env node
// log-sink — S02.4 (rev-7 roadmap): the only writer of a worker's log file.
//
//   node log-sink.mjs <logPath> [maxBytes]
//
// spawnWorker starts this process first and hands its stdin pipe to the
// worker as the worker's stdout AND stderr, so nothing the worker prints
// reaches disk without passing through the secret redactor. It is detached
// alongside a fire-and-forget worker and keeps running after the caller
// exits; it ends when every writer (the worker and any descendant holding
// the pipe) has closed it.
//
// What it does to the stream, in order:
//   - decodes UTF-8 across chunk boundaries (a split multi-byte character is
//     never mangled; invalid bytes become U+FFFD);
//   - holds text until a line is complete, so a secret split across two
//     writes is seen whole;
//   - drops every private-key block (BEGIN … PRIVATE KEY to its END line)
//     and writes one marker instead, however many chunks or lines it spans;
//     an unterminated block is dropped to end of stream;
//   - passes each line through secret-scan's redactText;
//   - a line longer than LINE_FLUSH without a newline is flushed early, cut
//     after the last character that cannot be part of a token, so a token is
//     not split across two redaction calls;
//   - stops writing after maxBytes (default 64 MiB) with one marker, but keeps
//     reading so the worker never blocks or dies on a full pipe.
//
// Limits (documented, not hidden): redaction is pattern-based (secret-scan),
// so a secret in a shape it does not know is written as is; a token longer
// than LINE_FLUSH with no separator is redacted only if its shape matches on
// the part seen. Stays standalone: imports secret-scan only (stdlib-pure).

import { openSync, writeSync, closeSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { redactText } from './secret-scan.mjs';

export const LOG_MAX_BYTES = 64 * 1024 * 1024;
export const LINE_FLUSH = 64 * 1024;
const PEM_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const PEM_END = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const PEM_MARKER = '[REDACTED:private-key-block]';

// Pure, testable core: feed(text) / end() return redacted text to write.
export function createRedactingSplitter() {
  let buf = '';
  let inPem = false;
  const line = (l) => {
    if (inPem) {
      if (PEM_END.test(l)) {
        inPem = false;
        const after = l.slice(l.search(PEM_END)).replace(PEM_END, '');
        return after.trim() ? redactText(after).text + '\n' : '';
      }
      return '';
    }
    const b = l.search(PEM_BEGIN);
    if (b >= 0) {
      const before = l.slice(0, b);
      const rest = l.slice(b);
      const endAt = rest.search(PEM_END);
      if (endAt >= 0) {
        // Whole block on one line: let the redactor consume it.
        return redactText(l).text + '\n';
      }
      inPem = true;
      return (before ? redactText(before).text : '') + PEM_MARKER + '\n';
    }
    return redactText(l).text + '\n';
  };
  return {
    feed(text) {
      buf += text;
      let out = '';
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        out += line(l);
      }
      if (buf.length > LINE_FLUSH) {
        // Cut after the last separator so a token stays whole for next time.
        let cut = -1;
        for (let k = buf.length - 1; k >= 0; k--) { if (/[^A-Za-z0-9_\-+/=.:]/.test(buf[k])) { cut = k + 1; break; } }
        if (cut <= 0) cut = buf.length;
        const head = buf.slice(0, cut);
        buf = buf.slice(cut);
        out += inPem ? '' : redactText(head).text;
      }
      return out;
    },
    end() {
      const l = buf; buf = '';
      if (!l) return '';
      if (inPem) return '';
      return line(l).replace(/\n$/, '');
    },
  };
}

async function main() {
  const [, , logPath, maxArg] = process.argv;
  if (!logPath) { process.exitCode = 2; return; }
  const max = Number(maxArg) > 0 ? Number(maxArg) : LOG_MAX_BYTES;
  const fd = openSync(logPath, 'a');
  const dec = new StringDecoder('utf8');
  const sp = createRedactingSplitter();
  let written = 0, capped = false;
  const write = (s) => {
    if (!s || capped) return;
    const b = Buffer.from(s, 'utf8');
    if (written + b.length > max) {
      const room = Math.max(0, max - written);
      if (room) writeSync(fd, b.subarray(0, room));
      writeSync(fd, `\n[maddu: log capped at ${max} bytes; further output discarded]\n`);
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
