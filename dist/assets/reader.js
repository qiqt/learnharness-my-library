// PDF and ebook reader.
import { createTtsController, buildRangesForSpan, paintPdfOverlay, localVoiceLanguage } from './tts.js';

const RANGE_CHUNK = 262144;
const QUOTE_LIMIT = 4000;
const PDF_KEEP_RADIUS = 12;
const PDF_RENDER_BUFFER = 2;
const HIGHLIGHT_COLORS = ['yellow', 'green', 'blue', 'pink'];

const el = (doc, tag, className, text) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const errorText = error => (error && error.message ? error.message : String(error));
const unitShort = unit => (unit === 'page' ? 'p.' : 'part');

let pdfjsPromise = null;
function loadPdfjs(win) {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const base = new URL('./pdfjs/', import.meta.url);
      const pdfjs = await import(new URL('pdf.min.js', base).href);
      const workerUrl = new URL('pdf.worker.min.js', base).href;
      try {
        const response = await win.fetch(workerUrl);
        if (!response.ok) throw new Error(`worker ${response.status}`);
        pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([await response.text()], { type: 'text/javascript' }));
      } catch {
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      }
      return { pdfjs, fonts: new URL('standard_fonts/', base).href, wasm: new URL('wasm/', base).href, iccs: new URL('iccs/', base).href };
    })();
    pdfjsPromise.catch(() => { pdfjsPromise = null; });
  }
  return pdfjsPromise;
}

const decodeBase64 = data => {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/** Resolve a PDF outline tree into flat { title, level, position } entries. */
async function resolvePdfOutline(pdfDoc, items, level = 1, out = []) {
  if (!Array.isArray(items) || out.length >= 400) return out;
  for (const item of items) {
    if (out.length >= 400) break;
    let position = null;
    try {
      let dest = item.dest;
      if (typeof dest === 'string') dest = await pdfDoc.getDestination(dest);
      if (Array.isArray(dest) && dest[0]) {
        const idx = await pdfDoc.getPageIndex(dest[0]);
        if (Number.isInteger(idx) && idx >= 0) position = idx + 1;
      }
    } catch { /* broken destination */ }
    const title = String(item.title || '').replace(/\s+/g, ' ').trim();
    if (title && position) out.push({ title, level: Math.min(4, level), position });
    if (item.items && item.items.length) await resolvePdfOutline(pdfDoc, item.items, level + 1, out);
  }
  return out;
}

/** Highlight all occurrences of `needle` inside a DOM container using <mark> or CSS Highlights. */
function highlightMatchesInContainer(win, container, needle) {
  const doc = win.document;
  // Clear previous inline marks
  for (const old of [...container.querySelectorAll('mark.mylib-inline-mark')]) {
    const parent = old.parentNode;
    if (parent) { parent.replaceChild(doc.createTextNode(old.textContent || ''), old); parent.normalize(); }
  }
  if (!needle || needle.length < 2) return null;
  const lowerNeedle = needle.toLowerCase();
  const walker = doc.createTreeWalker(container, 4 /* SHOW_TEXT */);
  const nodes = [];
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue && node.nodeValue.toLowerCase().includes(lowerNeedle)) nodes.push(node);
  }
  let firstMark = null;
  for (const textNode of nodes) {
    const val = textNode.nodeValue;
    const lower = val.toLowerCase();
    let idx = 0;
    const frag = doc.createDocumentFragment();
    let at = lower.indexOf(lowerNeedle, idx);
    while (at >= 0) {
      if (at > idx) frag.append(doc.createTextNode(val.slice(idx, at)));
      const mark = doc.createElement('mark');
      mark.className = 'mylib-inline-mark';
      mark.textContent = val.slice(at, at + needle.length);
      if (!firstMark) firstMark = mark;
      frag.append(mark);
      idx = at + needle.length;
      at = lower.indexOf(lowerNeedle, idx);
    }
    if (idx < val.length) frag.append(doc.createTextNode(val.slice(idx)));
    textNode.parentNode.replaceChild(frag, textNode);
  }
  return firstMark;
}

/** Highlight saved highlight quotes inside an EPUB/FB2/text container. */
function paintSavedHighlightsInDom(doc, container, pageHighlights) {
  for (const old of [...container.querySelectorAll('mark.mylib-saved-mark')]) {
    const parent = old.parentNode;
    if (parent) { parent.replaceChild(doc.createTextNode(old.textContent || ''), old); parent.normalize(); }
  }
  if (!pageHighlights || !pageHighlights.length) return;
  for (const hl of pageHighlights) {
    const snippet = hl.text.trim().slice(0, 120);
    if (snippet.length < 4) continue;
    const lowerSnippet = snippet.toLowerCase();
    const walker = doc.createTreeWalker(container, 4 /* SHOW_TEXT */);
    let node;
    while ((node = walker.nextNode())) {
      const val = node.nodeValue || '';
      const at = val.toLowerCase().indexOf(lowerSnippet);
      if (at < 0) continue;
      const frag = doc.createDocumentFragment();
      if (at > 0) frag.append(doc.createTextNode(val.slice(0, at)));
      const mark = doc.createElement('mark');
      mark.className = `mylib-saved-mark is-${hl.color || 'yellow'}`;
      mark.title = hl.note || 'Saved highlight';
      mark.textContent = val.slice(at, at + snippet.length);
      frag.append(mark);
      if (at + snippet.length < val.length) frag.append(doc.createTextNode(val.slice(at + snippet.length)));
      node.parentNode.replaceChild(frag, node);
      break;
    }
  }
}

/** Highlight search occurrences on a rendered PDF sheet's text layer. */
function paintPdfSearchHits(sheetEl, searchLayerEl, textLayerEl, needle) {
  if (!sheetEl || !searchLayerEl || !textLayerEl) return;
  searchLayerEl.replaceChildren();
  if (!needle || needle.length < 2) return;
  const doc = sheetEl.ownerDocument;
  const lowerNeedle = needle.toLowerCase();
  const walker = doc.createTreeWalker(textLayerEl, 4 /* SHOW_TEXT */);
  const pieces = [];
  let full = '';
  let node;
  while ((node = walker.nextNode())) {
    const raw = node.nodeValue || '';
    if (!raw) continue;
    if (full && !/\s$/.test(full) && !/^\s/.test(raw)) full += ' ';
    const start = full.length;
    full += raw;
    pieces.push({ node, start, end: full.length, block: textLayerEl });
  }
  const lowerFull = full.toLowerCase();
  const allRanges = [];
  let from = 0;
  while (from < lowerFull.length && allRanges.length < 60) {
    const at = lowerFull.indexOf(lowerNeedle, from);
    if (at < 0) break;
    allRanges.push(...buildRangesForSpan(pieces, at, at + needle.length, doc));
    from = at + needle.length;
  }
  if (allRanges.length) paintPdfOverlay(sheetEl, searchLayerEl, allRanges, 'mylib-search-box');
}

export function mountReader({ root, ctx, key, signal, startLesson, sendToExistingLesson, exportHighlightsToFlashcards, onLeave }) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const abort = new AbortController();
  const live = () => !signal.aborted && !abort.signal.aborted;

  root.className = 'mylib mylib-reading';
  root.replaceChildren();

  const button = (label, onClick, className = 'mylib-btn') => {
    const node = el(doc, 'button', className, label);
    node.type = 'button';
    node.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); onClick(node); });
    return node;
  };
  const actionButton = (label, busyLabel, run, className, onError) => button(label, async node => {
    if (node.disabled) return;
    node.disabled = true;
    node.textContent = busyLabel;
    try { await run(); } catch (error) { if (live()) (onError || fail)(error); }
    finally { if (node.isConnected) { node.disabled = false; node.textContent = label; } }
  }, className);

  // Sticky header (top bar + collapsible TTS bar stacked cleanly at any width)
  const stickyHead = el(doc, 'div', 'mylib-sticky-head');
  const bar = el(doc, 'div', 'mylib-rbar');
  const title = el(doc, 'div', 'mylib-rtitle', 'Opening…');
  const nav = el(doc, 'div', 'mylib-rnav');
  bar.append(button('← Library', () => leave(), 'mylib-btn'), title, nav);

  // Collapsible TTS bar
  const ttsBar = el(doc, 'div', 'mylib-ttsbar');
  ttsBar.hidden = true;
  stickyHead.append(bar, ttsBar);

  // Status banner
  const status = el(doc, 'div', 'mylib-message');
  status.hidden = true;
  status.setAttribute('role', 'status');

  // Main body: Sidebar + Reading Stage
  const body = el(doc, 'div', 'mylib-rbody');
  const sidebar = el(doc, 'aside', 'mylib-sidebar');
  sidebar.hidden = true;
  const sideTabs = el(doc, 'div', 'mylib-sidetabs');
  const sideContent = el(doc, 'div', 'mylib-sidecontent');
  sidebar.append(sideTabs, sideContent);

  const stage = el(doc, 'div', 'mylib-stage');
  stage.tabIndex = 0;
  stage.setAttribute('aria-label', 'Page');
  body.append(sidebar, stage);

  // Floating zoom % tip (shown briefly only when zoom changes)
  const zoomTip = el(doc, 'div', 'mylib-zoom-tip');
  zoomTip.setAttribute('role', 'status');
  zoomTip.setAttribute('aria-live', 'polite');

  // Bottom sticky Ask bar
  const ask = el(doc, 'form', 'mylib-ask');
  root.append(stickyHead, status, body, ask, zoomTip);

  let headObserver = null;
  const syncHeadHeight = () => {
    const h = Math.ceil(stickyHead.getBoundingClientRect().height || 50);
    root.style.setProperty('--mylib-head-h', `${h + 4}px`);
  };
  if (typeof win.ResizeObserver === 'function') {
    headObserver = new win.ResizeObserver(syncHeadHeight);
    headObserver.observe(stickyHead);
  }

  // Reader state
  let info = null;
  let mode = 'text'; // 'pdf' | 'ebook' | 'text'
  let position = 1;
  let total = 1;
  let unit = 'page';
  let scrollRatio = 0;
  let zoom = 1;
  let quote = '';
  let quoteRects = null;
  let quotePosition = 1;
  let quoteAnchor = null;
  let selectedColor = 'yellow';
  let cropActive = false;
  let croppedImage = null; // { data: base64, mimeType: 'image/png', dataUrl, page }
  let activeSideTab = null; // null | 'toc' | 'search' | 'highlights'
  let outline = []; // [{ title, level, position }]
  let highlights = [];
  let selectedHighlightIds = new Set();
  let searchQuery = '';
  let searchResults = []; // [{ position, unit, excerpt, sectionTitle? }]
  let searchIndex = -1;
  let searching = false;

  // PDF continuous-scroll state
  let pdfDoc = null;
  let loadingTask = null;
  let pdfAspect = 1.35; // height / width fallback for unvisited pages
  let pdfPageWidth = 760;
  let pdfSlots = new Map(); // pageNum -> { slot, sheet, canvas, hlLayer, searchLayer, ttsLayer, textLayer, cropLayer, status: 'idle'|'rendering'|'ready', renderTask, textTask, scan }
  let pdfObserver = null;
  let pdfPagesWrap = null;
  let programmaticScroll = false;

  // Non-PDF state
  let renderSeq = 0;
  let textNeighbours = { previous: null, next: null };
  let ebookImageCache = new Map(); // ref -> dataUrl
  let scanPage = false;

  let saveTimer = 0;
  let resizeTimer = 0;
  let scrollTimer = 0;
  let zoomTipTimer = 0;
  let zoomRenderTimer = 0;

  const tell = (text, tone = 'info') => {
    status.hidden = !text;
    status.textContent = text || '';
    status.className = `mylib-message${tone === 'error' ? ' is-error' : ''}`;
    status.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  };
  const fail = error => { if (live()) tell(errorText(error), 'error'); };

  // Navigation controls
  const sideTocBtn = button('Contents', () => toggleSidebar('toc'), 'mylib-btn is-quiet');
  const sideSearchBtn = button('Search', () => toggleSidebar('search'), 'mylib-btn is-quiet');
  const sideHlBtn = button('Highlights', () => toggleSidebar('highlights'), 'mylib-btn is-quiet');
  const cropBtn = button('Select area', () => toggleCrop(), 'mylib-btn is-quiet');
  cropBtn.title = 'Drag a box on any PDF page to ask the teacher about a diagram, table, or scanned section';
  const listenBtn = button('Listen', () => toggleTtsBar(), 'mylib-btn is-quiet');
  listenBtn.title = 'Read aloud and highlight the current sentence';

  const pageInput = el(doc, 'input', 'mylib-input mylib-pageinput');
  pageInput.type = 'text';
  pageInput.inputMode = 'numeric';
  pageInput.setAttribute('aria-label', 'Go to page');
  const ofLabel = el(doc, 'span', 'mylib-meta');
  const previous = button('◀', () => step(-1));
  previous.setAttribute('aria-label', 'Previous page');
  const next = button('▶', () => step(1));
  next.setAttribute('aria-label', 'Next page');
  const zoomOut = button('−', () => setZoom(zoom - 0.1));
  zoomOut.setAttribute('aria-label', 'Zoom out');
  zoomOut.title = 'Zoom out (Ctrl − / Ctrl + scroll)';
  const zoomIn = button('+', () => setZoom(zoom + 0.1));
  zoomIn.setAttribute('aria-label', 'Zoom in');
  zoomIn.title = 'Zoom in (Ctrl + / Ctrl + scroll)';
  const modeButton = button('Show as text', () => toggleMode(), 'mylib-btn');
  const openButton = actionButton('Open file', 'Opening…', () => ctx.call('open', { key }), 'mylib-btn is-quiet', fail);

  pageInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const wanted = Number.parseInt(pageInput.value, 10);
    if (Number.isInteger(wanted)) goTo(wanted); else pageInput.value = String(position);
  });
  pageInput.addEventListener('blur', () => { pageInput.value = String(position); });

  const updateNav = () => {
    pageInput.value = String(position);
    ofLabel.textContent = `of ${total}`;
    previous.disabled = mode === 'text' ? textNeighbours.previous === null : position <= 1;
    next.disabled = mode === 'text' ? textNeighbours.next === null : position >= total;
    const canSwitchPdfText = Boolean(info && info.pdf && info.text && info.text.unit === 'page');
    const canSwitchEbookText = Boolean(info && info.ebook && info.text && !info.pdf);
    modeButton.hidden = !(canSwitchPdfText || canSwitchEbookText);
    modeButton.textContent = mode === 'text' ? (info && info.pdf ? 'Show the page' : 'Show with pictures') : 'Show as text';
    zoomOut.hidden = false;
    zoomIn.hidden = false;
    zoomOut.disabled = zoom <= 0.5;
    zoomIn.disabled = zoom >= 2.8;
    cropBtn.hidden = mode !== 'pdf';
    cropBtn.classList.toggle('is-active', cropActive);
    sideTocBtn.classList.toggle('is-active', activeSideTab === 'toc');
    sideSearchBtn.classList.toggle('is-active', activeSideTab === 'search');
    sideHlBtn.classList.toggle('is-active', activeSideTab === 'highlights');
    sideHlBtn.textContent = highlights.length ? `Highlights (${highlights.length})` : 'Highlights';
    listenBtn.classList.toggle('is-active', !ttsBar.hidden || tts.isPlaying());
    if (activeSideTab === 'toc') updateActiveTocItem();
  };

  // Detect LearnHarness's real scroll container ([data-plugin-view-scroll] or nearest overflow-y ancestor; null => window).
  const findScrollHost = () => {
    const marked = root.closest && root.closest('[data-plugin-view-scroll]');
    if (marked) return marked;
    for (let node = root.parentElement; node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) {
      const oy = win.getComputedStyle(node).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return node;
    }
    return null;
  };
  const scrollHost = findScrollHost();
  const scrollTarget = scrollHost || win;
  const getScrollTop = () => (scrollHost ? scrollHost.scrollTop : win.scrollY);
  const getScrollHeight = () => (scrollHost ? scrollHost.scrollHeight : doc.documentElement.scrollHeight);
  const getViewportHeight = () => (scrollHost ? scrollHost.clientHeight : win.innerHeight);
  const scrollToTop = (top, smooth = false) => {
    scrollTarget.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
  };
  const scrollByDelta = (dy, smooth = false) => {
    scrollTarget.scrollBy({ top: dy, behavior: smooth ? 'smooth' : 'auto' });
  };

  let savedTtsSentence = 0;

  const computeScrollRatio = () => {
    if (mode === 'pdf') {
      const entry = pdfSlots.get(position);
      if (!entry) return 0;
      const rect = entry.slot.getBoundingClientRect();
      const headBottom = stickyHead.getBoundingClientRect().bottom;
      if (rect.height <= 0) return 0;
      return Math.max(0, Math.min(1, (headBottom - rect.top) / rect.height));
    }
    const maxScroll = Math.max(0, getScrollHeight() - getViewportHeight());
    return maxScroll > 0 ? Math.max(0, Math.min(1, getScrollTop() / maxScroll)) : 0;
  };

  const savePosition = (immediate = false) => {
    if (!info) return;
    scrollRatio = computeScrollRatio();
    const payload = {
      key, position, total, unit,
      scroll: Number(scrollRatio.toFixed(4)),
      ttsSentence: savedTtsSentence,
    };
    win.clearTimeout(saveTimer);
    if (immediate) {
      ctx.call('reader-position', payload).catch(() => {});
    } else {
      saveTimer = win.setTimeout(() => { ctx.call('reader-position', payload).catch(() => {}); }, 450);
    }
  };

  // TTS (Read Aloud)
  const ttsPlayBtn = button('▶ Play', () => { tts.togglePlay(); if (tts.isPaused()) savePosition(true); }, 'mylib-btn is-primary is-compact');
  const ttsStopBtn = button('■ Stop', () => { tts.stop(); savePosition(true); }, 'mylib-btn is-quiet');
  const ttsPrevBtn = button('⏮', () => tts.jumpSentence(-1), 'mylib-btn is-quiet');
  ttsPrevBtn.title = 'Previous sentence';
  const ttsNextBtn = button('⏭', () => tts.jumpSentence(1), 'mylib-btn is-quiet');
  ttsNextBtn.title = 'Next sentence';

  const ttsSpeedSelect = el(doc, 'select', 'mylib-select');
  ttsSpeedSelect.setAttribute('aria-label', 'Reading speed');
  for (const s of [0.75, 1, 1.15, 1.25, 1.5, 1.75, 2]) {
    const opt = el(doc, 'option', '', `${s}×`);
    opt.value = String(s);
    if (s === 1) opt.selected = true;
    ttsSpeedSelect.append(opt);
  }
  ttsSpeedSelect.addEventListener('change', () => tts.setRate(Number(ttsSpeedSelect.value)));

  const ttsVoiceSelect = el(doc, 'select', 'mylib-select mylib-voice-select');
  ttsVoiceSelect.setAttribute('aria-label', 'Speech voice');
  const populateVoices = () => {
    const prev = ttsVoiceSelect.value || 'auto';
    ttsVoiceSelect.replaceChildren();
    const autoOpt = el(doc, 'option', '', 'Automatic voice');
    autoOpt.value = 'auto';
    ttsVoiceSelect.append(autoOpt);
    const voices = win.speechSynthesis && win.speechSynthesis.getVoices ? win.speechSynthesis.getVoices() : [];
    for (const v of voices) {
      const opt = el(doc, 'option', '', `${v.name} (${v.lang})`);
      opt.value = v.voiceURI || v.name;
      ttsVoiceSelect.append(opt);
    }
    ttsVoiceSelect.value = prev;
  };
  populateVoices();
  if (win.speechSynthesis && typeof win.speechSynthesis.addEventListener === 'function') {
    win.speechSynthesis.addEventListener('voiceschanged', populateVoices);
  }
  ttsVoiceSelect.addEventListener('change', () => tts.setVoice(ttsVoiceSelect.value));

  const ttsEngineSelect = el(doc, 'select', 'mylib-select');
  ttsEngineSelect.setAttribute('aria-label', 'Speech engine');

  let localTtsStatus = { languages: {}, installed: false, installing: false };
  let installPollTimer = 0;
  let installingLanguage = null;
  let readingLanguage = 'auto';
  let bookLanguage = '';
  let localVoices = {};

  const languageFor = text => readingLanguage !== 'auto' ? readingLanguage : bookLanguage || localVoiceLanguage(text);
  const controlLanguage = () => {
    if (readingLanguage !== 'auto' || bookLanguage) return languageFor('');
    const text = mode === 'pdf' ? pdfSlots.get(position)?.textLayer : stage.querySelector('.mylib-text, .mylib-ebook');
    return languageFor(text?.textContent?.slice(0, 1000) || '');
  };
  const readingLanguageSelect = el(doc, 'select', 'mylib-select');
  readingLanguageSelect.setAttribute('aria-label', 'Reading language');
  const readingLanguageLabel = el(doc, 'label', 'mylib-tts-setting');
  readingLanguageLabel.append(el(doc, 'span', 'mylib-meta', 'Reading language'), readingLanguageSelect);

  const localVoiceSelect = el(doc, 'select', 'mylib-select');
  localVoiceSelect.setAttribute('aria-label', 'Local voice');
  const localVoiceNotice = el(doc, 'span', 'mylib-meta');
  localVoiceNotice.hidden = true;

  const syncReadingLanguage = () => {
    const name = localTtsStatus.languages?.[bookLanguage]?.name;
    const auto = el(doc, 'option', '', name ? `Use book language · ${name}` : 'Automatic');
    auto.value = 'auto';
    readingLanguageSelect.replaceChildren(auto);
    for (const [language, spec] of Object.entries(localTtsStatus.languages || {})) {
      const option = el(doc, 'option', '', spec.name);
      option.value = language;
      readingLanguageSelect.append(option);
    }
    readingLanguageSelect.value = readingLanguage;
  };

  const syncVoiceSelection = () => {
    const engine = ttsEngineSelect.value;
    const language = controlLanguage();
    const spec = localTtsStatus.languages?.[language];
    ttsVoiceSelect.hidden = engine !== 'system';
    localVoiceSelect.hidden = engine !== 'local' || !spec?.installed;
    localVoiceNotice.hidden = engine !== 'local' || !spec || spec.installed;
    localVoiceNotice.textContent = spec ? `Using a system voice for ${spec.name}` : '';
    localVoiceSelect.replaceChildren();
    if (spec?.installed) {
      for (const [id, label] of spec.voices) {
        const option = el(doc, 'option', '', label);
        option.value = id;
        localVoiceSelect.append(option);
      }
      const preferred = localVoices[language];
      localVoiceSelect.value = spec.voices.some(([id]) => id === preferred) ? preferred : spec.voices[0][0];
    }
    tts.setEngine(engine);
  };

  readingLanguageSelect.addEventListener('change', async () => {
    const previous = readingLanguage;
    readingLanguage = readingLanguageSelect.value;
    readingLanguageSelect.disabled = true;
    syncVoiceSelection();
    tts.refreshVoice();
    try {
      await ctx.call('reader-language', { key, language: readingLanguage });
    } catch (error) {
      readingLanguage = previous;
      readingLanguageSelect.value = previous;
      syncVoiceSelection();
      tts.refreshVoice();
      if (live()) fail(error);
    } finally {
      readingLanguageSelect.disabled = false;
    }
  });

  localVoiceSelect.addEventListener('change', async () => {
    const language = controlLanguage();
    const voice = localVoiceSelect.value;
    const previous = localVoices[language];
    localVoices[language] = voice;
    localVoiceSelect.disabled = true;
    try {
      await ctx.call('settings-set', { ttsLocalVoice: { language, voice } });
      if (live()) tts.refreshVoice();
    } catch (error) {
      localVoices[language] = previous;
      syncVoiceSelection();
      if (live()) fail(error);
    } finally {
      localVoiceSelect.disabled = false;
    }
  });

  const syncVoiceInstallButton = () => {
    installVoicesBtn.disabled = installLanguageSelect.disabled || !installLanguageSelect.value;
    const spec = localTtsStatus.languages?.[installLanguageSelect.value];
    installNote.hidden = !spec || spec.pack !== 'en' || installLanguageSelect.disabled;
  };

  const syncTtsControls = () => {
    const prev = ttsEngineSelect.value;
    ttsEngineSelect.replaceChildren();
    if (localTtsStatus.installed) {
      const opt = el(doc, 'option', '', 'Local voices');
      opt.value = 'local';
      ttsEngineSelect.append(opt);
    }
    if (info && info.ttsConfigured) {
      const opt = el(doc, 'option', '', 'Speech service');
      opt.value = 'remote';
      ttsEngineSelect.append(opt);
    }
    const sysOpt = el(doc, 'option', '', 'System voice');
    sysOpt.value = 'system';
    ttsEngineSelect.append(sysOpt);

    const allowed = [...ttsEngineSelect.options].map(o => o.value);
    ttsEngineSelect.value = allowed.includes(prev) ? prev : allowed[0];
    ttsEngineSelect.hidden = allowed.length <= 1;
    const selection = installLanguageSelect.value;
    const available = Object.entries(localTtsStatus.languages || {}).filter(([, spec]) => !spec.installed);
    const placeholder = el(doc, 'option', '', 'Add a language…');
    placeholder.value = '';
    installLanguageSelect.replaceChildren(placeholder);
    for (const [language, spec] of available) {
      const option = el(doc, 'option', '', `${spec.name} (${spec.pack === 'en' ? 'Kokoro' : 'Silero'})`);
      option.value = language;
      installLanguageSelect.append(option);
    }
    installLanguageSelect.value = available.some(([language]) => language === selection) ? selection : '';
    installLanguageSelect.hidden = available.length === 0;
    installLanguageSelect.disabled = localTtsStatus.installing;
    installVoicesBtn.hidden = installLanguageSelect.hidden;
    installVoicesBtn.textContent = localTtsStatus.installing && installingLanguage && installingLanguage !== 'gpu'
      ? `${localTtsStatus.stage || 'Installing…'} ${localTtsStatus.progress || 0}%`
      : 'Install voices';
    syncVoiceInstallButton();
    ttsGpuBtn.hidden = !(localTtsStatus.gpuName && localTtsStatus.canEnableGpu);
    ttsGpuBtn.disabled = localTtsStatus.installing;
    ttsGpuBtn.textContent = localTtsStatus.installing && installingLanguage === 'gpu'
      ? `${localTtsStatus.stage || 'Enabling GPU…'} ${localTtsStatus.progress || 0}%`
      : 'Enable GPU (CUDA)';
    syncReadingLanguage();
    syncVoiceSelection();
  };

  const pollLocalInstall = () => {
    win.clearTimeout(installPollTimer);
    if (!live()) return;
    ctx.call('tts-local-status').then(st => {
      if (!live()) return;
      localTtsStatus = st;
      if (st.installing) {
        syncTtsControls();
        installPollTimer = win.setTimeout(pollLocalInstall, 1200);
        return;
      }

      const completed = installingLanguage;
      installingLanguage = null;
      syncTtsControls();
      if (st.error) {
        tell(st.error, 'error');
      } else if (completed === 'gpu' && st.gpuEnabled) {
        tell('GPU acceleration is ready.');
      } else if (st.languages?.[completed]?.installed) {
        ttsEngineSelect.value = 'local';
        syncVoiceSelection();
        tell(st.languages[completed].pack === 'en' ? 'Kokoro voices are ready.' : 'Russian voices are ready.');
      }
    }).catch(error => {
      if (live()) fail(error);
    });
  };

  const startVoiceInstall = async (operation, language) => {
    if (installingLanguage || localTtsStatus.installing) return;
    installingLanguage = language;
    try {
      localTtsStatus = await ctx.call(operation, { language });
      if (!live()) return;
      syncTtsControls();
      pollLocalInstall();
    } catch (error) {
      installingLanguage = null;
      if (live()) fail(error);
    }
  };

  const installLanguageSelect = el(doc, 'select', 'mylib-select');
  installLanguageSelect.setAttribute('aria-label', 'Language to install');
  installLanguageSelect.setAttribute('aria-describedby', 'mylib-voice-download-note');
  installLanguageSelect.addEventListener('change', syncVoiceInstallButton);
  const installVoicesBtn = button('Install voices', () => {
    if (installLanguageSelect.value) return startVoiceInstall('tts-local-install', installLanguageSelect.value);
  }, 'mylib-btn');
  installVoicesBtn.disabled = true;
  const installNote = el(doc, 'span', 'mylib-meta', 'One download for all five Kokoro languages.');
  installNote.id = 'mylib-voice-download-note';
  installNote.hidden = true;

  const ttsGpuBtn = button('Enable GPU (CUDA)', () => startVoiceInstall('tts-local-install-gpu', 'gpu'), 'mylib-btn');
  ttsGpuBtn.title = 'Use an NVIDIA GPU for installed local voices';
  ttsGpuBtn.hidden = true;

  ttsEngineSelect.addEventListener('change', syncVoiceSelection);

  const ttsProgressLabel = el(doc, 'span', 'mylib-meta mylib-tts-status', 'Ready');
  const ttsCloseBtn = button('✕', () => { tts.stop(); ttsBar.hidden = true; root.classList.remove('has-tts'); updateNav(); syncHeadHeight(); }, 'mylib-btn is-quiet');
  ttsCloseBtn.setAttribute('aria-label', 'Close read aloud');

  // Collapse voice settings on narrow screens.
  let ttsMoreOpen = (win.innerWidth || 1200) > 860;
  const ttsMore = el(doc, 'div', 'mylib-tts-more');
  const voiceInstaller = el(doc, 'div', 'mylib-tts-setting');
  voiceInstaller.append(installLanguageSelect, installVoicesBtn);
  ttsMore.append(readingLanguageLabel, ttsEngineSelect, localVoiceSelect, ttsVoiceSelect, localVoiceNotice, voiceInstaller, ttsGpuBtn, installNote);
  const ttsMoreBtn = button('▾ Voices', () => {
    ttsMoreOpen = !ttsMoreOpen;
    syncTtsMore();
  }, 'mylib-btn is-quiet mylib-tts-toggle');
  ttsMoreBtn.setAttribute('aria-expanded', String(ttsMoreOpen));
  function syncTtsMore() {
    ttsMore.hidden = !ttsMoreOpen;
    ttsMoreBtn.textContent = ttsMoreOpen ? '▾ Voices' : '▸ Voices';
    ttsMoreBtn.setAttribute('aria-expanded', String(ttsMoreOpen));
    syncHeadHeight();
  }
  syncTtsMore();

  const ttsMain = el(doc, 'div', 'mylib-tts-main');
  ttsMain.append(ttsPlayBtn, ttsPrevBtn, ttsNextBtn, ttsStopBtn, ttsSpeedSelect, ttsMoreBtn, ttsProgressLabel, ttsCloseBtn);
  ttsBar.append(ttsMain, ttsMore);

  const ensurePdfPageReadyForTts = async pageNum => {
    const entry = pdfSlots.get(pageNum);
    if (!entry) return null;
    if (entry.status !== 'ready') await renderPdfPage(pageNum);
    return {
      kind: 'pdf',
      pageNum,
      container: entry.textLayer,
      sheetEl: entry.sheet,
      overlayEl: entry.ttsLayer,
    };
  };

  const tts = createTtsController(win, {
    getPageTarget: async () => {
      if (!live()) return null;
      if (mode === 'pdf') return ensurePdfPageReadyForTts(position);
      const article = stage.querySelector('.mylib-text, .mylib-ebook');
      return article ? { kind: 'dom', pageNum: position, container: article } : null;
    },
    advancePage: async () => {
      if (!live()) return false;
      if (mode === 'pdf') {
        if (position >= total) return false;
        position += 1;
        savedTtsSentence = 0;
        scrollToPdfPage(position, 0, true);
        updateNav();
        savePosition(true);
        await renderPdfPage(position);
        return true;
      }
      const target = mode === 'text' ? textNeighbours.next : (position < total ? position + 1 : null);
      if (target === null) return false;
      position = target;
      savedTtsSentence = 0;
      await showNonPdf();
      savePosition(true);
      return true;
    },
    onSentenceProgress: idx => {
      savedTtsSentence = idx;
      savePosition(true);
    },
    getSpeechLocale: text => localTtsStatus.languages?.[languageFor(text)]?.locale,
    hasLocalVoice: text => Boolean(localTtsStatus.languages?.[languageFor(text)]?.installed),
    speakNeural: (text, speed, engine) => ctx.call('tts-speak', {
      text, speed, engine, language: languageFor(text),
    }),
    onStateChange: st => {
      if (!live()) return;
      ttsPlayBtn.textContent = !st.playing ? '▶ Play' : (st.paused ? '▶ Resume' : '⏸ Pause');
      ttsStopBtn.disabled = !st.playing;
      ttsPrevBtn.disabled = !st.playing || st.sentenceIndex <= 0;
      ttsNextBtn.disabled = !st.playing || st.sentenceIndex >= st.sentenceCount - 1;
      ttsProgressLabel.textContent = st.playing
        ? `${unitShort(unit)} ${position} · ${st.sentenceIndex + 1}/${Math.max(1, st.sentenceCount)}`
        : (savedTtsSentence > 0 ? `Saved · ${unitShort(unit)} ${position} #${savedTtsSentence + 1}` : 'Ready');
      updateNav();
    },
    onError: msg => tell(msg, 'error'),
  });

  function toggleTtsBar() {
    ttsBar.hidden = !ttsBar.hidden;
    root.classList.toggle('has-tts', !ttsBar.hidden);
    if (!ttsBar.hidden) {
      populateVoices();
      syncVoiceSelection();
      syncTtsMore();
    } else {
      tts.stop();
    }
    updateNav();
    syncHeadHeight();
  }

  // Sidebar (Contents / Search / Highlights)
  const tabButtons = {
    toc: button('Contents', () => openSidebarTab('toc'), 'mylib-sidetab'),
    search: button('Search', () => openSidebarTab('search'), 'mylib-sidetab'),
    highlights: button('Highlights', () => openSidebarTab('highlights'), 'mylib-sidetab'),
  };
  const closeSideBtn = button('✕', () => { activeSideTab = null; sidebar.hidden = true; updateNav(); }, 'mylib-btn is-quiet mylib-sideclose');
  closeSideBtn.setAttribute('aria-label', 'Close sidebar');
  sideTabs.append(tabButtons.toc, tabButtons.search, tabButtons.highlights, closeSideBtn);

  function toggleSidebar(tab) {
    if (activeSideTab === tab) {
      activeSideTab = null;
      sidebar.hidden = true;
    } else {
      activeSideTab = tab;
      sidebar.hidden = false;
      renderSidebar();
    }
    updateNav();
  }
  function openSidebarTab(tab) {
    activeSideTab = tab;
    sidebar.hidden = false;
    renderSidebar();
    updateNav();
  }

  function updateActiveTocItem() {
    const items = [...sideContent.querySelectorAll('.mylib-toc-item')];
    if (!items.length) return;
    let active = null;
    for (const btn of items) {
      const p = Number(btn.dataset.pos);
      if (p <= position) active = btn;
    }
    for (const btn of items) btn.classList.toggle('is-current', btn === active);
  }

  function renderTocTab() {
    if (!outline.length) {
      sideContent.append(el(doc, 'p', 'mylib-empty', 'No table of contents was found in this book. Use Search to find a chapter.'));
      return;
    }
    const list = el(doc, 'div', 'mylib-toc-list');
    for (const entry of outline) {
      const item = el(doc, 'button', `mylib-toc-item is-lvl-${Math.min(4, entry.level || 1)}`);
      item.type = 'button';
      item.dataset.pos = String(entry.position);
      item.append(
        el(doc, 'span', 'mylib-toc-title', entry.title || entry.heading),
        el(doc, 'span', 'mylib-toc-pos', `${entry.position}`),
      );
      item.addEventListener('click', () => goTo(entry.position));
      list.append(item);
    }
    sideContent.append(list);
    updateActiveTocItem();
  }

  async function runBookSearch(query) {
    searchQuery = query.trim();
    searchIndex = -1;
    searchResults = [];
    if (searchQuery.length < 2) {
      clearPageSearchHighlights();
      renderSidebar();
      return;
    }
    searching = true;
    renderSidebar();
    try {
      const source = mode === 'ebook' ? 'ebook' : 'text';
      const res = await ctx.call('reader-search', { key, query: searchQuery, source });
      if (!live()) return;
      if (res.searchable) {
        searchResults = res.hits || [];
      } else if (pdfDoc) {
        // Fallback: scan PDF pages client-side when there is no text copy yet.
        const needle = searchQuery.toLowerCase();
        const hits = [];
        for (let p = 1; p <= pdfDoc.numPages && hits.length < 100; p += 1) {
          if (!live() || searchQuery.toLowerCase() !== needle) return;
          const page = await pdfDoc.getPage(p);
          const tc = await page.getTextContent();
          const body = tc.items.map(i => i.str || '').join(' ');
          const at = body.toLowerCase().indexOf(needle);
          if (at >= 0) {
            hits.push({
              position: p,
              unit: 'page',
              excerpt: body.slice(Math.max(0, at - 60), at + needle.length + 80).replace(/\s+/g, ' '),
            });
          }
        }
        searchResults = hits;
      }
    } catch (error) {
      fail(error);
    } finally {
      searching = false;
      if (live()) {
        renderSidebar();
        if (searchResults.length) jumpToSearchHit(0);
        else clearPageSearchHighlights();
      }
    }
  }

  function clearPageSearchHighlights() {
    if (mode === 'pdf') {
      for (const entry of pdfSlots.values()) entry.searchLayer.replaceChildren();
    } else {
      const article = stage.querySelector('.mylib-text, .mylib-ebook');
      if (article) highlightMatchesInContainer(win, article, '');
    }
  }

  function applySearchHighlightsOnVisible() {
    if (!searchQuery || searchQuery.length < 2) return;
    if (mode === 'pdf') {
      for (const entry of pdfSlots.values()) {
        if (entry.status === 'ready') paintPdfSearchHits(entry.sheet, entry.searchLayer, entry.textLayer, searchQuery);
      }
    } else {
      const article = stage.querySelector('.mylib-text, .mylib-ebook');
      if (article) {
        const first = highlightMatchesInContainer(win, article, searchQuery);
        if (first) try { first.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
      }
    }
  }

  function jumpToSearchHit(idx) {
    if (!searchResults.length) return;
    searchIndex = ((idx % searchResults.length) + searchResults.length) % searchResults.length;
    const hit = searchResults[searchIndex];
    goTo(hit.position, 0, () => applySearchHighlightsOnVisible());
    if (activeSideTab === 'search') {
      const items = [...sideContent.querySelectorAll('.mylib-search-hit')];
      items.forEach((n, i) => n.classList.toggle('is-current', i === searchIndex));
      const countEl = sideContent.querySelector('.mylib-search-count');
      if (countEl) countEl.textContent = `${searchIndex + 1} of ${searchResults.length}`;
    }
  }

  function renderSearchTab() {
    const form = el(doc, 'form', 'mylib-searchform');
    const input = el(doc, 'input', 'mylib-input');
    input.type = 'search';
    input.placeholder = 'Find in this book…';
    input.value = searchQuery;
    input.dataset.mylibSearch = '1';
    const goBtn = el(doc, 'button', 'mylib-btn', 'Find');
    goBtn.type = 'submit';
    form.append(input, goBtn);
    form.addEventListener('submit', e => { e.preventDefault(); void runBookSearch(input.value); });
    sideContent.append(form);

    if (searching) {
      sideContent.append(el(doc, 'p', 'mylib-empty', 'Searching…'));
      return;
    }
    if (searchQuery && searchQuery.length >= 2) {
      const navRow = el(doc, 'div', 'mylib-search-nav');
      const count = el(doc, 'span', 'mylib-meta mylib-search-count',
        searchResults.length ? `${Math.max(1, searchIndex + 1)} of ${searchResults.length}` : 'No matches');
      navRow.append(count);
      if (searchResults.length > 1) {
        navRow.append(
          button('◀', () => jumpToSearchHit(searchIndex - 1), 'mylib-btn is-quiet'),
          button('▶', () => jumpToSearchHit(searchIndex + 1), 'mylib-btn is-quiet'),
        );
      }
      navRow.append(button('Clear', () => { searchQuery = ''; searchResults = []; searchIndex = -1; clearPageSearchHighlights(); renderSidebar(); }, 'mylib-btn is-quiet'));
      sideContent.append(navRow);

      const list = el(doc, 'div', 'mylib-search-list');
      searchResults.forEach((hit, idx) => {
        const btn = el(doc, 'button', `mylib-search-hit${idx === searchIndex ? ' is-current' : ''}`);
        btn.type = 'button';
        btn.append(
          el(doc, 'div', 'mylib-search-meta', `${unitShort(hit.unit)} ${hit.position}${hit.sectionTitle ? ` · ${hit.sectionTitle}` : ''}`),
          el(doc, 'div', 'mylib-search-excerpt', `…${hit.excerpt}…`),
        );
        btn.addEventListener('click', () => jumpToSearchHit(idx));
        list.append(btn);
      });
      sideContent.append(list);
    } else {
      sideContent.append(el(doc, 'p', 'mylib-empty', 'Type at least 2 characters and press Enter to search the whole book.'));
    }
  }

  function formatHighlightsForLesson(list) {
    const lines = [`I saved these highlights while reading "${info.title}" from my library:`];
    for (const h of list) {
      lines.push(`\n- **${unitShort(h.unit)} ${h.position}:**\n> ${h.text.replace(/\n+/g, '\n> ')}${h.note ? `\nNote: ${h.note}` : ''}`);
    }
    lines.push('\nHelp me synthesize and deeply understand these passages, connect the key ideas, and quiz me on them.');
    return lines.join('\n');
  }

  function renderHighlightsTab() {
    if (!highlights.length) {
      sideContent.append(el(doc, 'p', 'mylib-empty', 'Select any text on a page and click "Save highlight" to keep passages and notes here.'));
      return;
    }
    const chosen = highlights.filter(h => selectedHighlightIds.has(h.id));
    const targetList = chosen.length ? chosen : highlights;
    const bulk = el(doc, 'div', 'mylib-hl-bulk');
    bulk.append(
      actionButton(chosen.length ? `Lesson (${chosen.length})` : 'Lesson from all', 'Starting…',
        () => startLesson(formatHighlightsForLesson(targetList), { key }), 'mylib-btn', fail),
      actionButton(chosen.length ? `Flashcards (${chosen.length})` : 'Make flashcards', 'Creating…', async () => {
        const res = await exportHighlightsToFlashcards(info.title, targetList, { key });
        if (res && res.message) tell(res.message);
      }, 'mylib-btn', fail),
    );
    sideContent.append(bulk);

    const list = el(doc, 'div', 'mylib-hl-list');
    for (const hl of highlights) {
      const card = el(doc, 'div', `mylib-hl-card is-${hl.color || 'yellow'}`);
      const head = el(doc, 'div', 'mylib-hl-head');
      const check = el(doc, 'input', 'mylib-hl-check');
      check.type = 'checkbox';
      check.checked = selectedHighlightIds.has(hl.id);
      check.setAttribute('aria-label', 'Select highlight');
      check.addEventListener('change', () => {
        if (check.checked) selectedHighlightIds.add(hl.id); else selectedHighlightIds.delete(hl.id);
        renderSidebar();
      });
      const jump = button(`${unitShort(hl.unit)} ${hl.position}`, () => goTo(hl.position), 'mylib-btn is-quiet mylib-hl-pos');
      const listenHl = button('▶', () => {
        ttsBar.hidden = false;
        root.classList.add('has-tts');
        populateVoices();
        syncTtsMore();
        const startReading = () => tts.startFromTextMatch(hl.text, null);
        if (hl.position !== position) goTo(hl.position, 0, startReading);
        else startReading();
        updateNav();
      }, 'mylib-btn is-quiet');
      listenHl.title = 'Listen from this highlight';
      const del = button('Delete', async () => {
        try {
          await ctx.call('highlight-delete', { key, id: hl.id });
          highlights = highlights.filter(x => x.id !== hl.id);
          selectedHighlightIds.delete(hl.id);
          repaintAllHighlights();
          renderSidebar();
          updateNav();
        } catch (error) { fail(error); }
      }, 'mylib-btn is-quiet');
      head.append(check, jump, listenHl, del);

      const quoteEl = el(doc, 'div', 'mylib-hl-quote', `“${hl.text.length > 220 ? `${hl.text.slice(0, 217)}…` : hl.text}”`);
      quoteEl.addEventListener('click', () => goTo(hl.position));

      const noteInput = el(doc, 'textarea', 'mylib-input mylib-hl-note');
      noteInput.rows = hl.note ? 2 : 1;
      noteInput.placeholder = 'Add a note…';
      noteInput.value = hl.note || '';
      noteInput.addEventListener('blur', async () => {
        const nextNote = noteInput.value.trim();
        if (nextNote === (hl.note || '')) return;
        try {
          const updated = await ctx.call('highlight-update', { key, id: hl.id, note: nextNote });
          hl.note = updated.note;
          repaintAllHighlights();
        } catch (error) { fail(error); }
      });

      card.append(head, quoteEl, noteInput);
      list.append(card);
    }
    sideContent.append(list);
  }

  function renderSidebar() {
    if (!activeSideTab) return;
    for (const [id, btn] of Object.entries(tabButtons)) btn.classList.toggle('is-active', id === activeSideTab);
    sideContent.replaceChildren();
    if (activeSideTab === 'toc') renderTocTab();
    else if (activeSideTab === 'search') renderSearchTab();
    else if (activeSideTab === 'highlights') renderHighlightsTab();
  }

  // Saved highlight painting on pages
  function paintPdfHighlightsForPage(pageNum) {
    const entry = pdfSlots.get(pageNum);
    if (!entry) return;
    entry.hlLayer.replaceChildren();
    const pageHls = highlights.filter(h => h.unit === 'page' && h.position === pageNum && Array.isArray(h.rects));
    for (const hl of pageHls) {
      for (const r of hl.rects) {
        const box = el(doc, 'div', `mylib-hl-box is-${hl.color || 'yellow'}`);
        box.style.left = `${r.x * 100}%`;
        box.style.top = `${r.y * 100}%`;
        box.style.width = `${r.w * 100}%`;
        box.style.height = `${r.h * 100}%`;
        if (hl.note) box.title = hl.note;
        entry.hlLayer.append(box);
      }
    }
  }

  function repaintAllHighlights() {
    if (mode === 'pdf') {
      for (const pageNum of pdfSlots.keys()) paintPdfHighlightsForPage(pageNum);
    } else {
      const article = stage.querySelector('.mylib-text, .mylib-ebook');
      if (article) {
        const pageHls = highlights.filter(h => h.position === position && h.unit === unit);
        paintSavedHighlightsInDom(doc, article, pageHls);
      }
    }
  }

  // Region crop for scanned/PDF pages
  function toggleCrop(forceState) {
    cropActive = typeof forceState === 'boolean' ? forceState : !cropActive;
    stage.classList.toggle('is-cropping', cropActive);
    if (cropActive) tell('Drag a box over any figure, table, or passage on the page to send that picture to the teacher.');
    else if (status.textContent.startsWith('Drag a box')) tell('');
    updateNav();
  }

  function setCroppedImage(img) {
    croppedImage = img;
    cropPreview.hidden = !img;
    if (img) {
      cropThumb.src = img.dataUrl;
      cropMeta.textContent = `Selected area from p. ${img.page}`;
    } else {
      cropThumb.removeAttribute('src');
      cropMeta.textContent = '';
    }
    updateQuestionPlaceholder();
  }

  function attachCropHandlers(pageNum, entry) {
    let dragging = false;
    let startX = 0, startY = 0;
    let boxEl = null;

    const getRel = event => {
      const rect = entry.sheet.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
        y: Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
        rect,
      };
    };

    entry.cropLayer.addEventListener('pointerdown', event => {
      if (!cropActive || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      dragging = true;
      const p = getRel(event);
      startX = p.x; startY = p.y;
      entry.cropLayer.replaceChildren();
      boxEl = el(doc, 'div', 'mylib-crop-box');
      boxEl.style.left = `${startX}px`;
      boxEl.style.top = `${startY}px`;
      boxEl.style.width = '0px';
      boxEl.style.height = '0px';
      entry.cropLayer.append(boxEl);
      if (entry.cropLayer.setPointerCapture) entry.cropLayer.setPointerCapture(event.pointerId);
    });

    entry.cropLayer.addEventListener('pointermove', event => {
      if (!dragging || !boxEl) return;
      const p = getRel(event);
      const x = Math.min(startX, p.x);
      const y = Math.min(startY, p.y);
      const w = Math.abs(p.x - startX);
      const h = Math.abs(p.y - startY);
      boxEl.style.left = `${x}px`;
      boxEl.style.top = `${y}px`;
      boxEl.style.width = `${w}px`;
      boxEl.style.height = `${h}px`;
    });

    const finishDrag = event => {
      if (!dragging) return;
      dragging = false;
      const p = getRel(event);
      const x = Math.min(startX, p.x);
      const y = Math.min(startY, p.y);
      const w = Math.abs(p.x - startX);
      const h = Math.abs(p.y - startY);
      entry.cropLayer.replaceChildren();
      boxEl = null;
      if (w < 14 || h < 14 || !entry.canvas.width || !entry.canvas.height) return;
      const scaleX = entry.canvas.width / p.rect.width;
      const scaleY = entry.canvas.height / p.rect.height;
      const sx = Math.max(0, Math.floor(x * scaleX));
      const sy = Math.max(0, Math.floor(y * scaleY));
      const sw = Math.min(entry.canvas.width - sx, Math.ceil(w * scaleX));
      const sh = Math.min(entry.canvas.height - sy, Math.ceil(h * scaleY));
      if (sw < 10 || sh < 10) return;
      const maxDim = 1600;
      const ratio = Math.min(1, maxDim / Math.max(sw, sh));
      const out = doc.createElement('canvas');
      out.width = Math.max(1, Math.round(sw * ratio));
      out.height = Math.max(1, Math.round(sh * ratio));
      const ctx2d = out.getContext('2d');
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, out.width, out.height);
      ctx2d.drawImage(entry.canvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
      const dataUrl = out.toDataURL('image/png');
      const base64 = dataUrl.slice('data:image/png;base64,'.length);
      position = pageNum;
      setCroppedImage({ data: base64, mimeType: 'image/png', dataUrl, page: pageNum });
      toggleCrop(false);
      tell('');
      question.focus();
    };

    entry.cropLayer.addEventListener('pointerup', finishDrag);
    entry.cropLayer.addEventListener('pointercancel', () => { dragging = false; entry.cropLayer.replaceChildren(); boxEl = null; });
  }

  // Ask bar (quotes, highlight save, cropped image, ask new / ask existing)
  const quoteBox = el(doc, 'div', 'mylib-quote');
  quoteBox.hidden = true;
  const quoteText = el(doc, 'span', 'mylib-quote-text');
  const hlControls = el(doc, 'div', 'mylib-quote-actions');
  const swatches = el(doc, 'div', 'mylib-swatches');
  for (const col of HIGHLIGHT_COLORS) {
    const sw = el(doc, 'button', `mylib-swatch is-${col}${col === selectedColor ? ' is-selected' : ''}`);
    sw.type = 'button';
    sw.title = `${col} highlight`;
    sw.setAttribute('aria-label', `${col} highlight`);
    sw.addEventListener('click', () => {
      selectedColor = col;
      for (const node of swatches.children) node.classList.toggle('is-selected', node === sw);
    });
    swatches.append(sw);
  }
  const saveHlBtn = actionButton('Save highlight', 'Saving…', async () => {
    if (!quote || !info) return;
    const saved = await ctx.call('highlight-add', {
      key, text: quote, note: question.value.trim(), color: selectedColor,
      unit, position: quotePosition || position, rects: quoteRects || undefined,
    });
    highlights.push(saved);
    highlights.sort((a, b) => (a.position - b.position) || a.createdAt.localeCompare(b.createdAt));
    repaintAllHighlights();
    if (activeSideTab === 'highlights') renderSidebar();
    updateNav();
    tell(`Saved highlight on ${unitShort(unit)} ${saved.position}.`);
  }, 'mylib-btn', fail);
  const readHereBtn = button('Listen from here', () => {
    const snippet = quote;
    const anchor = quoteAnchor;
    const targetPos = quotePosition || position;
    ttsBar.hidden = false;
    root.classList.add('has-tts');
    populateVoices();
    syncTtsMore();
    if (targetPos !== position) {
      position = targetPos;
      updateNav();
      if (mode === 'pdf') {
        renderPdfPage(position).then(() => tts.startFromTextMatch(snippet, anchor)).catch(() => tts.startFromTextMatch(snippet, anchor));
      } else {
        showNonPdf(0).then(() => tts.startFromTextMatch(snippet, anchor)).catch(() => tts.startFromTextMatch(snippet, anchor));
      }
    } else {
      tts.startFromTextMatch(snippet, anchor);
    }
    updateNav();
  }, 'mylib-btn is-quiet');
  hlControls.append(swatches, saveHlBtn, readHereBtn, button('Clear', () => setQuote(''), 'mylib-btn is-quiet'));
  quoteBox.append(quoteText, hlControls);

  const cropPreview = el(doc, 'div', 'mylib-crop-preview');
  cropPreview.hidden = true;
  const cropThumb = el(doc, 'img', 'mylib-crop-thumb');
  cropThumb.alt = 'Selected page region';
  const cropMeta = el(doc, 'span', 'mylib-quote-text');
  cropPreview.append(cropThumb, cropMeta, button('Clear', () => setCroppedImage(null), 'mylib-btn is-quiet'));

  const question = el(doc, 'input', 'mylib-input');
  question.type = 'text';
  question.setAttribute('aria-label', 'Question for the teacher');
  const askRow = el(doc, 'div', 'mylib-askrow');
  const askNew = el(doc, 'button', 'mylib-btn is-primary', 'Ask in a new lesson');
  askNew.type = 'submit';
  const askLast = actionButton('Ask in last lesson', 'Sending…', () => sendToLastLesson(), 'mylib-btn', fail);
  askLast.hidden = true;
  askRow.append(question, askNew, askLast);
  ask.append(quoteBox, cropPreview, askRow);

  function updateQuestionPlaceholder() {
    if (croppedImage) question.placeholder = 'Your question about this selected area (optional)';
    else if (quote) question.placeholder = 'Your question about the selected text — or type a note and click Save highlight';
    else if (scanPage) question.placeholder = 'Scanned page: use "Select area" to crop a figure/table, or ask about the whole page';
    else question.placeholder = 'Select text on the page, or ask about the whole page';
  }

  function setQuote(text, rects = null, pos = position, anchor = null) {
    quote = text;
    quoteRects = rects;
    quotePosition = pos;
    quoteAnchor = anchor;
    quoteBox.hidden = !text;
    quoteText.textContent = text ? `“${text.length > 260 ? `${text.slice(0, 257)}…` : text}”` : '';
    updateQuestionPlaceholder();
  }

  const buildMessage = () => {
    const asked = question.value.trim();
    const pos = croppedImage ? croppedImage.page : (quote ? quotePosition : position);
    const head = `I am reading "${info.title}" from my library, ${unit} ${pos}.`;
    if (croppedImage && quote) return `${head}\n\nThis passage:\n> ${quote.replace(/\n+/g, '\n> ')}\n\n(I also attached a cropped picture from this page.)\n\n${asked || 'Explain this figure and passage to me.'}`;
    if (croppedImage) return `${head}\n\n${asked || 'Explain this part of the page to me.'}`;
    if (quote) return `${head}\n\nThis passage:\n> ${quote.replace(/\n+/g, '\n> ')}\n\n${asked || 'Explain this passage to me.'}`;
    return `${head}\n\n${asked || `Teach me what this ${unit} says.`}`;
  };

  const buildImages = () => (croppedImage ? [{ type: 'image', data: croppedImage.data, mimeType: croppedImage.mimeType }] : undefined);

  ask.addEventListener('submit', async event => {
    event.preventDefault();
    if (!info || askNew.disabled) return;
    askNew.disabled = true;
    askNew.textContent = 'Starting…';
    try {
      await startLesson(buildMessage(), { key }, buildImages());
    } catch (error) { fail(error); }
    finally { if (askNew.isConnected) { askNew.disabled = false; askNew.textContent = 'Ask in a new lesson'; } }
  });

  async function sendToLastLesson() {
    if (!info || !info.chatId) return;
    await sendToExistingLesson(info.chatId, buildMessage(), buildImages());
  }

  const captureSelection = () => {
    if (cropActive) return;
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || !selection.anchorNode || !stage.contains(selection.anchorNode)) return;
    const text = selection.toString().replace(/[ \t]*\n[ \t]*/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (!text) return;
    let rects = null;
    let pos = position;
    let anchor = null;
    if (selection.rangeCount) {
      const range = selection.getRangeAt(0);
      anchor = { node: range.startContainer, offset: range.startOffset };
    }
    if (mode === 'pdf') {
      const startNode = (anchor && anchor.node) || selection.anchorNode;
      const anchorEl = startNode.nodeType === 1 ? startNode : startNode.parentElement;
      const slotEl = anchorEl && anchorEl.closest ? anchorEl.closest('.mylib-page-slot') : null;
      if (slotEl) {
        pos = Number(slotEl.dataset.page) || position;
        const sheet = slotEl.querySelector('.mylib-sheet');
        if (sheet && selection.rangeCount) {
          const sheetRect = sheet.getBoundingClientRect();
          if (sheetRect.width > 0 && sheetRect.height > 0) {
            rects = [...selection.getRangeAt(0).getClientRects()]
              .filter(r => r.width >= 2 && r.height >= 2)
              .map(r => ({
                x: Math.max(0, (r.left - sheetRect.left) / sheetRect.width),
                y: Math.max(0, (r.top - sheetRect.top) / sheetRect.height),
                w: Math.min(1, r.width / sheetRect.width),
                h: Math.min(1, r.height / sheetRect.height),
              }));
          }
        }
      }
    }
    setQuote(text.slice(0, QUOTE_LIMIT), rects, pos, anchor);
  };
  stage.addEventListener('mouseup', () => win.setTimeout(captureSelection, 0));
  stage.addEventListener('keyup', event => { if (event.shiftKey || event.key === 'Shift') captureSelection(); });

  // PDF continuous scrolling engine
  const fetchRange = async (begin, end) => {
    const parts = [];
    let size = 0;
    for (let start = begin; start < end;) {
      const result = await ctx.call('pdf-range', { key, start, length: Math.min(RANGE_CHUNK * 4, end - start) });
      const bytes = decodeBase64(result.data);
      if (!bytes.length) break;
      parts.push(bytes); size += bytes.length; start += bytes.length;
    }
    if (parts.length === 1) return parts[0];
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { joined.set(part, offset); offset += part.length; }
    return joined;
  };

  const openPdf = async () => {
    if (pdfDoc) return pdfDoc;
    const { pdfjs, fonts, wasm, iccs } = await loadPdfjs(win);
    const transport = new pdfjs.PDFDataRangeTransport(info.pdf.size, null);
    transport.requestDataRange = (begin, end) => {
      fetchRange(begin, end).then(data => { if (live()) transport.onDataRange(begin, data); }).catch(fail);
    };
    loadingTask = pdfjs.getDocument({
      range: transport, length: info.pdf.size, rangeChunkSize: RANGE_CHUNK,
      disableAutoFetch: true, disableStream: true,
      standardFontDataUrl: fonts, wasmUrl: wasm, iccUrl: iccs, useWorkerFetch: false, isEvalSupported: false,
    });
    pdfDoc = await loadingTask.promise;
    // Resolve PDF table of contents in the background.
    pdfDoc.getOutline().then(raw => raw ? resolvePdfOutline(pdfDoc, raw) : []).then(resolved => {
      if (!live()) return;
      if (resolved.length) {
        outline = resolved;
        if (activeSideTab === 'toc') renderSidebar();
      }
    }).catch(() => {});
    return pdfDoc;
  };

  const releasePdfPage = entry => {
    if (entry.renderTask) { try { entry.renderTask.cancel(); } catch { /* ignore */ } entry.renderTask = null; }
    if (entry.textTask) { try { entry.textTask.cancel(); } catch { /* ignore */ } entry.textTask = null; }
    entry.canvas.width = 0;
    entry.canvas.height = 0;
    entry.textLayer.replaceChildren();
    entry.searchLayer.replaceChildren();
    entry.ttsLayer.replaceChildren();
    entry.status = 'idle';
  };

  const cleanupPdfSlots = () => {
    if (pdfObserver) { pdfObserver.disconnect(); pdfObserver = null; }
    for (const entry of pdfSlots.values()) releasePdfPage(entry);
    pdfSlots.clear();
    pdfPagesWrap = null;
  };

  const computePdfTargetWidth = () => {
    const avail = Math.max(320, (stage.clientWidth || 860) - 36);
    return Math.floor(Math.min(1040, avail) * zoom);
  };

  const renderPdfPage = async pageNum => {
    const entry = pdfSlots.get(pageNum);
    if (!entry || entry.status === 'ready' || entry.status === 'rendering' || !pdfDoc || !live()) return;
    entry.status = 'rendering';
    try {
      const { pdfjs } = await loadPdfjs(win);
      const page = await pdfDoc.getPage(pageNum);
      if (!live() || pdfSlots.get(pageNum) !== entry) return;
      const natural = page.getViewport({ scale: 1 });
      const targetW = pdfPageWidth;
      const scale = targetW / natural.width;
      const viewport = page.getViewport({ scale });
      const ratio = Math.min(win.devicePixelRatio || 1, 2);
      const w = Math.floor(viewport.width);
      const h = Math.floor(viewport.height);

      entry.sheet.style.width = `${w}px`;
      entry.sheet.style.height = `${h}px`;
      entry.slot.style.minHeight = `${h + 24}px`;
      entry.sheet.style.setProperty('--total-scale-factor', String(scale));
      entry.sheet.style.setProperty('--scale-round-x', '1px');
      entry.sheet.style.setProperty('--scale-round-y', '1px');

      entry.canvas.width = Math.floor(w * ratio);
      entry.canvas.height = Math.floor(h * ratio);
      entry.renderTask = page.render({
        canvas: entry.canvas,
        canvasContext: entry.canvas.getContext('2d'),
        viewport,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      });
      await entry.renderTask.promise;
      entry.renderTask = null;
      if (!live() || pdfSlots.get(pageNum) !== entry) return;

      entry.textLayer.replaceChildren();
      try {
        entry.textTask = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: entry.textLayer, viewport });
        await entry.textTask.render();
        entry.textTask = null;
        entry.scan = !entry.textLayer.textContent.trim();
      } catch (err) {
        entry.textTask = null;
        if (err && err.name !== 'AbortException') entry.scan = true;
      }
      if (!live() || pdfSlots.get(pageNum) !== entry) return;

      entry.status = 'ready';
      paintPdfHighlightsForPage(pageNum);
      if (searchQuery && searchQuery.length >= 2) {
        paintPdfSearchHits(entry.sheet, entry.searchLayer, entry.textLayer, searchQuery);
      }
      if (pageNum === position) {
        scanPage = Boolean(entry.scan);
        updateQuestionPlaceholder();
      }
    } catch (err) {
      entry.status = 'idle';
      if (err && err.name === 'RenderingCancelledException') return;
      if (live()) fail(err);
    }
  };

  const renderAroundPage = center => {
    for (let p = Math.max(1, center - PDF_RENDER_BUFFER); p <= Math.min(total, center + PDF_RENDER_BUFFER); p += 1) {
      void renderPdfPage(p);
    }
    for (const [p, entry] of pdfSlots.entries()) {
      if (Math.abs(p - center) > PDF_KEEP_RADIUS && entry.status === 'ready') releasePdfPage(entry);
    }
  };

  let programmaticTimer = 0;
  const scrollToPdfPage = (pageNum, ratio = 0, smooth = false) => {
    const entry = pdfSlots.get(pageNum);
    if (!entry) return;
    programmaticScroll = true;
    win.clearTimeout(scrollTimer);
    win.clearTimeout(programmaticTimer);
    const hostTop = scrollHost ? scrollHost.getBoundingClientRect().top : 0;
    const topBarH = stickyHead.getBoundingClientRect().height + 8;
    const slotTop = entry.slot.getBoundingClientRect().top - hostTop + getScrollTop() - topBarH;
    const extra = ratio > 0 ? Math.floor(entry.sheet.offsetHeight * ratio) : 0;
    scrollToTop(slotTop + extra, smooth);
    renderAroundPage(pageNum);
    programmaticTimer = win.setTimeout(() => { programmaticScroll = false; }, 350);
  };

  const updateCurrentPdfPageFromScroll = () => {
    if (mode !== 'pdf' || programmaticScroll || !pdfSlots.size) return;
    const anchorY = stickyHead.getBoundingClientRect().bottom + 60;
    let bestPage = position;
    let bestDist = Infinity;
    for (const [p, entry] of pdfSlots.entries()) {
      const rect = entry.slot.getBoundingClientRect();
      if (rect.top <= anchorY && rect.bottom >= anchorY) { bestPage = p; break; }
      const dist = Math.min(Math.abs(rect.top - anchorY), Math.abs(rect.bottom - anchorY));
      if (dist < bestDist) { bestDist = dist; bestPage = p; }
    }
    if (bestPage !== position) {
      position = bestPage;
      const entry = pdfSlots.get(position);
      scanPage = Boolean(entry && entry.scan);
      updateQuestionPlaceholder();
      updateNav();
      renderAroundPage(position);
    }
    savePosition();
  };

  const initPdfView = async (targetPage, targetScroll = 0) => {
    cleanupPdfSlots();
    stage.replaceChildren(el(doc, 'p', 'mylib-empty', 'Loading PDF…'));
    const pdf = await openPdf();
    if (!live()) return;
    total = pdf.numPages;
    position = Math.min(Math.max(1, targetPage), total);

    // Measure page 1 aspect ratio for accurate placeholder heights.
    try {
      const firstPage = await pdf.getPage(position);
      const vp = firstPage.getViewport({ scale: 1 });
      if (vp.width > 0 && vp.height > 0) pdfAspect = vp.height / vp.width;
    } catch { /* keep default aspect */ }

    pdfPageWidth = computePdfTargetWidth();
    const estH = Math.floor(pdfPageWidth * pdfAspect);

    pdfPagesWrap = el(doc, 'div', 'mylib-pages');
    for (let p = 1; p <= total; p += 1) {
      const slot = el(doc, 'div', 'mylib-page-slot');
      slot.dataset.page = String(p);
      slot.style.minHeight = `${estH + 24}px`;
      const sheet = el(doc, 'div', 'mylib-sheet');
      sheet.style.width = `${pdfPageWidth}px`;
      sheet.style.height = `${estH}px`;
      const canvas = el(doc, 'canvas', 'mylib-canvas');
      const hlLayer = el(doc, 'div', 'mylib-hl-layer');
      const searchLayer = el(doc, 'div', 'mylib-search-layer');
      const ttsLayer = el(doc, 'div', 'mylib-tts-layer');
      const textLayer = el(doc, 'div', 'mylib-textlayer');
      const cropLayer = el(doc, 'div', 'mylib-crop-layer');
      const badge = el(doc, 'div', 'mylib-page-badge', `p. ${p}`);
      sheet.append(canvas, hlLayer, searchLayer, ttsLayer, textLayer, cropLayer);
      slot.append(sheet, badge);
      pdfPagesWrap.append(slot);
      const entry = { slot, sheet, canvas, hlLayer, searchLayer, ttsLayer, textLayer, cropLayer, status: 'idle', renderTask: null, textTask: null, scan: false };
      attachCropHandlers(p, entry);
      pdfSlots.set(p, entry);
    }

    stage.replaceChildren(pdfPagesWrap);
    tell('');
    updateNav();

    // Observe slots entering viewport for smooth continuous lazy rendering.
    if (typeof win.IntersectionObserver === 'function') {
      pdfObserver = new win.IntersectionObserver(entries => {
        if (!live()) return;
        for (const io of entries) {
          if (io.isIntersecting) {
            const p = Number(io.target.dataset.page);
            if (p) void renderPdfPage(p);
          }
        }
      }, { root: scrollHost || null, rootMargin: '700px 0px 700px 0px' });
      for (const entry of pdfSlots.values()) pdfObserver.observe(entry.slot);
    }

    // Hold programmaticScroll across initial render so intermediate scroll events never snap back to page 1.
    programmaticScroll = true;
    win.clearTimeout(programmaticTimer);
    scrollToPdfPage(position, targetScroll, false);
    await renderPdfPage(position);
    if (!live()) return;
    scrollToPdfPage(position, targetScroll, false);
    renderAroundPage(position);
    savePosition();
  };

  // Ebook and plain text views
  const loadEbookImage = async (ref, imgEl) => {
    if (ebookImageCache.has(ref)) {
      imgEl.src = ebookImageCache.get(ref);
      return;
    }
    try {
      const res = await ctx.call('ebook-image', { key, ref });
      if (!live() || !imgEl.isConnected) return;
      const dataUrl = `data:${res.mimeType};base64,${res.data}`;
      ebookImageCache.set(ref, dataUrl);
      imgEl.src = dataUrl;
    } catch {
      imgEl.alt = '[image unavailable]';
    }
  };

  const renderEbookBlocks = blocks => {
    const article = el(doc, 'article', 'mylib-text mylib-ebook');
    for (const block of blocks) {
      if (block.type === 'heading') {
        const tag = block.level <= 1 ? 'h2' : block.level === 2 ? 'h3' : 'h4';
        article.append(el(doc, tag, `mylib-text-heading is-lvl-${block.level || 2}`, block.text));
      } else if (block.type === 'paragraph') {
        article.append(el(doc, 'p', '', block.text));
      } else if (block.type === 'caption') {
        article.append(el(doc, 'p', 'mylib-caption', block.text));
      } else if (block.type === 'quote') {
        article.append(el(doc, 'blockquote', 'mylib-blockquote', block.text));
      } else if (block.type === 'code') {
        article.append(el(doc, 'pre', 'mylib-code', block.text));
      } else if (block.type === 'list') {
        const list = el(doc, block.ordered ? 'ol' : 'ul', 'mylib-list');
        for (const item of block.items) list.append(el(doc, 'li', '', item));
        article.append(list);
      } else if (block.type === 'hr') {
        article.append(el(doc, 'hr', 'mylib-hr'));
      } else if (block.type === 'image') {
        const fig = el(doc, 'figure', 'mylib-figure');
        const img = el(doc, 'img', 'mylib-ebook-img');
        img.alt = block.alt || '';
        img.loading = 'lazy';
        fig.append(img);
        if (block.alt && block.alt !== 'Cover') fig.append(el(doc, 'figcaption', 'mylib-caption', block.alt));
        article.append(fig);
        void loadEbookImage(block.ref, img);
      }
    }
    return article;
  };

  const showNonPdf = async (targetScroll = 0) => {
    if (!info || !live()) return;
    const seq = ++renderSeq;
    cleanupPdfSlots();
    if (!stage.childElementCount) stage.replaceChildren(el(doc, 'p', 'mylib-empty', 'Loading…'));
    try {
      if (mode === 'ebook') {
        const result = await ctx.call('ebook-section', { key, position });
        if (seq !== renderSeq || !live()) return;
        position = result.position; total = result.total; unit = result.unit;
        scanPage = false;
        textNeighbours = { previous: result.previous, next: result.next };
        const wrap = el(doc, 'div', 'mylib-chapter-wrap');
        const article = renderEbookBlocks(result.blocks);
        const pager = el(doc, 'div', 'mylib-chapter-pager');
        if (result.previous !== null) pager.append(button(`← Previous (${result.previous})`, () => goTo(result.previous), 'mylib-btn'));
        if (result.next !== null) pager.append(button(`Next (${result.next}) →`, () => goTo(result.next), 'mylib-btn is-primary'));
        wrap.append(article, pager);
        stage.replaceChildren(wrap);
        repaintAllHighlights();
        if (searchQuery && searchQuery.length >= 2) applySearchHighlightsOnVisible();
      } else {
        const result = await ctx.call('text-page', { key, position });
        if (seq !== renderSeq || !live()) return;
        position = result.position; total = result.total; unit = result.unit;
        scanPage = false;
        textNeighbours = { previous: result.previous, next: result.next };
        const wrap = el(doc, 'div', 'mylib-chapter-wrap');
        const article = el(doc, 'article', 'mylib-text');
        for (const block of result.text.split(/\n{2,}/)) {
          const heading = /^(#{1,4})\s+(.*)$/.exec(block.trim());
          article.append(heading ? el(doc, 'h3', 'mylib-text-heading', heading[2]) : el(doc, 'p', '', block));
        }
        const pager = el(doc, 'div', 'mylib-chapter-pager');
        if (result.previous !== null) pager.append(button(`← Previous`, () => goTo(result.previous), 'mylib-btn'));
        if (result.next !== null) pager.append(button(`Next →`, () => goTo(result.next), 'mylib-btn is-primary'));
        wrap.append(article, pager);
        stage.replaceChildren(wrap);
        repaintAllHighlights();
        if (searchQuery && searchQuery.length >= 2) applySearchHighlightsOnVisible();
      }
      if (targetScroll > 0) {
        win.requestAnimationFrame(() => {
          const maxScroll = Math.max(0, getScrollHeight() - getViewportHeight());
          scrollToTop(Math.floor(maxScroll * targetScroll), false);
        });
      } else {
        scrollToTop(0, false);
      }
      tell('');
      applyTextZoom();
      updateNav();
      savePosition();
    } catch (error) {
      if (seq !== renderSeq || !live()) return;
      stage.replaceChildren(el(doc, 'p', 'mylib-empty', 'This page could not be shown. Use Open file to read it in another program.'));
      fail(error);
    }
  };

  // Navigation helpers
  const goTo = (wanted, scroll = 0, afterRender) => {
    const clamped = Math.min(Math.max(1, wanted), total);
    if (clamped !== position) {
      savedTtsSentence = 0;
      tts.setResumeIndex(0);
    }
    position = clamped;
    setQuote('');
    if (mode === 'pdf') {
      scrollToPdfPage(position, scroll, false);
      updateNav();
      savePosition();
      if (afterRender) renderPdfPage(position).then(afterRender).catch(() => {});
    } else {
      showNonPdf(scroll).then(() => { if (afterRender) afterRender(); }).catch(() => {});
    }
  };

  const step = direction => {
    if (mode === 'pdf') {
      goTo(position + direction, 0);
    } else {
      const target = direction < 0 ? textNeighbours.previous : textNeighbours.next;
      if (target !== null) goTo(target, 0);
    }
  };

  const showZoomTip = () => {
    zoomTip.textContent = `${Math.round(zoom * 100)}%`;
    zoomTip.classList.add('is-visible');
    win.clearTimeout(zoomTipTimer);
    zoomTipTimer = win.setTimeout(() => {
      if (live()) zoomTip.classList.remove('is-visible');
    }, 1200);
  };

  const applyTextZoom = () => {
    stage.style.setProperty('--mylib-zoom', String(zoom));
    stage.style.setProperty('--mylib-col-scale', String(Math.max(0.85, Math.min(1.45, zoom))));
  };

  const setZoom = target => {
    const nextZoom = Math.max(0.5, Math.min(2.8, Math.round(target * 20) / 20));
    const changedZoom = nextZoom !== zoom;
    zoom = nextZoom;
    showZoomTip();
    updateNav();
    if (!changedZoom) return;
    if (mode === 'pdf') {
      const savedPos = position;
      const savedScroll = computeScrollRatio();
      const nextW = computePdfTargetWidth();
      const estH = Math.floor(nextW * pdfAspect);
      for (const entry of pdfSlots.values()) {
        entry.sheet.style.width = `${nextW}px`;
        entry.sheet.style.height = `${estH}px`;
        entry.slot.style.minHeight = `${estH + 24}px`;
      }
      win.clearTimeout(zoomRenderTimer);
      zoomRenderTimer = win.setTimeout(() => {
        if (live() && mode === 'pdf') void initPdfView(savedPos, savedScroll);
      }, 170);
    } else {
      applyTextZoom();
    }
  };

  const toggleMode = () => {
    tts.stop();
    toggleCrop(false);
    if (mode === 'pdf') {
      mode = 'text';
      unit = info.text.unit;
      total = info.text.total;
      outline = (info.text && info.text.outline) || outline;
      void showNonPdf(0);
    } else if (mode === 'ebook') {
      mode = 'text';
      unit = info.text.unit;
      total = info.text.total;
      position = 1;
      outline = (info.text && info.text.outline) || [];
      void showNonPdf(0);
    } else if (info.pdf) {
      mode = 'pdf';
      unit = 'page';
      void initPdfView(position, 0);
    } else if (info.ebook) {
      mode = 'ebook';
      unit = info.ebook.unit;
      total = info.ebook.total;
      position = 1;
      outline = info.ebook.outline || [];
      void showNonPdf(0);
    }
    if (activeSideTab === 'toc') renderSidebar();
    updateNav();
  };

  // Keyboard shortcuts & scroll listeners
  const onKeyDown = event => {
    if (!live()) return;
    const tag = event.target && event.target.tagName;
    const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (event.target && event.target.isContentEditable);

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      openSidebarTab('search');
      const box = sideContent.querySelector('[data-mylib-search]');
      if (box) { box.focus(); box.select(); }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      if (event.key === '+' || event.key === '=' || event.code === 'NumpadAdd') {
        event.preventDefault();
        setZoom(zoom + 0.1);
        return;
      }
      if (event.key === '-' || event.key === '_' || event.code === 'NumpadSubtract') {
        event.preventDefault();
        setZoom(zoom - 0.1);
        return;
      }
      if (event.key === '0' || event.code === 'Numpad0') {
        event.preventDefault();
        setZoom(1);
        return;
      }
    }
    if (event.key === 'Escape') {
      if (cropActive) { toggleCrop(false); return; }
      if (croppedImage) { setCroppedImage(null); return; }
      if (quote) { setQuote(''); return; }
      if (activeSideTab) { activeSideTab = null; sidebar.hidden = true; updateNav(); return; }
      return;
    }
    if (inInput) return;

    if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      event.preventDefault();
      step(1);
    } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault();
      step(-1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      scrollByDelta(140, true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      scrollByDelta(-140, true);
    }
  };

  const onScroll = () => {
    if (!live()) return;
    win.clearTimeout(scrollTimer);
    scrollTimer = win.setTimeout(() => {
      if (!live()) return;
      if (mode === 'pdf') updateCurrentPdfPageFromScroll();
      else savePosition();
    }, 90);
  };

  const onResize = () => {
    if (mode !== 'pdf') return;
    win.clearTimeout(resizeTimer);
    resizeTimer = win.setTimeout(() => {
      if (!live()) return;
      const nextW = computePdfTargetWidth();
      if (Math.abs(nextW - pdfPageWidth) > 24) {
        void initPdfView(position, computeScrollRatio());
      }
    }, 260);
  };

  const onWheel = event => {
    if (!live() || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const stepSize = Math.abs(event.deltaY) < 40 ? 0.05 : 0.1;
    setZoom(zoom + (event.deltaY < 0 ? stepSize : -stepSize));
  };

  const onVisibility = () => { if (doc.visibilityState === 'hidden') savePosition(true); };
  const onBeforeUnload = () => { savePosition(true); };

  win.addEventListener('keydown', onKeyDown);
  win.addEventListener('wheel', onWheel, { passive: false });
  scrollTarget.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('resize', onResize);
  doc.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('beforeunload', onBeforeUnload);

  const release = () => {
    abort.abort();
    tts.dispose();
    win.clearTimeout(saveTimer);
    win.clearTimeout(resizeTimer);
    win.clearTimeout(scrollTimer);
    win.clearTimeout(programmaticTimer);
    win.clearTimeout(zoomTipTimer);
    win.clearTimeout(zoomRenderTimer);
    win.clearTimeout(installPollTimer);
    if (headObserver) { headObserver.disconnect(); headObserver = null; }
    cleanupPdfSlots();
    if (loadingTask) { try { void loadingTask.destroy(); } catch { /* ignore */ } loadingTask = null; }
    win.removeEventListener('keydown', onKeyDown);
    win.removeEventListener('wheel', onWheel);
    scrollTarget.removeEventListener('scroll', onScroll);
    win.removeEventListener('resize', onResize);
    doc.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('beforeunload', onBeforeUnload);
    if (win.speechSynthesis && typeof win.speechSynthesis.removeEventListener === 'function') {
      win.speechSynthesis.removeEventListener('voiceschanged', populateVoices);
    }
  };

  const leave = () => {
    savePosition(true);
    release();
    onLeave();
  };

  // Initial load
  setQuote('');
  ctx.call('reader-open', { key }).then(async result => {
    if (!live()) return;
    info = result;
    title.textContent = info.title;
    title.title = info.title;
    highlights = Array.isArray(info.highlights) ? info.highlights : [];
    localTtsStatus = info.localTts || localTtsStatus;
    readingLanguage = info.readingLanguage || 'auto';
    bookLanguage = info.bookLanguage || '';
    localVoices = info.localVoices || {};
    syncTtsControls();
    if (localTtsStatus.installing) pollLocalInstall();

    if (info.pdf) {
      mode = 'pdf';
      unit = 'page';
      total = info.text && info.text.unit === 'page' ? info.text.total : 1;
      outline = (info.text && info.text.outline) || [];
    } else if (info.ebook) {
      mode = 'ebook';
      unit = info.ebook.unit;
      total = info.ebook.total;
      outline = info.ebook.outline || [];
    } else {
      mode = 'text';
      unit = info.text.unit;
      total = info.text.total;
      outline = info.text.outline || [];
    }

    const sameUnit = (info.readerUnit || unit) === unit;
    position = (sameUnit && info.readerPos) || (info.taughtUnit === unit && info.taughtPos) || (info.text ? info.text.first : 1);
    const savedScroll = sameUnit && typeof info.readerScroll === 'number' ? info.readerScroll : 0;
    savedTtsSentence = sameUnit && Number.isInteger(info.ttsSentence) && info.ttsSentence > 0 ? info.ttsSentence : 0;
    tts.setResumeIndex(savedTtsSentence);
    if (savedTtsSentence > 0) ttsProgressLabel.textContent = `Saved · ${unitShort(unit)} ${position} #${savedTtsSentence + 1}`;

    nav.append(sideTocBtn, sideSearchBtn, sideHlBtn, previous, pageInput, ofLabel, next, zoomOut, zoomIn, cropBtn, listenBtn, modeButton, openButton);
    askLast.hidden = !info.chatId;
    if (info.chatId) askLast.title = `Sends directly into “${info.chatTitle}” without copy-pasting`;
    updateNav();

    if (mode === 'pdf') {
      try {
        await initPdfView(position, savedScroll);
      } catch (error) {
        if (!live()) return;
        if (info.text) {
          mode = 'text';
          unit = info.text.unit;
          total = info.text.total;
          const reason = `The PDF page could not be drawn (${errorText(error)}), so this is the text copy.`;
          await showNonPdf(0);
          if (live()) tell(reason, 'error');
        } else {
          stage.replaceChildren(el(doc, 'p', 'mylib-empty', 'This PDF could not be opened here. Use Open file instead.'));
          fail(error);
        }
      }
    } else {
      await showNonPdf(savedScroll);
    }
  }).catch(error => {
    if (!live()) return;
    title.textContent = 'Could not open';
    fail(error);
  });

  return release;
}
