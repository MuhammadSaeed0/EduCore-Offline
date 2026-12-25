#!/usr/bin/env node
// The activation codes window, for the seller: Activation-Codes.cmd starts it. It is a small page
// over the same code as license.mjs, opened in Chrome or Edge as an app window.
//
// Only this computer can reach it: it listens on 127.0.0.1 on a random port, answers only to its
// own address (no other site can point at it), and every request carries a secret made at start.
// It stops a few seconds after its window closes, or when the window has been silent too long.
//
//   node scripts/license-gui.mjs            start and open the window
//   node scripts/license-gui.mjs --no-open  start only; the address is printed as {"url": "…"}
//
// EDUCORE_CODES_NO_OPEN=1 is the same as --no-open; EDUCORE_CODES_IDLE_MS changes how long a
// silent window keeps it running (for tests). Key and log paths are as in license-core.mjs.

import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  LicenseError,
  hasKey,
  issueCode,
  keyPath,
  localDate,
  logPath,
  readCode,
  readLog,
  root,
} from './license-core.mjs';

const token = randomBytes(24).toString('hex');
const nonce = randomBytes(16).toString('base64');
const scripts = join(root, 'scripts');
const fonts = join(root, 'public', 'fonts');
const noOpen = process.argv.includes('--no-open') || !!process.env.EDUCORE_CODES_NO_OPEN;
// A hidden or minimised window may run its timers only once a minute: allow for a few misses.
const idleMs = Number(process.env.EDUCORE_CODES_IDLE_MS) || 150_000;
const closeAfterByeMs = 4_000;

const page = readFileSync(join(scripts, 'license-gui.html'), 'utf8').replace(
  /<(script|style)\b/g,
  `<$1 nonce="${nonce}"`,
);
const shared = readFileSync(join(scripts, 'license-shared.mjs'), 'utf8');

let host = '';
let origin = '';
let lastHeard = Date.now();
let byeTimer = null;

const securityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...securityHeaders, ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function sameSecret(given) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('bad_json'));
      }
    });
    req.on('error', reject);
  });
}

/** The window is still there: put off stopping. */
function heard() {
  lastHeard = Date.now();
  if (byeTimer) {
    clearTimeout(byeTimer);
    byeTimer = null;
  }
}

function stop() {
  server.close();
  process.exit(0);
}

async function handle(req, res) {
  // Only this address: a page on another site that points a made-up name at 127.0.0.1 is refused.
  if (req.headers.host !== host) {
    return send(res, 403, { error: 'forbidden' });
  }
  const url = new URL(req.url ?? '/', origin);

  if (req.method === 'GET' && url.pathname === '/') {
    return send(res, 200, page, 'text/html; charset=utf-8', {
      'Content-Security-Policy': [
        "default-src 'none'",
        `script-src 'nonce-${nonce}' 'self'`,
        `style-src 'nonce-${nonce}'`,
        "font-src 'self'",
        "connect-src 'self'",
        "img-src 'self' data:",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
    });
  }
  if (req.method === 'GET' && url.pathname === '/shared.mjs') {
    return send(res, 200, shared, 'text/javascript; charset=utf-8');
  }
  const font = /^\/fonts\/([a-z0-9-]+\.woff2)$/.exec(url.pathname);
  if (req.method === 'GET' && font && existsSync(join(fonts, font[1]))) {
    return send(res, 200, readFileSync(join(fonts, font[1])), 'font/woff2');
  }

  if (!url.pathname.startsWith('/api/')) {
    return send(res, 404, { error: 'not_found' });
  }
  // The window's goodbye comes from sendBeacon, which cannot set headers: its secret is in the address.
  if (req.method === 'POST' && url.pathname === '/api/bye') {
    if (!sameSecret(url.searchParams.get('t'))) {
      return send(res, 403, { error: 'forbidden' });
    }
    byeTimer ??= setTimeout(stop, closeAfterByeMs);
    return send(res, 204, '');
  }
  if (!sameSecret(req.headers['x-codes-token'])) {
    return send(res, 403, { error: 'forbidden' });
  }
  if (req.method === 'POST' && req.headers.origin && req.headers.origin !== origin) {
    return send(res, 403, { error: 'forbidden' });
  }
  heard();

  if (req.method === 'GET' && url.pathname === '/api/status') {
    return send(res, 200, { keyReady: hasKey(), keyPath, logPath, today: localDate() });
  }
  if (req.method === 'GET' && url.pathname === '/api/log') {
    const entries = readLog();
    return send(res, 200, { entries: entries.slice(0, 1000), total: entries.length });
  }
  if (req.method === 'POST' && url.pathname === '/api/ping') {
    return send(res, 204, '');
  }
  if (req.method === 'POST' && (url.pathname === '/api/issue' || url.pathname === '/api/check')) {
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return send(res, 415, { error: 'json_only' });
    }
    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      return send(res, 400, { error: error.message });
    }
    if (url.pathname === '/api/check') {
      return send(res, 200, { ...readCode(body.code), today: localDate() });
    }
    try {
      const { code, payload } = issueCode({
        name: body.name,
        device: body.device,
        expires: body.expires,
        note: body.note,
      });
      return send(res, 200, { code, payload });
    } catch (error) {
      if (error instanceof LicenseError) {
        return send(res, 400, { error: error.code });
      }
      console.error(error);
      return send(res, 500, { error: 'failed' });
    }
  }
  return send(res, 404, { error: 'not_found' });
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(error);
    if (!res.headersSent) {
      send(res, 500, { error: 'failed' });
    }
  });
});

/** Chrome, else Edge, as an app window with its own profile; else the default browser. */
function openWindow(url) {
  const local = process.env.LOCALAPPDATA ?? '';
  const programs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], local].filter(
    Boolean,
  );
  const browser = [
    ...programs.map((dir) => join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    ...programs.map((dir) => join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
  ].find((path) => existsSync(path));
  if (browser) {
    const profile = join(local || root, 'EduCore Codes', 'window');
    spawn(
      browser,
      [
        `--app=${url}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1100,900',
      ],
      { detached: true, stdio: 'ignore' },
    ).unref();
  } else if (process.platform === 'win32') {
    spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    console.error(`Open ${url} in a browser.`);
  }
}

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  host = `127.0.0.1:${port}`;
  origin = `http://${host}`;
  const url = `${origin}/?t=${token}`;
  console.log(JSON.stringify({ url }));
  console.error(`Activation codes window on ${origin}. Key: ${keyPath}. Log: ${logPath}.`);
  if (!noOpen) {
    openWindow(url);
  }
});

setInterval(() => {
  if (Date.now() - lastHeard > idleMs) {
    console.error('The window has been silent too long; stopping.');
    stop();
  }
}, 2_000).unref();

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
