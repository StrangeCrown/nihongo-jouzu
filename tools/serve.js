/* Tiny static file server for the test fixtures (no dependencies).
 *   node tools/serve.js [port] [dir]
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = +(process.argv[2] || 8899);
const root = path.resolve(process.argv[3] || path.join(__dirname, '..', 'test', 'fixtures'));

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

http
  .createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
    let file = path.join(root, rel || 'index.html');
    if (!file.startsWith(root)) return res.writeHead(403).end('forbidden');
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file)) return res.writeHead(404).end('not found');

    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  })
  .listen(port, '127.0.0.1', () => console.log(`fixtures on http://127.0.0.1:${port}`));
