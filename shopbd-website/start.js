// Small supervisor for the shop.
// Workspace snapshots sometimes arrive without node_modules (generated folders
// are excluded) and a half-copied vendor/ tree breaks requires. So the deps
// travel as ONE archive, deps.tgz, and get unpacked into /tmp on boot where a
// 10,000-file snapshot cap cannot truncate them.
//
//   node start.js      (or: npm start)
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ARCHIVE = path.join(__dirname, 'deps.tgz');
const UNPACK_DIR = path.join('/tmp', 'shopbd-deps');
const UNPACKED = path.join(UNPACK_DIR, 'node_modules');

function moduleTreeReady(dir) {
  return fs.existsSync(path.join(dir, 'express', 'package.json'))
    && fs.existsSync(path.join(dir, 'express-rate-limit', 'dist', 'index.cjs'));
}

function unpackDeps() {
  if (moduleTreeReady(path.join(__dirname, 'node_modules'))) {
    return path.join(__dirname, 'node_modules');
  }
  if (moduleTreeReady(UNPACKED)) {
    console.log('[start] using deps already unpacked in /tmp');
    return UNPACKED;
  }
  if (!fs.existsSync(ARCHIVE)) {
    console.warn('[start] deps.tgz missing - assuming node_modules is complete');
    return path.join(__dirname, 'node_modules');
  }
  try {
    console.log('[start] unpacking deps.tgz into /tmp (one-time, ~11 MB)...');
    fs.rmSync(UNPACK_DIR, { recursive: true, force: true });
    fs.mkdirSync(UNPACK_DIR, { recursive: true });
    const { execFileSync } = require('child_process');
    execFileSync('tar', ['-xzf', ARCHIVE, '-C', UNPACK_DIR], { stdio: 'inherit' });
    if (moduleTreeReady(UNPACKED)) {
      console.log('[start] deps ready');
      return UNPACKED;
    }
    console.warn('[start] archive unpacked but is incomplete');
  } catch (err) {
    console.warn('[start] could not unpack deps.tgz:', err.message);
  }
  return path.join(__dirname, 'node_modules');
}

const modulesDir = unpackDeps();
process.env.NODE_PATH = [process.env.NODE_PATH || '', modulesDir].filter(Boolean).join(path.delimiter);
require('module').Module._initPaths();

// ------------------------------------------------------------------
// keep the server alive
// ------------------------------------------------------------------
let restarts = 0;
let child = null;
let stopping = false;

function boot() {
  child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, NODE_PATH: process.env.NODE_PATH },
    stdio: 'inherit',
  });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    restarts += 1;
    const delay = Math.min(1000 * restarts, 8000);
    console.error(`[start] server exited (${signal || code}) - restart #${restarts} in ${delay}ms`);
    setTimeout(boot, delay);
  });
  child.on('error', (err) => console.error('[start] could not launch server.js:', err.message));
}

function shutdown() {
  stopping = true;
  if (child) child.kill('SIGTERM');
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log('[start] ShopBD supervisor up');
boot();
