const { fixtureLibrary } = require('./fixtures.cjs');
// Library catalogue, agent tools and inbox.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const backend = require('../dist/backend.cjs');
const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mylib-test-'));
fixtureLibrary(dataDirectory);
const handlers = {}, emitted = []; let tools, instructions;
const controller = new AbortController();
backend.activate({
  dataDirectory, signal: controller.signal,
  learning: { listSessions: () => [{ id: 'chat-1', title: 'Go concurrency' }] },
  events: { emit: topic => emitted.push(topic) },
  handle: (name, fn) => { handlers[name] = fn; },
  registerTools: c => { tools = c; }, registerInstructions: c => { instructions = c; },
});
const T = Object.fromEntries(tools.create({ chatId: 'chat-1', agent: 'teacher' }).map(t => [t.name, t]));
const run = async (name, input) => (await T[name].execute('id', input, controller.signal));
(async () => {
  let state = handlers.state();
  assert(state.exists, 'library folder found');
  console.log('subjects:', state.subjects.map(s => `${s.name} (${s.items.length} items, ${s.links.length} links)`).join(' | '));
  const all = state.subjects.flatMap(s => s.items);
  assert.strictEqual(new Set(all.map(i => i.key)).size, all.length, 'unique keys');
  console.log('no text copy:', all.filter(i => !i.hasText).map(i => i.title).join(' | '));
  const liberty = all.filter(i => /Patterns/.test(i.title));
  assert.strictEqual(liberty.length, 1, 'scan and fb2 merged'); assert(liberty[0].hasText); console.log('merged formats:', liberty[0].formats);

  let r = await run('library_find', {}); console.log('\n--- overview\n' + r.content[0].text);
  r = await run('library_find', { query: 'concurrency go' }); console.log('\n--- find\n' + r.content[0].text);
  const code = /\[([0-9a-f]{8})\] Concurrency in Go/.exec(r.content[0].text)[1];
  r = await run('library_read', { item: code, outline: true }); console.log('\n--- outline\n' + r.content[0].text.slice(0, 300));
  r = await run('library_read', { item: code, from: 20, to: 23 });
  console.log('\n--- read\n' + r.content[0].text.slice(0, 260).replace(/\n+/g, ' / '), '…', r.content[0].text.slice(-60).replace(/\n+/g, ' / '));
  assert(r.content[0].text.length < 30000, 'capped'); assert(r.details.to >= 20);
  const reached = r.details.to;
  r = await run('library_read', { item: code }); assert.strictEqual(r.details.from, reached + 1, 'continues after last position');
  r = await run('library_search', { item: code, query: 'deadlock' }); console.log('\n--- search\n' + r.content[0].text.slice(0, 400));
  // Russian FB2-derived book: parts, not pages
  r = await run('library_find', { query: 'капитализм' }); const ru = /\[([0-9a-f]{8})\]/.exec(r.content[0].text)[1];
  r = await run('library_read', { item: ru, from: 3, to: 3 }); assert.strictEqual(r.details.unit, 'part'); console.log('\n--- ru part\n' + r.content[0].text.slice(0, 200).replace(/\n+/g, ' / '));
  // scan
  r = await run('library_find', { query: 'Scanned Notes' }); console.log('\n--- scan find\n' + r.content[0].text);
  r = await run('library_read', { item: /\[([0-9a-f]{8})\]/.exec(r.content[0].text)[1] }); console.log(r.content[0].text);
  // inbox
  const q = handlers['inbox-add']({ text: 'why do prices rise when money is printed?' }); assert.strictEqual(q.kind, 'question');
  const v = handlers['inbox-add']({ text: 'NPC schedules talk https://www.youtube.com/watch?v=abc123' }); assert.strictEqual(v.kind, 'video'); assert.strictEqual(v.title, 'NPC schedules talk');
  const f = handlers['inbox-add']({ text: path.join(dataDirectory, 'settings.json') }); assert.strictEqual(f.kind, 'file');
  assert.throws(() => handlers['inbox-add']({ text: 'why do prices rise when money is printed?' }), /already/);
  assert.throws(() => handlers['inbox-add']({ text: path.join(dataDirectory, 'missing.pdf') }), /No file/);
  r = await run('library_find', { query: 'prices' }); console.log('\n--- inbox find\n' + r.content[0].text);
  r = await run('library_read', { item: q.id }); console.log(r.content[0].text);
  state = handlers.state();
  assert.strictEqual(state.inbox.find(e => e.id === q.id).status, 'started'); assert.strictEqual(state.inbox.find(e => e.id === q.id).chatId, 'chat-1');
  console.log('\ncontinue:', state.started.map(i => `${i.title}: ${i.progress.lessons} lesson, ${i.progress.unit || ''} ${i.progress.maxPos || ''}/${i.progress.total || ''}, chat=${i.progress.chatTitle}`).join(' | '));
  handlers['inbox-set']({ id: v.id, status: 'done' }); handlers['inbox-remove']({ id: f.id });
  assert.throws(() => handlers['settings-set']({ libraryDir: path.join(dataDirectory, 'missing') }), /No folder/);
  await assert.rejects(run('library_read', { item: 'zzzz' }), /No library item/);
  controller.abort(); await assert.rejects(run('library_find', {}), /cancelled/);
  console.log('emitted', emitted.length, 'instructions chars', instructions.text.length, '\nALL PASSED');
  fs.rmSync(dataDirectory, { recursive: true, force: true });
})().catch(e => { console.error('FAILED', e); process.exit(1); });
