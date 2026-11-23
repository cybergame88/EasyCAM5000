#!/usr/bin/env node
/**
 * Zero-dependency local HTTP server for EasyCAM5000 (source or dist/).
 * Usage: node scripts/dev-server.js [--root .] [--port 5500]
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const ROOT_DIR = path.resolve(process.cwd(), getArg('--root', '.'));
const PORT = parseInt(getArg('--port', '5500'), 10) || 5500;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

function resolveFile(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const safePath = path.normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  let target = path.join(ROOT_DIR, safePath);

  if (!target.startsWith(ROOT_DIR)) return null;

  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'index.html');
  } else if (!fs.existsSync(target) && !path.extname(target)) {
    const htmlCandidate = target + '.html';
    if (fs.existsSync(htmlCandidate)) target = htmlCandidate;
  }

  if (fs.existsSync(target) && fs.statSync(target).isFile()) return target;
  return null;
}

const server = http.createServer((req, res) => {
  const filePath = resolveFile(req.url || '/');
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  res.writeHead(200, {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Cache-Control': 'no-cache',
  });

  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\nEasyCAM5000 server running at http://localhost:${PORT}`);
  console.log(`Serving directory: ${ROOT_DIR}`);
  console.log(`- Landing:        http://localhost:${PORT}/`);
  console.log(`- EasyTrace5000:  http://localhost:${PORT}/easytrace5000/`);
  console.log(`- EasyShape5000:  http://localhost:${PORT}/easyshape5000/\n`);
});
