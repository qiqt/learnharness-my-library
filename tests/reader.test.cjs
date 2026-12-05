const { fixtureLibrary, pageCount } = require('./fixtures.cjs');
// Reader operations and opening files. The external launcher is stubbed.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const childProcess = require('child_process');
const opened = [];
childProcess.spawn = (command, args) => { opened.push([command, ...args]); return { on() {}, unref() {} }; };
const backend = require('../dist/backend.cjs');
const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mylib-reader-test-'));
const books = fixtureLibrary(dataDirectory);
const handlers = {};
backend.activate({
  dataDirectory, signal: new AbortController().signal,
  learning: { listSessions: () => [{ id: 'chat-9', title: 'Lesson nine' }] },
  events: { emit() {} }, handle: (name, fn) => { handlers[name] = fn; }, registerTools() {}, registerInstructions() {},
});
const find = part => handlers.state().subjects.flatMap(s => s.items).find(i => i.title.includes(part));

const go = find('Concurrency in Go');
assert(go.canRead && go.canOpen);
let info = handlers['reader-open']({ key: go.key });
assert(info.pdf.size > 100 && info.text.unit === 'page' && info.text.total === pageCount, 'pdf and text info');

// Byte ranges: start of file is a PDF header, ranges are exact, the cap is enforced.
const head = Buffer.from(handlers['pdf-range']({ key: go.key, start: 0, length: 8 }).data, 'base64');
assert.strictEqual(head.toString('latin1').slice(0, 5), '%PDF-');
const whole = fs.readFileSync(path.join(books, 'Concurrency in Go.pdf'));
const mid = Buffer.from(handlers['pdf-range']({ key: go.key, start: 25, length: 100 }).data, 'base64');
assert(mid.equals(whole.subarray(25, 125)), 'range matches file bytes');
const tail = Buffer.from(handlers['pdf-range']({ key: go.key, start: whole.length - 10, length: 500 }).data, 'base64');
assert.strictEqual(tail.length, 10, 'short read at end of file');
assert.throws(() => handlers['pdf-range']({ key: go.key, start: 0, length: 5 * 1024 * 1024 }), /Invalid byte range/);
assert.throws(() => handlers['pdf-range']({ key: go.key, start: -1, length: 10 }), /Invalid byte range/);

// Text pages and neighbours.
const page = handlers['text-page']({ key: go.key, position: 24 });
assert(page.position === 24 && page.unit === 'page' && /Deadlock/.test(page.text) && page.previous === 23 && page.next === 25);

// Reading position is remembered and shown to the teacher's tools via state.
handlers['reader-position']({ key: go.key, position: 24, total: pageCount, unit: 'page' });
info = handlers['reader-open']({ key: go.key });
assert.strictEqual(info.readerPos, 24);
assert.strictEqual(find('Concurrency in Go').progress.readerPos, 24);
assert.throws(() => handlers['reader-position']({ key: go.key, position: 0, total: pageCount, unit: 'page' }), /Invalid reading position/);

// A lesson started from the Library is linked straight away.
handlers['lesson-started']({ key: go.key, chatId: 'chat-9' });
const linked = find('Concurrency in Go').progress;
assert(linked.lessons === 1 && linked.chatId === 'chat-9' && linked.chatTitle === 'Lesson nine' && linked.readerPos === 24);
assert.strictEqual(handlers['reader-open']({ key: go.key }).chatId, 'chat-9');
assert.throws(() => handlers['lesson-started']({ key: go.key, chatId: '../x' }), /Invalid lesson id/);

// Text-only book (FB2) and a scan (no text copy).
const fb2 = find('Капитализм');
info = handlers['reader-open']({ key: fb2.key });
assert(info.pdf === null && info.text.unit === 'part');
assert.throws(() => handlers['pdf-range']({ key: fb2.key, start: 0, length: 10 }), /no PDF/);
const scan = find('Scanned Notes');
info = handlers['reader-open']({ key: scan.key });
assert(info.pdf.size > 100 && info.text === null);

// Open file: the original goes to explorer.exe as one argument; a book with a scan PDF and an FB2 opens the PDF.
handlers.open({ key: go.key });
assert.deepStrictEqual(opened[0].slice(0, 1), [{ win32: 'explorer.exe', darwin: 'open' }[process.platform] || 'xdg-open']);
assert(opened[0][1].endsWith('Concurrency in Go.pdf') && opened[0].length === 2);
handlers.open({ key: find('Patterns').key });
assert(opened[1][1].endsWith('скан.pdf'), 'prefers the PDF when a book has several files');
// Links open as web addresses; questions cannot be opened.
const link = handlers.state().subjects.flatMap(s => s.links)[0];
handlers.open({ key: link.key });
assert(/^https?:\/\//.test(opened[2][1]));
const question = handlers['inbox-add']({ text: 'what is a monad?' });
assert.throws(() => handlers.open({ key: question.id }), /no file/);
const video = handlers['inbox-add']({ text: 'https://youtu.be/abc' });
handlers.open({ key: video.id });
assert.strictEqual(opened[3][1], 'https://youtu.be/abc');
assert.throws(() => handlers['reader-open']({ key: question.id }), /Only books/);
assert.throws(() => handlers.open({ key: 'nope' }), /No library item/);

fs.rmSync(dataDirectory, { recursive: true, force: true });
console.log('READER TESTS PASSED', opened.length, 'opens intercepted');
