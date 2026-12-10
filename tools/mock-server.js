/* Minimal OpenAI-compatible mock for harness verification.
 * Logs every hit so a test run's traffic can be attributed to one endpoint.
 *   node tools/mock-server.js 8877
 */
const http = require('http');

const port = +(process.argv[2] || 8877);
let n = 0;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    n++;
    console.log(`[${new Date().toISOString()}] #${n} ${req.method} ${req.url}`);

    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-translate-8b' }] }));
      return;
    }

    if (req.url.endsWith('/chat/completions')) {
      let payload = {};
      try {
        payload = JSON.parse(body);
      } catch (e) {}

      const systemMsg = payload.messages?.find((m) => m.role === 'system')?.content || '';
      const target = (systemMsg.match(/into ([A-Za-z]+)/) || [])[1] || 'English';
      const PREFIX = { Japanese: 'モック', Chinese: '模拟', Korean: '모의', English: 'MOCK' }[target] || 'MOCK';
      const userMsg = payload.messages?.find((m) => m.role === 'user')?.content || '';
      const lines = (userMsg.match(/^\s*\d+\.\s*(.*)$/gm) || []).map((l) =>
        l.replace(/^\s*\d+\.\s*/, '')
      );
      // Return plain ASCII so consumers that check "output must not still be
      // CJK" see a valid translation.
      if (process.env.MOCK_DEBUG) {
        console.log(`  body=${body.length}B  segments=${lines.length}  max_tokens=${payload.max_tokens}`);
        console.log('  prompt-head:', JSON.stringify(userMsg.slice(0, 160)));
      }
      const content = lines
        .map(
          (t, i) =>
            `${i + 1}. ${PREFIX} ${i + 1}: ` +
            (t.replace(/[^\x20-\x7E]/g, '').trim() || 'translated')
        )
        .join('\n');

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }]
        })
      );
      return;
    }

    res.writeHead(404).end('{}');
  });
});

server.listen(port, '127.0.0.1', () => console.log('mock listening on', port));
