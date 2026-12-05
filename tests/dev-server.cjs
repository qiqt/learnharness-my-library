const { fixtureLibrary } = require('./fixtures.cjs');
// Local stand-in for the LearnHarness host, for testing the frontend end to end in a browser.
// Serves the plugin at the same URLs the app uses and routes ctx.call to the real backend
// (throwaway data directory). Usage: node tests/dev-server.cjs [port]
// Set FAIL_CHATS=1 to make lesson creation fail (tests the copy-to-clipboard fallback).
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const dist = path.join(__dirname, '..', 'dist');
const backend = require(path.join(dist, 'backend.cjs'));
const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mylib-dev-'));
fixtureLibrary(dataDirectory);
const handlers = {}; let tools; const created = [];
backend.activate({ dataDirectory, signal: new AbortController().signal,
  learning: { listSessions: () => [{ id: 'c1', title: 'Go concurrency' }, ...created.map(id => ({ id, title: 'New lesson' }))] },
  events: { emit() {} }, handle: (n, f) => { handlers[n] = f; }, registerTools: c => { tools = c; }, registerInstructions() {} });
const seed = async () => {
  handlers['settings-set']({ autoExtract: false });
  const T = Object.fromEntries(tools.create({ chatId: 'c1', agent: 'teacher' }).map(t => [t.name, t]));
  const found = await T.library_find.execute('x', { query: 'concurrency go' });
  await T.library_read.execute('x', { item: /\[([0-9a-f]{8})\]/.exec(found.content[0].text)[1], from: 3, to: 8 });
  handlers['inbox-add']({ text: 'How NPC schedules work https://www.youtube.com/watch?v=CZvfuNfdc1M' });
  handlers['inbox-add']({ text: 'why do prices rise when money is printed?' });
};
const mime = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8' };
const page = fs.readFileSync(path.join(__dirname, 'dev-page.html'), 'utf8');
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (status, body, type = 'application/json') => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  try {
    if (url.pathname === '/') return send(200, page, mime['.html']);
    if (url.pathname.startsWith('/api/plugins/my-library/assets/')) {
      const rel = decodeURIComponent(url.pathname.slice('/api/plugins/my-library/assets/'.length));
      const segments = rel.split('/').filter(Boolean);
      const allowed = (segments.length === 1 && (rel === 'main.js' || rel === 'styles.css')) || (segments.length > 1 && segments[0] === 'assets');
      if (!allowed) return send(404, '{"error":"Plugin asset is not allowlisted"}');
      const file = path.join(dist, rel);
      if (!file.startsWith(dist) || !fs.existsSync(file)) return send(404, '{"error":"missing"}');
      return send(200, fs.readFileSync(file), mime[path.extname(file)] || 'application/octet-stream');
    }
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (url.pathname === '/api/plugins/my-library/call') {
      const { operation, input } = JSON.parse(raw);
      try { return send(200, JSON.stringify({ result: (await handlers[operation](input)) ?? null })); }
      catch (e) { return send(500, JSON.stringify({ error: e.message })); }
    }
    if (url.pathname === '/api/chats' && req.method === 'POST') {
      if (process.env.FAIL_CHATS) return send(403, '{"error":"refused"}');
      const id = 'new' + (created.length + 1); created.push(id);
      return send(200, JSON.stringify({ id, title: JSON.parse(raw).title.slice(0, 40) }));
    }
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const payload = JSON.parse(raw);
      return send(200, JSON.stringify({ ok: true, chatId: payload.chatId, images: (payload.input?.images || []).length }));
    }
    if (/^\/api\/chats\/[^/]+\/steer$/.test(url.pathname) && req.method === 'POST') {
      return send(200, JSON.stringify({ ok: true }));
    }
    if (url.pathname === '/api/plugins/flashcards/call' && req.method === 'POST') {
      const { operation } = JSON.parse(raw);
      if (operation === 'preflight-file') return send(200, JSON.stringify({ result: { id: 'pf-1', chunkCount: 1 } }));
      if (operation === 'start-generation') return send(200, JSON.stringify({ result: { ok: true } }));
      return send(200, JSON.stringify({ result: {} }));
    }
    send(404, '{"error":"unknown"}');
  } catch (e) { send(500, JSON.stringify({ error: e.message })); }
});
seed().then(() => server.listen(Number(process.argv[2]) || 0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port)));
process.on('exit', () => fs.rmSync(dataDirectory, { recursive: true, force: true }));
