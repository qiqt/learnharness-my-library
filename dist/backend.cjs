'use strict';
// Library catalogue, text extraction and lesson tools.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const { loadEbook } = require('./book-parser.cjs');
const { createLocalTtsManager, localLanguage, VOICE_LANGUAGES } = require('./local-tts.cjs');

const BOOK_EXT = new Set(['.pdf', '.epub', '.fb2', '.djvu', '.mobi', '.azw3']);
const EBOOK_EXT = new Set(['.epub', '.fb2']);
const NOTE_EXT = new Set(['.md', '.txt']);
const GUIDE_FILES = new Set(['start here.md', 'reading list.md', 'read me first.txt']);
const READ_CAP = 24000; // characters returned by one library_read call
const PART_SIZE = 6000; // characters per "part" in books without page numbers
const RANGE_CAP = 1024 * 1024; // bytes of a PDF returned by one pdf-range call
const VIDEO_HOSTS = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|twitch\.tv)$/i;
const HIGHLIGHT_COLORS = new Set(['yellow', 'green', 'blue', 'pink']);

const shortId = value => crypto.createHash('sha1').update(value).digest('hex').slice(0, 8);
const posix = value => value.split(path.sep).join('/');
const now = () => new Date().toISOString();

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 1), 'utf8');
  fs.renameSync(temp, file);
}

// Library folder scan
function cleanTitle(stem) {
  return stem.replace(/\s+-\s+скан$/i, '').replace(/\s+-\s+scan$/i, '').replace(/^\d{2}\s+/, '').trim();
}
function orderOf(stem) {
  const match = /^(\d{2})\s+/.exec(stem);
  return match ? Number(match[1]) : 999;
}
function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}
function parseReadingList(file, subject) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const links = [];
  let heading = '';
  for (const line of text.split(/\r?\n/)) {
    const head = /^##\s+(.*)$/.exec(line);
    if (head) { heading = head[1].trim(); continue; }
    const link = /^-\s+\[(.+)\]\((https?:\/\/[^\s)]+)\)\s*$/.exec(line);
    if (link) links.push({ key: shortId(`link:${link[2]}`), id: `link:${link[2]}`, kind: 'link', title: link[1], url: link[2], shelf: heading, subject });
  }
  return links;
}
function scanLibrary(root) {
  const result = { root, exists: false, subjects: [] };
  let dirs;
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return result; }
  result.exists = true;
  for (const dir of dirs.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
    const subjectDir = path.join(root, dir.name);
    const textDir = path.join(subjectDir, 'Text');
    const groups = new Map();
    for (const file of walk(subjectDir)) {
      const rel = posix(path.relative(subjectDir, file));
      if (rel.startsWith('Text/')) continue;
      const ext = path.extname(file).toLowerCase();
      const base = path.basename(file).toLowerCase();
      if (GUIDE_FILES.has(base)) continue;
      const isBook = BOOK_EXT.has(ext);
      if (!isBook && !NOTE_EXT.has(ext)) continue;
      const relNoBooks = rel.replace(/^Books\//, '');
      const stem = path.basename(relNoBooks, path.extname(relNoBooks));
      const shelf = path.posix.dirname(relNoBooks) === '.' ? '' : path.posix.dirname(relNoBooks);
      const title = cleanTitle(stem);
      const textCopy = isBook ? path.join(textDir, ...relNoBooks.replace(/\.[^./]+$/, '.md').split('/')) : file;
      const hasText = fs.existsSync(textCopy);
      const groupKey = `${shelf}|${title.toLowerCase()}`;
      const entry = { file, ext: ext.slice(1), textPath: hasText ? textCopy : null, expectedTextPath: textCopy, order: orderOf(stem) };
      const group = groups.get(groupKey);
      if (group) { group.files.push(entry); group.order = Math.min(group.order, entry.order); }
      else groups.set(groupKey, { title, shelf, order: entry.order, kind: isBook ? 'book' : 'note', files: [entry] });
    }
    const items = [...groups.values()].map(group => {
      const primary = group.files.find(entry => entry.textPath) || group.files[0];
      const pdfEntry = group.files.find(entry => entry.ext === 'pdf');
      const ebookEntry = group.files.find(entry => EBOOK_EXT.has(`.${entry.ext}`));
      const id = `${dir.name}/${posix(path.relative(subjectDir, primary.file))}`;
      return {
        key: shortId(id), id, kind: group.kind, title: group.title, shelf: group.shelf, subject: dir.name, order: group.order,
        file: primary.file, textPath: primary.textPath, expectedTextPath: primary.expectedTextPath,
        formats: [...new Set(group.files.map(entry => entry.ext))],
        pdfPath: primary.ext === 'pdf' ? primary.file : null,
        anyPdfPath: pdfEntry ? pdfEntry.file : null,
        ebookPath: ebookEntry ? ebookEntry.file : null,
        openPath: (pdfEntry || primary).file,
      };
    }).sort((a, b) => a.shelf.localeCompare(b.shelf) || a.order - b.order || a.title.localeCompare(b.title));
    result.subjects.push({ name: dir.name, items, links: parseReadingList(path.join(subjectDir, 'Reading list.md'), dir.name) });
  }
  return result;
}

// Text copies: positions are PDF page numbers when the copy has [p. N] markers,
// otherwise evenly sized "parts".
const textIndexCache = new Map();
function textIndex(textPath) {
  const stat = fs.statSync(textPath);
  const cached = textIndexCache.get(textPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.index;
  const text = fs.readFileSync(textPath, 'utf8');
  const segments = new Map();
  let unit = 'part';
  const marker = /^\[p\. (\d+)\]\s*$/gm;
  const marks = [];
  for (let match; (match = marker.exec(text));) marks.push({ page: Number(match[1]), start: match.index, bodyStart: marker.lastIndex });
  if (marks.length >= 2) {
    unit = 'page';
    marks.forEach((mark, i) => segments.set(mark.page, text.slice(mark.bodyStart, i + 1 < marks.length ? marks[i + 1].start : text.length).trim()));
  } else {
    let position = 1;
    for (let start = 0; start < text.length;) {
      let end = Math.min(text.length, start + PART_SIZE);
      if (end < text.length) {
        const breakAt = text.lastIndexOf('\n\n', end);
        if (breakAt > start + PART_SIZE / 2) end = breakAt;
      }
      const body = text.slice(start, end).trim();
      if (body) segments.set(position++, body);
      start = end;
    }
  }
  const positions = [...segments.keys()].sort((a, b) => a - b);
  const outline = [];
  for (const position of positions) {
    for (const line of segments.get(position).split('\n')) {
      const head = /^(#{1,4})\s+(.{2,120})$/.exec(line);
      if (head && outline.length < 120) outline.push({ position, level: head[1].length, heading: head[2].trim(), title: head[2].trim() });
    }
  }
  const index = { unit, segments, positions, total: positions.length ? positions[positions.length - 1] : 0, outline, chars: text.length };
  if (textIndexCache.size > 6) textIndexCache.delete(textIndexCache.keys().next().value);
  textIndexCache.set(textPath, { mtimeMs: stat.mtimeMs, size: stat.size, index });
  return index;
}

// Automatic text copy extraction (PDF via bundled pdf.js; EPUB/FB2 via book-parser)
let nodePdfjsPromise = null;
function loadNodePdfjs() {
  if (!nodePdfjsPromise) {
    nodePdfjsPromise = (async () => {
      const pdfjsDir = path.join(__dirname, 'assets', 'pdfjs');
      const base = `${pathToFileURL(pdfjsDir).href}/`;
      const pdfjs = await import(`${base}pdf.min.js`);
      pdfjs.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.js`;
      return { pdfjs, fonts: `${base}standard_fonts/` };
    })();
    nodePdfjsPromise.catch(() => { nodePdfjsPromise = null; });
  }
  return nodePdfjsPromise;
}

function pdfTextItemsToLines(items) {
  const lines = [];
  let current = '';
  let lastY = null;
  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    const y = Array.isArray(item.transform) ? Math.round(item.transform[5]) : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
      if (current.trim()) lines.push(current.trim());
      current = '';
    }
    if (current && item.str && !current.endsWith(' ') && !item.str.startsWith(' ')) current += ' ';
    current += item.str;
    if (item.hasEOL) {
      if (current.trim()) lines.push(current.trim());
      current = '';
      lastY = null;
    } else if (y !== null) {
      lastY = y;
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines.join('\n').replace(/-\n(?=\p{L})/gu, '').replace(/[ \t]{2,}/g, ' ').trim();
}

async function extractPdfToMarkdown(pdfPath, title, signal) {
  const { pdfjs, fonts } = await loadNodePdfjs();
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const task = pdfjs.getDocument({ data, standardFontDataUrl: fonts, useWorkerFetch: false, isEvalSupported: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    const numPages = doc.numPages;
    // Quick scan detection: sample up to 8 spread-out pages first.
    const sampleCount = Math.min(numPages, 8);
    let sampleChars = 0;
    for (let i = 0; i < sampleCount; i += 1) {
      if (signal?.aborted) throw new Error('Extraction cancelled');
      const pageNum = Math.max(1, Math.min(numPages, Math.round(((i + 0.5) * numPages) / sampleCount)));
      const page = await doc.getPage(pageNum);
      const tc = await page.getTextContent();
      sampleChars += pdfTextItemsToLines(tc.items).replace(/\s+/g, '').length;
    }
    if (sampleChars < 60 && numPages > 2) return { status: 'scan', pages: numPages, chars: sampleChars };

    const chunks = [`# ${title}\n\nText copy for reading and LearnHarness import. The original file is in the Books folder. [p. N] marks the page number in the PDF.`];
    let totalChars = 0;
    for (let p = 1; p <= numPages; p += 1) {
      if (signal?.aborted) throw new Error('Extraction cancelled');
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const body = pdfTextItemsToLines(tc.items);
      totalChars += body.replace(/\s+/g, '').length;
      if (body) chunks.push(`[p. ${p}]\n\n${body}`);
    }
    if (totalChars < 80) return { status: 'scan', pages: numPages, chars: totalChars };
    return { status: 'ok', markdown: `${chunks.join('\n\n')}\n`, pages: numPages, chars: totalChars };
  } finally {
    try { await task.destroy(); } catch { /* ignore */ }
  }
}

async function extractBookToMarkdown(bookFile, targetMdPath, title, signal) {
  const ext = path.extname(bookFile).toLowerCase();
  let markdown = null;
  if (ext === '.pdf') {
    const res = await extractPdfToMarkdown(bookFile, title, signal);
    if (res.status === 'scan') return { status: 'scan' };
    markdown = res.markdown;
  } else if (ext === '.epub' || ext === '.fb2') {
    const book = loadEbook(bookFile);
    markdown = book.toMarkdown(title);
    if (!markdown || markdown.replace(/\s+/g, '').length < 80) return { status: 'scan' };
  } else {
    return { status: 'unsupported' };
  }
  fs.mkdirSync(path.dirname(targetMdPath), { recursive: true });
  const temp = `${targetMdPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, markdown, 'utf8');
  fs.renameSync(temp, targetMdPath);
  return { status: 'done', path: targetMdPath, chars: markdown.length };
}

// Inbox parsing and browser bookmarks
function classifyInbox(raw) {
  const text = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!text) throw new Error('Type a link, a file path or a question first.');
  if (text.length > 2000) throw new Error('That is too long for one inbox item (2,000 characters at most).');
  const urlMatch = /https?:\/\/\S+/i.exec(text);
  if (urlMatch) {
    const url = urlMatch[0].replace(/[),.;]+$/, '');
    let host = '';
    try { host = new URL(url).hostname; } catch { throw new Error('That link does not look like a valid address.'); }
    const words = text.replace(urlMatch[0], '').trim();
    return { kind: VIDEO_HOSTS.test(host) ? 'video' : 'link', title: words || url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 120), value: url };
  }
  const unquoted = text.replace(/^"(.*)"$/, '$1');
  if (/^[a-zA-Z]:[\\/]/.test(unquoted) || unquoted.startsWith('\\\\') || unquoted.startsWith('/')) {
    if (!fs.existsSync(unquoted)) throw new Error('No file or folder exists at that path.');
    return { kind: 'file', title: path.basename(unquoted), value: unquoted };
  }
  return { kind: 'question', title: text.length > 140 ? `${text.slice(0, 137)}…` : text, value: text };
}
function chromeBookmarkFiles() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const profile = path.join(local, 'Google', 'Chrome', 'User Data', 'Default');
  return ['AccountBookmarks', 'Bookmarks'].map(name => path.join(profile, name)).filter(file => fs.existsSync(file));
}
function readWatchBookmarks() {
  const found = [];
  for (const file of chromeBookmarkFiles()) {
    const data = readJson(file, null);
    if (!data || !data.roots) continue;
    const visit = (node, trail) => {
      if (!node) return;
      if (node.type === 'url') {
        if (trail.some(name => /^read\s*[–-]\s*watch$/i.test(name)) && !trail.includes('Archive') && /^https?:/i.test(node.url)) {
          found.push({ title: node.name || node.url, url: node.url, subject: trail.filter(name => !/^read\s*[–-]\s*watch$/i.test(name)).slice(1).join(' / ') });
        }
        return;
      }
      for (const child of node.children || []) visit(child, [...trail, node.name || '']);
    };
    for (const rootName of Object.keys(data.roots)) visit(data.roots[rootName], []);
  }
  return found;
}

exports.activate = ctx => {
  const settingsFile = path.join(ctx.dataDirectory, 'settings.json');
  const inboxFile = path.join(ctx.dataDirectory, 'inbox.json');
  const progressFile = path.join(ctx.dataDirectory, 'progress.json');
  const readerStateFile = path.join(ctx.dataDirectory, 'reader-state.json');
  const highlightsFile = path.join(ctx.dataDirectory, 'highlights.json');
  const extractStateFile = path.join(ctx.dataDirectory, 'extract-state.json');
  const defaultLibrary = path.join(os.homedir(), 'Documents', 'Learning Library');

  const getSettings = () => ({
    libraryDir: defaultLibrary,
    autoExtract: true,
    ttsUrl: '',
    ttsApiKey: '',
    ttsModel: 'kokoro',
    ttsVoice: 'af_heart',
    ttsEnVoice: 'af_heart',
    ttsRuVoice: 'xenia',
    ...readJson(settingsFile, {}),
  });
  const localTts = createLocalTtsManager({
    dataDirectory: ctx.dataDirectory,
    workerScript: path.join(__dirname, 'tts-worker.py'),
    signal: ctx.signal,
  });
  const localVoices = settings => ({
    ...settings.ttsLocalVoices,
    en: settings.ttsEnVoice || 'af_heart',
    ru: settings.ttsRuVoice || 'xenia',
  });
  const getInbox = () => { const list = readJson(inboxFile, []); return Array.isArray(list) ? list : []; };
  const getProgress = () => { const data = readJson(progressFile, {}); return data && typeof data === 'object' ? data : {}; };
  const getReaderState = () => { const data = readJson(readerStateFile, {}); return data && typeof data === 'object' ? data : {}; };
  const getHighlights = () => { const data = readJson(highlightsFile, {}); return data && typeof data === 'object' ? data : {}; };
  const getExtractState = () => { const data = readJson(extractStateFile, {}); return data && typeof data === 'object' ? data : {}; };
  const changed = () => { try { ctx.events.emit('changed'); } catch { /* expired activation */ } };

  let scanCache = null;
  const library = force => {
    const root = getSettings().libraryDir;
    if (!force && scanCache && scanCache.root === root && Date.now() - scanCache.at < 4000) return scanCache.value;
    const value = scanLibrary(root);
    scanCache = { root, at: Date.now(), value };
    return value;
  };

  /** Every findable thing, keyed by its short handle. */
  const catalogue = () => {
    const byKey = new Map();
    const scanned = library(false);
    for (const subject of scanned.subjects) {
      for (const item of subject.items) byKey.set(item.key, item);
      for (const link of subject.links) byKey.set(link.key, link);
    }
    for (const entry of getInbox()) byKey.set(entry.id, { key: entry.id, id: `inbox:${entry.id}`, kind: entry.kind, title: entry.title, value: entry.value, subject: 'Inbox', shelf: '', inbox: true, status: entry.status });
    return { scanned, byKey };
  };

  // Automatic background text copy extraction for newly dropped books
  let extractingNow = null; // { title, done, total } | null
  let extractRunning = false;

  const findExtractCandidates = () => {
    const scanned = library(false);
    if (!scanned.exists) return [];
    const extractState = getExtractState();
    const candidates = [];
    for (const subject of scanned.subjects) {
      for (const item of subject.items) {
        if (item.kind !== 'book' || item.textPath || !item.expectedTextPath) continue;
        const sourceFile = item.ebookPath || item.anyPdfPath || item.file;
        const ext = path.extname(sourceFile).toLowerCase();
        if (ext !== '.pdf' && ext !== '.epub' && ext !== '.fb2') continue;
        let stat;
        try { stat = fs.statSync(sourceFile); } catch { continue; }
        const prev = extractState[sourceFile];
        if (prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs && (prev.status === 'scan' || prev.status === 'done')) continue;
        candidates.push({ item, sourceFile, targetMdPath: item.expectedTextPath, stat });
      }
    }
    return candidates;
  };

  const runAutoExtract = async (force = false) => {
    if (extractRunning || ctx.signal?.aborted) return { extracted: 0, scans: 0 };
    if (!force && !getSettings().autoExtract) return { extracted: 0, scans: 0 };
    const candidates = findExtractCandidates();
    if (!candidates.length) return { extracted: 0, scans: 0 };
    extractRunning = true;
    let extracted = 0;
    let scans = 0;
    try {
      const state = getExtractState();
      for (let i = 0; i < candidates.length; i += 1) {
        if (ctx.signal?.aborted) break;
        const { item, sourceFile, targetMdPath, stat } = candidates[i];
        if (fs.existsSync(targetMdPath)) continue;
        extractingNow = { title: item.title, done: i, total: candidates.length };
        changed();
        try {
          const result = await extractBookToMarkdown(sourceFile, targetMdPath, item.title, ctx.signal);
          state[sourceFile] = { size: stat.size, mtimeMs: stat.mtimeMs, status: result.status, at: now() };
          writeJson(extractStateFile, state);
          if (result.status === 'done') {
            extracted += 1;
            scanCache = null;
          } else if (result.status === 'scan') {
            scans += 1;
          }
        } catch (error) {
          if (ctx.signal?.aborted) break;
          state[sourceFile] = { size: stat.size, mtimeMs: stat.mtimeMs, status: 'error', error: String(error && error.message || error), at: now() };
          writeJson(extractStateFile, state);
        }
      }
    } finally {
      extractRunning = false;
      extractingNow = null;
      if (extracted > 0) { scanCache = null; changed(); }
    }
    return { extracted, scans };
  };

  // Wait until after startup to scan for new books.
  const extractTimer = setTimeout(() => { void runAutoExtract(false).catch(() => {}); }, 2500);
  if (typeof extractTimer.unref === 'function') extractTimer.unref();
  if (ctx.signal) ctx.signal.addEventListener('abort', () => clearTimeout(extractTimer), { once: true });

  const recordRead = (item, chatId, patch) => {
    const progress = getProgress();
    const row = progress[item.id] || { sessions: {} };
    row.sessions = row.sessions || {};
    row.title = item.title; row.subject = item.subject; row.key = item.key; row.kind = item.kind;
    if (patch.unit) { row.unit = patch.unit; row.total = patch.total; }
    if (patch.to) { row.lastPos = patch.to; row.maxPos = Math.max(row.maxPos || 0, patch.to); }
    row.lastAt = now(); row.lastChatId = chatId;
    row.sessions[chatId] = { lastAt: row.lastAt, ...(patch.to ? { from: patch.from, to: patch.to } : {}) };
    progress[item.id] = row;
    writeJson(progressFile, progress);
    if (item.inbox) {
      const inbox = getInbox();
      const entry = inbox.find(candidate => candidate.id === item.key);
      if (entry && entry.status === 'new') { entry.status = 'started'; entry.chatId = chatId; writeJson(inboxFile, inbox); }
    }
    changed();
  };

  const progressLine = (item, progress) => {
    const row = progress[item.id];
    if (!row) return 'not started';
    const lessons = Object.keys(row.sessions || {}).length;
    const taught = row.maxPos ? `${lessons} lesson${lessons === 1 ? '' : 's'}, taught up to ${row.unit} ${row.maxPos} of ${row.total}` : `${lessons} lesson${lessons === 1 ? '' : 's'}`;
    return row.readerPos ? `${taught}; the learner is reading it themselves and is at ${row.readerUnit} ${row.readerPos}` : taught;
  };
  const describe = (item, progress) => {
    const where = [item.subject, item.shelf].filter(Boolean).join(' / ');
    if (item.kind === 'book' || item.kind === 'note') {
      const copy = item.textPath ? 'text copy available' : `no text copy (scan or unconverted): use your PDF tools on ${item.file}`;
      return `[${item.key}] ${item.title} — ${where} — ${item.kind}, ${item.formats.join('/')} — ${copy} — ${progressLine(item, progress)}`;
    }
    if (item.inbox) return `[${item.key}] ${item.title} — Inbox ${item.kind}${item.status === 'done' ? ' (done)' : ''}`;
    return `[${item.key}] ${item.title} — ${where} — saved link`;
  };
  const resolve = (byKey, reference) => {
    const wanted = String(reference || '').trim().replace(/^\[|\]$/g, '');
    if (byKey.has(wanted)) return byKey.get(wanted);
    const lower = wanted.toLowerCase();
    const matches = [...byKey.values()].filter(item => item.title.toLowerCase() === lower);
    if (matches.length === 1) return matches[0];
    throw new Error(`No library item "${wanted}". Call library_find first and pass the code shown in square brackets.`);
  };
  const guard = signal => { if (signal?.aborted || ctx.signal.aborted) throw new Error('Library tool cancelled'); };
  const reply = (text, details) => ({ content: [{ type: 'text', text }], details });

  // Agent tools
  const makeTools = context => [{
    name: 'library_find',
    label: 'Find in library',
    description: "Search the learner's personal library (their own books, reading packs, saved links and inbox of things to learn later). Call with no query for an overview. Returns item codes for library_read and library_search.",
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Words from a title, author, shelf or subject. Any language. Omit for an overview.' },
        subject: { type: 'string', maxLength: 120, description: 'Optional subject name to list completely, e.g. "Software".' },
      },
      additionalProperties: false,
    },
    execute: async (_id, input, signal) => {
      guard(signal);
      const { scanned, byKey } = catalogue();
      if (!scanned.exists) throw new Error(`The library folder was not found at ${scanned.root}. Ask the learner to set it in the Library plugin settings.`);
      const progress = getProgress();
      const all = [...byKey.values()];
      const query = String(input.query || '').trim().toLowerCase();
      const subject = String(input.subject || '').trim().toLowerCase();
      if (!query && !subject) {
        const lines = ['Subjects:'];
        for (const entry of scanned.subjects) lines.push(`- ${entry.name}: ${entry.items.length} books/articles, ${entry.links.length} saved links`);
        const started = all.filter(item => progress[item.id]).sort((a, b) => progress[b.id].lastAt.localeCompare(progress[a.id].lastAt)).slice(0, 8);
        if (started.length) lines.push('', 'In progress:', ...started.map(item => `- ${describe(item, progress)}`));
        const inbox = all.filter(item => item.inbox && item.status !== 'done');
        if (inbox.length) lines.push('', 'Inbox (things the learner wants to learn later):', ...inbox.map(item => `- ${describe(item, progress)}`));
        lines.push('', 'Call library_find with a query or subject to list items.');
        return reply(lines.join('\n'), { summary: 'Library overview', count: all.length });
      }
      const tokens = query.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
      let scored = [];
      for (const item of all) {
        if (subject && !item.subject.toLowerCase().includes(subject)) continue;
        const words = `${item.title} ${item.shelf} ${item.subject}`.toLowerCase().split(/[^\p{L}\p{N}]+/u);
        const hits = tokens.filter(token => words.some(word => word.startsWith(token))).length;
        if (tokens.length && !hits) continue;
        scored.push({ item, hits, score: hits * 10 + (item.title.toLowerCase().includes(query) ? 5 : 0) + (item.kind === 'link' ? 0 : 2) });
      }
      const complete = scored.filter(entry => entry.hits === tokens.length);
      if (complete.length) scored = complete;
      scored.sort((a, b) => b.score - a.score);
      const limit = subject && !tokens.length ? 60 : 20;
      const shown = scored.slice(0, limit);
      const text = shown.length
        ? `${shown.map(entry => describe(entry.item, progress)).join('\n')}${scored.length > limit ? `\n(${scored.length - limit} more; narrow the query)` : ''}`
        : 'Nothing in the library matches. Try fewer or different words, or call library_find with no query for an overview.';
      return reply(text, { summary: `Looked for "${input.query || input.subject}"`, count: shown.length });
    },
  }, {
    name: 'library_read',
    label: 'Read from library',
    description: "Read from an item in the learner's library and record that this lesson is using it. For books with a text copy, returns the requested positions (PDF page numbers when the unit is 'page', otherwise numbered parts); omit from/to to continue where the learner last stopped. For links, inbox questions and scans, returns the address, question or file path to use with your other tools.",
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', maxLength: 300, description: 'Item code from library_find, e.g. "3fa29c1b".' },
        from: { type: 'integer', minimum: 1, description: 'First page/part to read.' },
        to: { type: 'integer', minimum: 1, description: 'Last page/part to read. The reply may stop earlier to stay within size limits.' },
        outline: { type: 'boolean', description: 'Return the list of headings and the size of the item instead of text.' },
      },
      required: ['item'],
      additionalProperties: false,
    },
    execute: async (_id, input, signal) => {
      guard(signal);
      const { byKey } = catalogue();
      const item = resolve(byKey, input.item);
      if (item.kind === 'link') {
        recordRead(item, context.chatId, {});
        return reply(`Saved link "${item.title}": ${item.url}\nFetch it with your web tools.`, { summary: `Opened link: ${item.title}`, title: item.title });
      }
      if (item.inbox) {
        recordRead(item, context.chatId, {});
        const body = item.kind === 'question' ? `The learner wants to learn: ${item.value}`
          : item.kind === 'file' ? `File the learner saved to learn from: ${item.value}\nRead it with your file or PDF tools.`
            : `${item.kind === 'video' ? 'Video' : 'Link'} the learner saved to learn from: ${item.value}\n${item.kind === 'video' ? 'If the video_transcript tool is available, call video_transcript on this URL to read its full transcript and chapters. Otherwise use your web tools.' : 'Use your web tools.'}`;
        return reply(body, { summary: `Opened inbox item: ${item.title}`, title: item.title });
      }
      if (!item.textPath) {
        recordRead(item, context.chatId, {});
        return reply(`"${item.title}" has no text copy (it is a scan or an unconverted file). Original: ${item.file}\nUse pdf_info and pdf_extract on that path.`, { summary: `Opened (scan): ${item.title}`, title: item.title });
      }
      const index = textIndex(item.textPath);
      if (input.outline) {
        const heads = index.outline.length ? index.outline.map(entry => `${index.unit} ${entry.position}: ${entry.heading}`).join('\n') : 'No headings were detected in the text copy. Use library_search to locate a chapter by its title or a phrase.';
        return reply(`"${item.title}": ${index.total} ${index.unit}s, about ${Math.round(index.chars / 1000)}k characters.\n${heads}`, { summary: `Outline: ${item.title}`, title: item.title });
      }
      const previous = getProgress()[item.id];
      let from = input.from || (previous && previous.maxPos ? Math.min(previous.maxPos + 1, index.total) : index.positions[0]);
      if (from > index.total) throw new Error(`"${item.title}" ends at ${index.unit} ${index.total}.`);
      const wantedTo = Math.max(from, input.to || index.total);
      const parts = [];
      let used = 0;
      let to = from;
      for (const position of index.positions) {
        if (position < from) continue;
        if (position > wantedTo) break;
        const body = index.segments.get(position);
        if (parts.length && used + body.length > READ_CAP) break;
        parts.push(`[${index.unit} ${position}]\n${body.length > READ_CAP ? `${body.slice(0, READ_CAP)}\n(truncated)` : body}`);
        used += body.length;
        to = position;
      }
      if (!parts.length) throw new Error(`No text between ${index.unit} ${from} and ${wantedTo} in "${item.title}".`);
      guard(signal);
      recordRead(item, context.chatId, { unit: index.unit, total: index.total, from, to });
      const more = to < index.total ? `\n\nNext: library_read from ${to + 1}.` : '\n\nEnd of the item.';
      const note = index.unit === 'page' ? 'page numbers match the PDF' : 'parts are this tool\'s own numbering, not printed page numbers';
      return reply(`"${item.title}" — ${index.unit}s ${from}–${to} of ${index.total} (${note})\n\n${parts.join('\n\n')}${more}`,
        { summary: `Read ${item.title}, ${index.unit}${from === to ? '' : 's'} ${from}${from === to ? '' : `–${to}`} of ${index.total}`, title: item.title, unit: index.unit, from, to, total: index.total });
    },
  }, {
    name: 'library_search',
    label: 'Search inside library item',
    description: "Find a phrase inside one library book's text copy. Returns the pages/parts where it occurs with a short excerpt, so you can library_read the right place (for example to locate a chapter by its title).",
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', maxLength: 300, description: 'Item code from library_find.' },
        query: { type: 'string', minLength: 2, maxLength: 200, description: 'Exact phrase to look for, in the language of the book. Case-insensitive.' },
      },
      required: ['item', 'query'],
      additionalProperties: false,
    },
    execute: async (_id, input, signal) => {
      guard(signal);
      const { byKey } = catalogue();
      const item = resolve(byKey, input.item);
      if (!item.textPath) throw new Error(`"${item.title}" has no text copy to search. ${item.file ? `Use pdf_search on ${item.file}.` : ''}`);
      const index = textIndex(item.textPath);
      const needle = String(input.query).toLowerCase();
      const hits = [];
      let total = 0;
      for (const position of index.positions) {
        const body = index.segments.get(position);
        const at = body.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        total += 1;
        if (hits.length < 15) hits.push(`${index.unit} ${position}: …${body.slice(Math.max(0, at - 90), at + needle.length + 130).replace(/\s+/g, ' ')}…`);
      }
      const text = total ? `"${input.query}" occurs on ${total} ${index.unit}${total === 1 ? '' : 's'} of "${item.title}"${total > hits.length ? ` (first ${hits.length} shown)` : ''}:\n${hits.join('\n')}` : `"${input.query}" does not occur in the text copy of "${item.title}". Try a shorter phrase or the book's own language.`;
      return reply(text, { summary: `Searched ${item.title} for "${input.query}": ${total} place${total === 1 ? '' : 's'}`, title: item.title, count: total });
    },
  }];

  ctx.registerTools({ agents: ['prober', 'teacher', 'practice'], create: makeTools });
  ctx.registerInstructions({
    agents: ['prober', 'teacher', 'practice'],
    text: [
      'The learner keeps a personal library on this computer: their own books, reading packs, saved links, and an inbox of things they want to learn later. Three tools reach it: library_find, library_read and library_search.',
      'When the learner names a book, author, chapter, article or inbox item, says "from my library" or "from my inbox", or asks what they have on a subject, call library_find instead of asking them to attach a file or paste a path.',
      'Before teaching from a library item, call library_read on it. That returns the text (or the link, question or file path) and records the lesson against the item so the learner can see where they stopped. Read only as much as the current step needs, and read further as the lesson moves on.',
      'When you quote or rely on a book, give the page number if the item is counted in pages. Parts are an internal numbering, so do not present part numbers as page numbers.',
      'Do not use the library for topics the learner did not connect to it, and do not list its contents unless asked.',
    ].join(' '),
  });

  // Frontend operations
  ctx.handle('state', () => {
    const scanned = library(true);
    const progress = getProgress();
    const highlights = getHighlights();
    const readerState = getReaderState();
    const sessions = new Map();
    try { for (const session of ctx.learning.listSessions()) sessions.set(session.id, session.title || 'Untitled lesson'); } catch { /* no sessions yet */ }
    const view = item => {
      const row = progress[item.id];
      const itemHighlights = Array.isArray(highlights[item.id]) ? highlights[item.id] : [];
      const lastChat = row && sessions.has(row.lastChatId) ? row.lastChatId : (row ? Object.keys(row.sessions || {}).filter(id => sessions.has(id)).sort((a, b) => row.sessions[b].lastAt.localeCompare(row.sessions[a].lastAt))[0] : undefined);
      return {
        key: item.key, kind: item.kind, title: item.title, shelf: item.shelf, subject: item.subject,
        formats: item.formats, hasText: Boolean(item.textPath), url: item.url,
        canRead: Boolean(item.textPath || item.pdfPath || item.ebookPath),
        canOpen: Boolean(item.openPath || item.url),
        highlightCount: itemHighlights.length,
        progress: row ? {
          lessons: Object.keys(row.sessions || {}).length, unit: row.unit, maxPos: row.maxPos, total: row.total, lastAt: row.lastAt,
          chatId: lastChat, chatTitle: lastChat ? sessions.get(lastChat) : undefined,
          readerPos: row.readerPos, readerUnit: row.readerUnit, readerTotal: row.readerTotal, readerScroll: row.readerScroll,
        } : null,
      };
    };
    const subjects = scanned.subjects.map(subject => ({ name: subject.name, items: subject.items.map(view), links: subject.links.map(view) }));
    const inbox = getInbox().map(entry => ({ ...entry, chatId: entry.chatId && sessions.has(entry.chatId) ? entry.chatId : undefined }));
    const allItems = subjects.flatMap(subject => [...subject.items, ...subject.links]);
    const started = allItems.filter(item => item.progress)
      .sort((a, b) => b.progress.lastAt.localeCompare(a.progress.lastAt)).slice(0, 8);
    let lastOpened = null;
    if (readerState.lastOpened && readerState.lastOpened.key) {
      const found = allItems.find(item => item.key === readerState.lastOpened.key && item.canRead);
      if (found) lastOpened = { ...readerState.lastOpened, title: found.title, subject: found.subject };
    }
    return {
      libraryDir: scanned.root, exists: scanned.exists, subjects, inbox, started, lastOpened,
      extracting: extractingNow,
      bookmarksAvailable: chromeBookmarkFiles().length > 0,
    };
  });

  // Reader and "open in another program"
  const itemFor = key => resolve(catalogue().byKey, key);
  const openExternally = target => {
    const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  };
  ctx.handle('open', input => {
    const item = itemFor(input && input.key);
    if (item.kind === 'link' || (item.inbox && (item.kind === 'link' || item.kind === 'video'))) {
      const url = item.url || item.value;
      if (!/^https?:\/\//i.test(url)) throw new Error('That is not a web address.');
      openExternally(url);
      return { opened: url };
    }
    const target = item.inbox ? item.value : item.openPath;
    if (!target || item.kind === 'question') throw new Error('There is no file to open for this item.');
    if (!fs.existsSync(target)) throw new Error(`The file is no longer at ${target}.`);
    openExternally(target);
    return { opened: target };
  });

  ctx.handle('reader-open', input => {
    const item = itemFor(input && input.key);
    if (item.inbox || item.kind === 'link') throw new Error('Only books and articles in the library folder can be read here.');
    const row = getProgress()[item.id];
    const settings = getSettings();
    const allHighlights = getHighlights();
    const itemHighlights = Array.isArray(allHighlights[item.id]) ? allHighlights[item.id] : [];
    const info = {
      key: item.key, title: item.title, subject: item.subject, hasText: Boolean(item.textPath),
      pdf: null, ebook: null, text: null,
      readerPos: row && row.readerPos, readerUnit: row && row.readerUnit,
      readerScroll: row && typeof row.readerScroll === 'number' ? row.readerScroll : 0,
      ttsSentence: row && Number.isInteger(row.ttsSentence) ? row.ttsSentence : 0,
      readingLanguage: localLanguage(getReaderState().ttsLanguages?.[item.id]) || 'auto',
      bookLanguage: '',
      taughtPos: row && row.maxPos, taughtUnit: row && row.unit,
      highlights: itemHighlights,
      ttsConfigured: Boolean(settings.ttsUrl && settings.ttsUrl.trim()),
      ttsVoice: settings.ttsVoice || 'af_heart',
      localVoices: localVoices(settings),
      localTts: localTts.getStatus(),
    };
    if (item.pdfPath) info.pdf = { size: fs.statSync(item.pdfPath).size };
    if (item.ebookPath) {
      try {
        const book = loadEbook(item.ebookPath);
        info.ebook = { format: book.format, unit: book.unit, total: book.total, outline: book.outline };
        info.bookLanguage = localLanguage(book.language);
      } catch { /* fall back to text copy if ebook fails */ }
    }
    if (item.textPath) {
      const index = textIndex(item.textPath);
      info.text = { unit: index.unit, total: index.total, first: index.positions[0] || 1, outline: index.outline };
    }
    if (!info.pdf && !info.ebook && !info.text) throw new Error('This file type cannot be shown here. Use Open file instead.');
    if (row) {
      let titles = new Map();
      try { titles = new Map(ctx.learning.listSessions().map(session => [session.id, session.title || 'Untitled lesson'])); } catch { /* none */ }
      const chats = Object.keys(row.sessions || {}).filter(id => titles.has(id)).sort((a, b) => row.sessions[b].lastAt.localeCompare(row.sessions[a].lastAt));
      if (chats.length) { info.chatId = chats[0]; info.chatTitle = titles.get(chats[0]); }
    }
    return info;
  });

  ctx.handle('pdf-range', input => {
    const item = itemFor(input && input.key);
    if (!item.pdfPath) throw new Error('This item has no PDF.');
    const start = Number(input.start), length = Number(input.length);
    if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 1 || length > RANGE_CAP) throw new Error('Invalid byte range.');
    const handle = fs.openSync(item.pdfPath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const read = fs.readSync(handle, buffer, 0, length, start);
      return { start, data: buffer.subarray(0, read).toString('base64') };
    } finally { fs.closeSync(handle); }
  });

  ctx.handle('ebook-section', input => {
    const item = itemFor(input && input.key);
    if (!item.ebookPath) throw new Error('This item has no EPUB or FB2 file.');
    const book = loadEbook(item.ebookPath);
    const wanted = Math.max(1, Math.min(book.total, Number(input.position) || 1));
    const sec = book.sections[wanted - 1];
    return {
      format: book.format, unit: book.unit, total: book.total, position: sec.position,
      title: sec.title, blocks: sec.blocks,
      previous: sec.position > 1 ? sec.position - 1 : null,
      next: sec.position < book.total ? sec.position + 1 : null,
    };
  });

  ctx.handle('ebook-image', input => {
    const item = itemFor(input && input.key);
    if (!item.ebookPath) throw new Error('This item has no EPUB or FB2 file.');
    const ref = String((input && input.ref) || '').trim();
    if (!ref) throw new Error('Missing image reference.');
    const book = loadEbook(item.ebookPath);
    const image = book.getImage(ref);
    if (!image) throw new Error('Image not found in book.');
    return image;
  });

  ctx.handle('text-page', input => {
    const item = itemFor(input && input.key);
    if (!item.textPath) throw new Error('This item has no text copy.');
    const index = textIndex(item.textPath);
    const wanted = Number(input.position);
    const position = index.positions.find(candidate => candidate >= wanted) || index.positions[index.positions.length - 1];
    const at = index.positions.indexOf(position);
    return { unit: index.unit, total: index.total, position, text: index.segments.get(position) || '',
      previous: at > 0 ? index.positions[at - 1] : null, next: at + 1 < index.positions.length ? index.positions[at + 1] : null };
  });

  ctx.handle('reader-search', input => {
    const item = itemFor(input && input.key);
    const rawQuery = String((input && input.query) || '').trim();
    if (rawQuery.length < 2) return { query: rawQuery, unit: 'page', hits: [], total: 0, searchable: true };
    const needle = rawQuery.toLowerCase();
    const source = input && input.source;

    if ((source === 'ebook' || (!item.pdfPath && item.ebookPath)) && item.ebookPath) {
      const book = loadEbook(item.ebookPath);
      const hits = [];
      let total = 0;
      for (const sec of book.sections) {
        const lower = sec.text.toLowerCase();
        let from = 0;
        while (from < lower.length) {
          const at = lower.indexOf(needle, from);
          if (at < 0) break;
          total += 1;
          if (hits.length < 150) {
            const start = Math.max(0, at - 60);
            const end = Math.min(sec.text.length, at + needle.length + 80);
            const excerpt = sec.text.slice(start, end).replace(/\s+/g, ' ');
            hits.push({ position: sec.position, unit: book.unit, sectionTitle: sec.title, excerpt });
          }
          from = at + needle.length;
        }
      }
      return { query: rawQuery, unit: book.unit, hits, total, searchable: true };
    }

    if (item.textPath) {
      const index = textIndex(item.textPath);
      const hits = [];
      let total = 0;
      for (const position of index.positions) {
        const body = index.segments.get(position);
        const lower = body.toLowerCase();
        let from = 0;
        while (from < lower.length) {
          const at = lower.indexOf(needle, from);
          if (at < 0) break;
          total += 1;
          if (hits.length < 150) {
            const start = Math.max(0, at - 60);
            const end = Math.min(body.length, at + needle.length + 80);
            const excerpt = body.slice(start, end).replace(/\s+/g, ' ');
            hits.push({ position, unit: index.unit, excerpt });
          }
          from = at + needle.length;
        }
      }
      return { query: rawQuery, unit: index.unit, hits, total, searchable: true };
    }

    return { query: rawQuery, unit: 'page', hits: [], total: 0, searchable: false };
  });

  ctx.handle('reader-language', input => {
    const item = itemFor(input?.key);
    const language = input.language === 'auto' ? 'auto' : localLanguage(input.language);
    if (!language) throw new Error('Choose a supported reading language.');
    const readerState = getReaderState();
    const ttsLanguages = { ...readerState.ttsLanguages };
    if (language === 'auto') delete ttsLanguages[item.id];
    else ttsLanguages[item.id] = language;
    writeJson(readerStateFile, { ...readerState, ttsLanguages });
    return { language };
  });

  ctx.handle('reader-position', input => {
    const item = itemFor(input && input.key);
    const position = Number(input.position), total = Number(input.total);
    if (!Number.isInteger(position) || position < 1 || !['page', 'part'].includes(input.unit)) throw new Error('Invalid reading position.');
    const scroll = typeof input.scroll === 'number' && Number.isFinite(input.scroll) ? Math.max(0, Math.min(1, input.scroll)) : 0;
    const ttsSentence = Number.isInteger(input.ttsSentence) && input.ttsSentence >= 0 ? input.ttsSentence : undefined;
    const timestamp = now();
    const progress = getProgress();
    const row = progress[item.id] || { sessions: {} };
    row.sessions = row.sessions || {};
    row.title = item.title; row.subject = item.subject; row.key = item.key; row.kind = item.kind;
    row.readerPos = position; row.readerUnit = input.unit; row.readerTotal = Number.isInteger(total) ? total : undefined;
    row.readerScroll = scroll;
    if (ttsSentence !== undefined) row.ttsSentence = ttsSentence;
    row.lastAt = timestamp;
    progress[item.id] = row;
    writeJson(progressFile, progress);
    const readerState = getReaderState();
    readerState.lastOpened = {
      key: item.key, id: item.id, title: item.title, position,
      total: Number.isInteger(total) ? total : undefined, unit: input.unit, scroll,
      ...(ttsSentence !== undefined ? { ttsSentence } : {}),
      at: timestamp,
    };
    writeJson(readerStateFile, readerState);
    return { saved: position, scroll, ttsSentence };
  });

  // Saved highlights & notes
  ctx.handle('highlights-list', input => {
    const item = itemFor(input && input.key);
    const all = getHighlights();
    const list = Array.isArray(all[item.id]) ? all[item.id] : [];
    return [...list].sort((a, b) => (a.position - b.position) || a.createdAt.localeCompare(b.createdAt));
  });

  ctx.handle('highlight-add', input => {
    const item = itemFor(input && input.key);
    const text = String((input && input.text) || '').trim();
    if (!text) throw new Error('Select some text to highlight.');
    const position = Number(input.position);
    if (!Number.isInteger(position) || position < 1 || !['page', 'part'].includes(input.unit)) throw new Error('Invalid highlight position.');
    const color = HIGHLIGHT_COLORS.has(input.color) ? input.color : 'yellow';
    const note = String((input && input.note) || '').trim().slice(0, 4000);
    const rects = Array.isArray(input.rects)
      ? input.rects.slice(0, 120).filter(r => r && [r.x, r.y, r.w, r.h].every(v => typeof v === 'number' && Number.isFinite(v)))
        .map(r => ({ x: +r.x.toFixed(4), y: +r.y.toFixed(4), w: +r.w.toFixed(4), h: +r.h.toFixed(4) }))
      : undefined;
    const all = getHighlights();
    const list = Array.isArray(all[item.id]) ? all[item.id] : [];
    const entry = {
      id: shortId(`hl:${item.id}:${Date.now()}:${Math.random()}`),
      text: text.slice(0, 4000),
      note,
      color,
      unit: input.unit,
      position,
      ...(rects && rects.length ? { rects } : {}),
      createdAt: now(),
      updatedAt: now(),
    };
    list.push(entry);
    all[item.id] = list;
    writeJson(highlightsFile, all);
    changed();
    return entry;
  });

  ctx.handle('highlight-update', input => {
    const item = itemFor(input && input.key);
    const all = getHighlights();
    const list = Array.isArray(all[item.id]) ? all[item.id] : [];
    const entry = list.find(h => h.id === (input && input.id));
    if (!entry) throw new Error('Highlight not found.');
    if (typeof input.note === 'string') entry.note = input.note.trim().slice(0, 4000);
    if (HIGHLIGHT_COLORS.has(input.color)) entry.color = input.color;
    entry.updatedAt = now();
    writeJson(highlightsFile, all);
    changed();
    return entry;
  });

  ctx.handle('highlight-delete', input => {
    const item = itemFor(input && input.key);
    const all = getHighlights();
    const list = Array.isArray(all[item.id]) ? all[item.id] : [];
    const kept = list.filter(h => h.id !== (input && input.id));
    if (kept.length === list.length) throw new Error('Highlight not found.');
    all[item.id] = kept;
    writeJson(highlightsFile, all);
    changed();
    return { removed: 1 };
  });

  // Manual trigger for extracting missing text copies
  ctx.handle('extract-missing', async () => runAutoExtract(true));

  // Local Neural TTS (Kokoro EN + Silero RU) & Optional Remote TTS proxy
  ctx.handle('tts-local-status', () => localTts.getStatus());
  ctx.handle('tts-local-install', input => {
    void localTts.install(input?.language ?? 'en', () => changed()).catch(() => {});
    return localTts.getStatus();
  });
  ctx.handle('tts-local-install-gpu', () => {
    void localTts.installGpu(() => changed()).catch(() => {});
    return localTts.getStatus();
  });

  ctx.handle('tts-speak', async input => {
    const settings = getSettings();
    const text = String((input && input.text) || '').trim();
    if (!text) throw new Error('No text to speak.');
    if (text.length > 4000) throw new Error('Text chunk is too long for one TTS request.');
    const speed = typeof input.speed === 'number' && Number.isFinite(input.speed) ? Math.max(0.5, Math.min(2.5, input.speed)) : 1;
    const requestedEngine = input && input.engine;

    if (requestedEngine === 'local' || (!requestedEngine && localTts.isInstalled())) {
      const language = localLanguage(input?.language);
      return localTts.speak({
        text, language,
        voice: localVoices(settings)[language],
        enVoice: String((input && input.enVoice) || settings.ttsEnVoice || 'af_heart'),
        ruVoice: String((input && input.ruVoice) || settings.ttsRuVoice || 'xenia'),
        speed,
      });
    }

    const endpoint = String(settings.ttsUrl || '').trim();
    if (!endpoint) throw new Error('No neural TTS endpoint is configured in Library settings.');
    let parsedUrl;
    try { parsedUrl = new URL(endpoint); } catch { throw new Error('The configured TTS URL is not a valid URL.'); }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('TTS URL must use http or https.');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.ttsApiKey) headers.Authorization = `Bearer ${settings.ttsApiKey}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: settings.ttsModel || 'kokoro',
        voice: String((input && input.voice) || settings.ttsVoice || 'af_heart'),
        input: text,
        speed,
        response_format: 'mp3',
      }),
    });
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`TTS server answered ${response.status}${errBody ? `: ${errBody.slice(0, 140)}` : ''}`);
    }
    const buf = Buffer.from(await response.arrayBuffer());
    const mimeType = (response.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim();
    return { mimeType, data: buf.toString('base64') };
  });

  /** A lesson was started from the Library for this item: link them right away. */
  ctx.handle('lesson-started', input => {
    const item = itemFor(input && input.key);
    const chatId = String((input && input.chatId) || '');
    if (!/^[A-Za-z0-9_-]+$/.test(chatId)) throw new Error('Invalid lesson id.');
    recordRead(item, chatId, {});
    return { linked: chatId };
  });

  ctx.handle('inbox-add', input => {
    const parsed = classifyInbox(input && input.text);
    const inbox = getInbox();
    if (inbox.some(entry => entry.value === parsed.value)) throw new Error('That is already in your inbox.');
    const entry = { id: shortId(`inbox:${parsed.value}:${Date.now()}`), ...parsed, addedAt: now(), status: 'new' };
    inbox.unshift(entry);
    writeJson(inboxFile, inbox);
    changed();
    return entry;
  });
  ctx.handle('inbox-set', input => {
    if (!input || !['new', 'started', 'done'].includes(input.status)) throw new Error('Unknown inbox status.');
    const inbox = getInbox();
    const entry = inbox.find(candidate => candidate.id === input.id);
    if (!entry) throw new Error('That inbox item no longer exists.');
    entry.status = input.status;
    writeJson(inboxFile, inbox);
    changed();
    return entry;
  });
  ctx.handle('inbox-remove', input => {
    const inbox = getInbox();
    const kept = inbox.filter(candidate => candidate.id !== (input && input.id));
    if (kept.length === inbox.length) throw new Error('That inbox item no longer exists.');
    writeJson(inboxFile, kept);
    changed();
    return { removed: 1 };
  });
  ctx.handle('inbox-import-bookmarks', () => {
    const inbox = getInbox();
    const known = new Set(inbox.map(entry => entry.value));
    for (const subject of library(false).subjects) for (const link of subject.links) known.add(link.url);
    const fresh = [];
    for (const bookmark of readWatchBookmarks()) {
      if (known.has(bookmark.url)) continue;
      known.add(bookmark.url);
      let host = '';
      try { host = new URL(bookmark.url).hostname; } catch { continue; }
      fresh.push({ id: shortId(`inbox:${bookmark.url}`), kind: VIDEO_HOSTS.test(host) ? 'video' : 'link', title: bookmark.title.replace(/^\(\d+\)\s+/, '').slice(0, 160), value: bookmark.url, from: bookmark.subject, addedAt: now(), status: 'new' });
    }
    if (fresh.length) { writeJson(inboxFile, [...fresh, ...inbox]); changed(); }
    return { added: fresh.length };
  });

  ctx.handle('settings-get', () => ({ ...getSettings(), defaultLibrary }));
  ctx.handle('settings-set', input => {
    const current = getSettings();
    const next = { ...current };
    if (input && Object.prototype.hasOwnProperty.call(input, 'libraryDir')) {
      const libraryDir = String(input.libraryDir || '').trim() || defaultLibrary;
      if (!fs.existsSync(libraryDir) || !fs.statSync(libraryDir).isDirectory()) throw new Error('No folder exists at that path.');
      next.libraryDir = libraryDir;
    }
    if (input && typeof input.autoExtract === 'boolean') next.autoExtract = input.autoExtract;
    if (input && typeof input.ttsUrl === 'string') next.ttsUrl = input.ttsUrl.trim();
    if (input && typeof input.ttsApiKey === 'string') next.ttsApiKey = input.ttsApiKey.trim();
    if (input && typeof input.ttsModel === 'string') next.ttsModel = input.ttsModel.trim() || 'kokoro';
    if (input && typeof input.ttsVoice === 'string') next.ttsVoice = input.ttsVoice.trim() || 'af_heart';
    if (input && typeof input.ttsEnVoice === 'string') next.ttsEnVoice = input.ttsEnVoice.trim() || 'af_heart';
    if (input && typeof input.ttsRuVoice === 'string') next.ttsRuVoice = input.ttsRuVoice.trim() || 'xenia';
    if (input?.ttsLocalVoice) {
      const { language, voice } = input.ttsLocalVoice;
      if (!Object.hasOwn(VOICE_LANGUAGES, language) || !VOICE_LANGUAGES[language].voices.some(([id]) => id === voice)) {
        throw new Error('Choose a voice for that language.');
      }
      if (language === 'en') next.ttsEnVoice = voice;
      else if (language === 'ru') next.ttsRuVoice = voice;
      else next.ttsLocalVoices = { ...current.ttsLocalVoices, [language]: voice };
    }
    writeJson(settingsFile, next);
    scanCache = null;
    changed();
    if (next.autoExtract) void runAutoExtract(false).catch(() => {});
    return next;
  });
};

// Exposed for tests only; the host uses activate().
exports._internals = { scanLibrary, textIndex, classifyInbox, readWatchBookmarks, cleanTitle, extractBookToMarkdown, loadEbook };
