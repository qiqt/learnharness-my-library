const { fixtureLibrary, pageCount } = require('./fixtures.cjs');
// Ebook images, search, highlights, text extraction and speech settings.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const backend = require('../dist/backend.cjs');

(async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mylib-feat-test-'));
  const tempLib = fs.mkdtempSync(path.join(os.tmpdir(), 'mylib-extract-test-'));
  const books = fixtureLibrary(dataDirectory);
  const handlers = {};
  const controller = new AbortController();

  backend.activate({
    dataDirectory,
    signal: controller.signal,
    learning: { listSessions: () => [{ id: 'chat-42', title: 'Systems & Go' }] },
    events: { emit() {} },
    handle: (name, fn) => { handlers[name] = fn; },
    registerTools() {},
    registerInstructions() {},
  });

  const find = part => handlers.state().subjects.flatMap(s => s.items).find(i => i.title.includes(part));

  // 1. EPUB with pictures + TOC + search
  const music = find('Music Theory for Beginners');
  assert(music && music.canRead, 'EPUB readable');
  const epubInfo = handlers['reader-open']({ key: music.key });
  assert(epubInfo.ebook && epubInfo.ebook.format === 'epub', 'ebook metadata present');
  assert.equal(epubInfo.bookLanguage, 'en');
  assert(epubInfo.ebook.total === 10, 'EPUB has chapters');
  assert(epubInfo.ebook.outline.length === 10, 'EPUB has TOC');
  let foundImg = null;
  for (let p = 1; p <= Math.min(20, epubInfo.ebook.total) && !foundImg; p += 1) {
    const sec = handlers['ebook-section']({ key: music.key, position: p });
    const imgBlock = sec.blocks.find(b => b.type === 'image');
    if (imgBlock) foundImg = imgBlock;
  }
  assert(foundImg, 'found an image block in Music Theory EPUB');
  const imgData = handlers['ebook-image']({ key: music.key, ref: foundImg.ref });
  assert(imgData.mimeType.startsWith('image/') && Buffer.from(imgData.data, 'base64').length > 0, 'EPUB image decoded');

  const epubSearch = handlers['reader-search']({ key: music.key, query: 'chord', source: 'ebook' });
  assert(epubSearch.searchable && epubSearch.total > 5 && epubSearch.hits.length > 0, 'EPUB full-book search works');

  // 2. FB2 with pictures + TOC + search
  const cap = find('Капитализм');
  const fb2Info = handlers['reader-open']({ key: cap.key });
  assert(fb2Info.ebook && fb2Info.ebook.format === 'fb2' && fb2Info.ebook.outline.length === 8, 'FB2 metadata + TOC');
  assert.equal(fb2Info.bookLanguage, 'ru');
  const fb2Sec1 = handlers['ebook-section']({ key: cap.key, position: 1 });
  const fb2ImgBlock = fb2Sec1.blocks.find(b => b.type === 'image');
  assert(fb2ImgBlock, 'FB2 cover image block present');
  const fb2Img = handlers['ebook-image']({ key: cap.key, ref: fb2ImgBlock.ref });
  assert(fb2Img.mimeType.startsWith('image/') && fb2Img.data.length > 0, 'FB2 image served');
  const fb2Search = handlers['reader-search']({ key: cap.key, query: 'капитализм', source: 'ebook' });
  assert(fb2Search.total === 8, 'FB2 Cyrillic search works');

  // 3. PDF search + highlights & notes CRUD + lastOpened & scroll persistence
  const go = find('Concurrency in Go');
  assert.equal(handlers['reader-open']({ key: go.key }).bookLanguage, '');
  handlers['reader-language']({ key: go.key, language: 'fr' });
  handlers['reader-position']({ key: go.key, position: 1, total: pageCount, unit: 'page' });
  assert.equal(handlers['reader-open']({ key: go.key }).readingLanguage, 'fr');
  assert.equal(handlers['reader-open']({ key: cap.key }).readingLanguage, 'auto');
  handlers['reader-language']({ key: go.key, language: 'auto' });
  assert.equal(handlers['reader-open']({ key: go.key }).readingLanguage, 'auto');
  handlers['settings-set']({ ttsLocalVoice: { language: 'es', voice: 'em_santa' } });
  assert.equal(handlers['reader-open']({ key: go.key }).localVoices.es, 'em_santa');
  const pdfSearch = handlers['reader-search']({ key: go.key, query: 'deadlock' });
  assert(pdfSearch.searchable && pdfSearch.unit === 'page' && pdfSearch.total >= 5, 'PDF text search works');

  const hl1 = handlers['highlight-add']({
    key: go.key,
    text: 'A deadlocked program is one in which all concurrent processes are waiting on one another.',
    note: 'Core definition of deadlock',
    color: 'green',
    unit: 'page',
    position: 24,
    rects: [{ x: 0.1, y: 0.2, w: 0.7, h: 0.03 }],
  });
  assert(hl1.id && hl1.color === 'green' && hl1.note === 'Core definition of deadlock');
  const hlList = handlers['highlights-list']({ key: go.key });
  assert.strictEqual(hlList.length, 1);
  assert.strictEqual(find('Concurrency in Go').highlightCount, 1);

  const hlUpdated = handlers['highlight-update']({ key: go.key, id: hl1.id, note: 'Updated note', color: 'blue' });
  assert.strictEqual(hlUpdated.note, 'Updated note');
  assert.strictEqual(hlUpdated.color, 'blue');

  handlers['reader-position']({ key: go.key, position: 42, total: pageCount, unit: 'page', scroll: 0.37 });
  const stateAfter = handlers.state();
  assert(stateAfter.lastOpened && stateAfter.lastOpened.key === go.key && stateAfter.lastOpened.position === 42 && Math.abs(stateAfter.lastOpened.scroll - 0.37) < 0.001, 'lastOpened + scroll saved');
  const reopened = handlers['reader-open']({ key: go.key });
  assert.strictEqual(reopened.readerPos, 42);
  assert(Math.abs(reopened.readerScroll - 0.37) < 0.001);
  assert.strictEqual(reopened.highlights.length, 1);

  handlers['highlight-delete']({ key: go.key, id: hl1.id });
  assert.strictEqual(handlers['highlights-list']({ key: go.key }).length, 0);

  // 4. Automatic text copy extraction (PDF, EPUB, FB2, and scan skip) in an isolated temp folder
  const outPdfMd = path.join(tempLib, 'go.md');
  const pdfExtract = await backend._internals.extractBookToMarkdown(
    path.join(books, 'Concurrency in Go.pdf'),
    outPdfMd,
    'Concurrency in Go',
    controller.signal,
  );
  assert.strictEqual(pdfExtract.status, 'done', 'PDF auto-extract succeeded');
  const pdfMdText = fs.readFileSync(outPdfMd, 'utf8');
  assert(pdfMdText.includes('[p. 24]') && pdfMdText.includes('Deadlock'), 'Extracted PDF markdown has [p. N] markers');

  const outEpubMd = path.join(tempLib, 'tb.md');
  const epubExtract = await backend._internals.extractBookToMarkdown(
    path.join(books, 'Music Theory for Beginners.epub'),
    outEpubMd,
    'Music Theory for Beginners',
    controller.signal,
  );
  assert.strictEqual(epubExtract.status, 'done' && fs.readFileSync(outEpubMd, 'utf8').includes('A chord contains') ? 'done' : 'fail', 'EPUB auto-extract succeeded');

  const outScanMd = path.join(tempLib, 'scan.md');
  const scanExtract = await backend._internals.extractBookToMarkdown(
    path.join(books, 'Scanned Notes.pdf'),
    outScanMd,
    'Scanned Notes',
    controller.signal,
  );
  assert.strictEqual(scanExtract.status, 'scan', 'Scanned PDF detected as scan');
  assert(!fs.existsSync(outScanMd), 'No junk markdown written for scan');

  // 5. Settings (autoExtract + TTS fields)
  const savedSettings = handlers['settings-set']({ autoExtract: false, ttsUrl: 'http://localhost:8880/v1/audio/speech', ttsModel: 'kokoro', ttsVoice: 'af_heart' });
  assert.strictEqual(savedSettings.autoExtract, false);
  assert.strictEqual(savedSettings.ttsUrl, 'http://localhost:8880/v1/audio/speech');
  assert.strictEqual(handlers['reader-open']({ key: go.key }).ttsConfigured, true);

  // 6. TTS sentence splitter (EN + RU + abbreviations)
  const ttsMod = await import(pathToFileURL(path.join(__dirname, '..', 'dist', 'assets', 'tts.js')).href);
  const sents = ttsMod.splitSentences('See p. 24 for Dr. Smith’s deadlock example. Does it block? Да, это работает! И даже с длинным предложением.');
  assert.strictEqual(sents.length, 4, `expected 4 sentences, got ${sents.length}: ${JSON.stringify(sents.map(s => s.text))}`);

  controller.abort();
  fs.rmSync(dataDirectory, { recursive: true, force: true });
  fs.rmSync(tempLib, { recursive: true, force: true });
  console.log('ALL FEATURE TESTS PASSED');
})().catch(e => { console.error('FEATURE TEST FAILED', e); process.exit(1); });
