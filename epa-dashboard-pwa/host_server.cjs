// High-Performance Node.js Static Server (CommonJS)
// Goal: Host the PWA Dashboard on Port 80
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 80;
const DIST_DIR = path.join(__dirname, 'dist');

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.woff': 'application/font-woff',
  '.ttf': 'application/font-ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.otf': 'application/font-otf',
  '.wasm': 'application/wasm'
};

const server = http.createServer((req, res) => {
  let filePath = path.join(DIST_DIR, req.url === '/' ? 'index.html' : req.url);

  // SPA Routing: Redirect all unknown requests to index.html
  if (!fs.existsSync(filePath)) {
    filePath = path.join(DIST_DIR, 'index.html');
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (error, content) => {
    if (error) {
      if (error.code === 'ENOENT') {
        res.writeHead(404);
        res.end('404: Resource Not Found');
      } else {
        res.writeHead(500);
        res.end('500: Internal Server Error');
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'max-age=3600' });
      res.end(content, 'utf-8');
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\x1b[32m[+] Dashboard Server Active\x1b[0m`);
  console.log(`[!] Primary Entry: http://localhost:${PORT}`);
  console.log(`[!] Binding: ALL_INTERFACES (0.0.0.0)`);
  console.log(`[!] Serving Directory: ${DIST_DIR}`);
});
