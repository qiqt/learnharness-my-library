// End-to-end browser verification of Library v1.2 against tests/dev-server.cjs using headless Chrome.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';

const dir = path.resolve(import.meta.dirname, '..');
const serverProc = spawn(process.execPath, [path.join(dir, 'tests', 'dev-server.cjs'), '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
const baseUrl = await new Promise((resolve, reject) => {
  let out = '';
  serverProc.stdout.on('data', chunk => {
    out += chunk.toString();
    const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out);
    if (m) resolve(m[1]);
  });
  serverProc.stderr.on('data', chunk => console.error('[dev-server]', chunk.toString()));
  serverProc.on('exit', code => reject(new Error(`dev-server exited ${code}`)));
});

const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mylib-e2e-'));
const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1280,960', 'about:blank',
], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

try {
  let target;
  for (let i = 0; i < 50 && !target; i += 1) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(e => e.type === 'page'); } catch {}
  }
  if (!target) throw new Error('Chrome did not start');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let nextId = 1;
  const pending = new Map();
  const errors = [];
  socket.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.exceptionThrown') errors.push(`EXC: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(`CONSOLE: ${msg.params.args.map(a => a.value ?? a.description ?? '').join(' ')}`);
  };
  const send = (method, params = {}) => new Promise(resolve => { const id = nextId++; pending.set(id, resolve); socket.send(JSON.stringify({ id, method, params })); });
  const evalJs = async expr => {
    const res = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text);
    return res.result?.result?.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });

  // Scenario 1: PDF continuous scroll + TOC + Search + Highlight + TTS bar + Direct Ask + Flashcards
  await send('Page.navigate', { url: `${baseUrl}/?read=Concurrency%20in%20Go&page=24&select=1` });
  for (let i = 0; i < 120 && (await evalJs('document.title')) !== 'done'; i += 1) await sleep(300);
  assert.strictEqual(await evalJs('document.title'), 'done', 'PDF page loaded');

  const pdfCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const clickBtn = label => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === label || x.textContent.trim().startsWith(label));
      if (!b) throw new Error('missing button: ' + label);
      b.click();
    };
    const slots = document.querySelectorAll('.mylib-page-slot').length;
    // Open Contents (TOC)
    clickBtn('Contents');
    await wait(600);
    const tocItems = document.querySelectorAll('.mylib-toc-item').length;
    // Save highlight from selected quote
    clickBtn('Save highlight');
    await wait(400);
    const hlBoxes = document.querySelectorAll('.mylib-hl-box').length;
    // Switch to Highlights tab & trigger Make flashcards
    clickBtn('Highlights');
    await wait(250);
    const hlCards = document.querySelectorAll('.mylib-hl-card').length;
    clickBtn('Make flashcards');
    await wait(400);
    const fcMsg = document.querySelector('.mylib-message').textContent;
    // Open Search tab & search "deadlock"
    clickBtn('Search');
    await wait(150);
    const sInput = document.querySelector('[data-mylib-search]');
    sInput.value = 'deadlock';
    document.querySelector('.mylib-searchform button[type=submit]').click();
    await wait(600);
    const searchHits = document.querySelectorAll('.mylib-search-hit').length;
    // Toggle Listen (TTS bar)
    clickBtn('Listen');
    await wait(150);
    const ttsVisible = !document.querySelector('.mylib-ttsbar').hidden;
    // Test direct Ask in last lesson (no copy-paste!)
    const hasAskLast = !document.querySelector('.mylib-askrow button:last-child').hidden;
    // Test Ctrl+= zoom in, Ctrl+wheel zoom in, zoom % tip visible then fades, Ctrl+0 reset
    const tipEl = document.querySelector('.mylib-zoom-tip');
    const tipHiddenInitially = !tipEl.classList.contains('is-visible');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', ctrlKey: true, cancelable: true }));
    const tipAfterKey = tipEl.classList.contains('is-visible') ? tipEl.textContent : '';
    window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, cancelable: true }));
    const tipAfterWheel = tipEl.classList.contains('is-visible') ? tipEl.textContent : '';
    await wait(1400);
    const tipFadedOut = !tipEl.classList.contains('is-visible');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', ctrlKey: true, cancelable: true }));
    const tipAfterReset = tipEl.classList.contains('is-visible') ? tipEl.textContent : '';
    await wait(250);
    // Switch back to Contents for clean screenshot
    clickBtn('Contents');
    await wait(250);
    return { slots, tocItems, hlBoxes, hlCards, fcMsg, searchHits, ttsVisible, hasAskLast, tipHiddenInitially, tipAfterKey, tipAfterWheel, tipFadedOut, tipAfterReset };
  })()`);
  console.log('PDF E2E:', pdfCheck);
  assert(pdfCheck.slots === 32, 'continuous PDF has all 32 page slots');
  assert(pdfCheck.tocItems >= 10, 'PDF TOC loaded from outline');
  assert(pdfCheck.hlCards === 1 && pdfCheck.hlBoxes >= 1, 'saved highlight persisted and painted on PDF');
  assert(pdfCheck.fcMsg.includes('Flashcards'), 'Flashcards export succeeded');
  assert(pdfCheck.searchHits >= 5, 'in-book search returned hits');
  assert(pdfCheck.ttsVisible, 'TTS bar opened');
  assert(pdfCheck.hasAskLast, 'Ask in last lesson button visible');
  assert(pdfCheck.tipHiddenInitially, 'zoom tip hidden before zooming');
  assert.strictEqual(pdfCheck.tipAfterKey, '110%', 'Ctrl+= zooms to 110% and shows tip');
  assert.strictEqual(pdfCheck.tipAfterWheel, '120%', 'Ctrl+wheel zooms to 120%');
  assert(pdfCheck.tipFadedOut, 'zoom tip fades away automatically');
  assert.strictEqual(pdfCheck.tipAfterReset, '100%', 'Ctrl+0 resets zoom to 100%');

  await evalJs("document.querySelector('#log') && document.querySelector('#log').remove()");

  // Scenario 2: EPUB with real embedded pictures + TOC
  await send('Page.navigate', { url: `${baseUrl}/?read=Music%20Theory%20for%20Beginners&page=8` });
  for (let i = 0; i < 100 && (await evalJs('document.title')) !== 'done'; i += 1) await sleep(250);
  const epubCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const clickBtn = label => [...document.querySelectorAll('button')].find(x => x.textContent.trim() === label)?.click();
    clickBtn('Contents');
    await wait(400);
    // Find a section with an image if page 8 doesn't have one
    let imgs = [...document.querySelectorAll('.mylib-ebook-img')];
    for (let p = 8; p <= 20 && !imgs.length; p++) {
      const inp = document.querySelector('.mylib-pageinput');
      inp.value = String(p);
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await wait(600);
      imgs = [...document.querySelectorAll('.mylib-ebook-img')];
    }
    await wait(600);
    const loaded = imgs.filter(img => img.complete && img.naturalWidth > 0).length;
    const tocItems = document.querySelectorAll('.mylib-toc-item').length;
    return { imgCount: imgs.length, loaded, tocItems, page: document.querySelector('.mylib-pageinput').value };
  })()`);
  console.log('EPUB E2E:', epubCheck);
  assert(epubCheck.imgCount > 0 && epubCheck.loaded > 0, 'EPUB images rendered cleanly');
  assert(epubCheck.tocItems === 10, 'EPUB TOC loaded');

  await evalJs("document.querySelector('#log') && document.querySelector('#log').remove()");

  // Scenario 3: Return to Library home and verify "Where you left off" Resume banner!
  const homeCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '← Library').click();
    await wait(600);
    const resume = document.querySelector('.mylib-resume');
    return { hasResume: Boolean(resume), resumeText: resume ? resume.textContent : '' };
  })()`);
  console.log('HOME RESUME E2E:', homeCheck);
  assert(homeCheck.hasResume && homeCheck.resumeText.includes('Music Theory'), 'Resume banner shows last opened book and page');

  // Scenario 4: Narrow screen (620px) Listen bar visibility + spoiler toggle + Listen from here on middle sentence
  await send('Emulation.setDeviceMetricsOverride', { width: 620, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `${baseUrl}/?read=Concurrency%20in%20Go&page=24` });
  for (let i = 0; i < 120 && (await evalJs('document.title')) !== 'done'; i += 1) await sleep(300);
  const narrowAndListen = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const spoken = [];
    window.speechSynthesis.cancel = () => {};
    window.speechSynthesis.speak = utt => { spoken.push(utt.text); };
    const layer = document.querySelector('.mylib-page-slot[data-page="24"] .mylib-textlayer');
    const spans = [...layer.querySelectorAll('span')].filter(s => s.firstChild && s.firstChild.nodeType === 3 && s.textContent.trim().length > 15);
    // Select a span roughly 60% down the page (definitely not sentence 1!)
    const targetSpan = spans.find(span => span.textContent.includes('These issues are managed'));
    const range = document.createRange();
    range.setStart(targetSpan.firstChild, 0);
    range.setEnd(targetSpan.firstChild, targetSpan.firstChild.length);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.querySelector('.mylib-stage').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await wait(200);
    const quoteText = document.querySelector('.mylib-quote-text').textContent;
    // Click "Listen from here"
    [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Listen from here').click();
    await wait(250);
    const rbarRect = document.querySelector('.mylib-rbar').getBoundingClientRect();
    const ttsRect = document.querySelector('.mylib-ttsbar').getBoundingClientRect();
    const moreHiddenNarrow = document.querySelector('.mylib-tts-more').hidden;
    const statusText = document.querySelector('.mylib-tts-status').textContent;
    // Click the "▸ Voices" spoiler toggle to expand it
    const toggleBtn = document.querySelector('.mylib-tts-toggle');
    toggleBtn.click();
    await wait(150);
    const moreShownAfterClick = !document.querySelector('.mylib-tts-more').hidden;
    const languageSelect = document.querySelector('[aria-label="Language to install"]');
    const installButton = [...document.querySelectorAll('.mylib-tts-more button')]
      .find(button => button.textContent === 'Install voices');
    return {
      quoteText: quoteText.slice(0, 60),
      spokenFirst: spoken[0] || '',
      rbarBottom: Math.round(rbarRect.bottom),
      ttsTop: Math.round(ttsRect.top),
      ttsHeight: Math.round(ttsRect.height),
      moreHiddenNarrow,
      moreShownAfterClick,
      languages: [...languageSelect.options].map(option => option.value),
      installDisabled: installButton.disabled,
      statusText,
    };
  })()`);
  console.log('NARROW + LISTEN FROM HERE:', narrowAndListen);
  assert(narrowAndListen.ttsTop >= narrowAndListen.rbarBottom - 1 && narrowAndListen.ttsHeight > 25, 'Listen bar visible below wrapped top bar on narrow screen');
  assert(narrowAndListen.moreHiddenNarrow && narrowAndListen.moreShownAfterClick, 'Voice options spoiler collapses on narrow screens and toggles open');
  assert.deepEqual(narrowAndListen.languages, ['', 'en', 'es', 'fr', 'it', 'pt', 'ru']);
  assert(narrowAndListen.installDisabled, 'Choose a language before downloading voices');
  const sentMatch = /·\s*(\d+)\/(\d+)/.exec(narrowAndListen.statusText);
  assert(sentMatch && Number(sentMatch[1]) > 1, `Listen from here started at sentence > 1 (got: ${narrowAndListen.statusText})`);
  assert(narrowAndListen.spokenFirst.toLowerCase().includes('these issues are managed'), `Spoke the highlighted sentence (got: ${narrowAndListen.spokenFirst})`);

  // Scenario 5: Simulate full restart (reload page at Library home), click "Resume reading",
  // and verify it restores BOTH exact page 24 inside [data-plugin-view-scroll] AND exact TTS sentence!
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `${baseUrl}/` });
  for (let i = 0; i < 60 && (await evalJs('document.title')) !== 'done'; i += 1) await sleep(200);
  const resumeCheck = await evalJs(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const spoken = [];
    window.speechSynthesis.cancel = () => {};
    window.speechSynthesis.speak = utt => { spoken.push(utt.text); };
    const resumeBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Resume reading');
    if (!resumeBtn) throw new Error('missing Resume reading button');
    resumeBtn.click();
    for (let i = 0; i < 80; i++) {
      if (document.querySelector('.mylib-page-slot[data-page="24"] .mylib-textlayer span')) break;
      await wait(150);
    }
    await wait(500);
    const scroller = document.querySelector('[data-plugin-view-scroll]');
    const pageVal = document.querySelector('.mylib-pageinput')?.value;
    const scrollTop = scroller ? Math.round(scroller.scrollTop) : -1;
    // Open Listen and press Play -> should resume right from saved sentence!
    [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Listen').click();
    await wait(150);
    const savedLabel = document.querySelector('.mylib-tts-status').textContent;
    [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '▶ Play').click();
    await wait(300);
    const playingLabel = document.querySelector('.mylib-tts-status').textContent;
    return { pageVal, scrollTop, savedLabel, playingLabel, resumedSpoken: spoken[0] || '' };
  })()`);
  console.log('RESTART + RESUME E2E:', resumeCheck);
  assert.strictEqual(resumeCheck.pageVal, '24', 'Reopened directly on saved page 24 (not page 1!)');
  assert(resumeCheck.scrollTop > 5000, `Inner [data-plugin-view-scroll] actually scrolled down to page 24 (scrollTop=${resumeCheck.scrollTop})`);
  assert(resumeCheck.resumedSpoken.toLowerCase().includes('these issues are managed'), `Play resumed from exact saved TTS sentence (got: ${resumeCheck.resumedSpoken})`);

  const { result: { identifier } } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const fetchFromHost = window.fetch.bind(window);
    window.spoken = [];
    window.localSpeechRequests = [];
    window.voiceInstallRequests = [];
    let localTts;
    window.speechSynthesis.speak = utterance => window.spoken.push({ text: utterance.text, locale: utterance.lang });
    window.speechSynthesis.cancel = () => {};
    window.Audio = class {
      play() { return Promise.resolve(); }
      pause() {}
    };
    window.fetch = async (url, options) => {
      const request = typeof options?.body === 'string' ? JSON.parse(options.body) : {};
      if (request.operation === 'tts-speak') {
        window.localSpeechRequests.push(request.input);
        return Response.json({ result: { data: 'AA==', mimeType: 'audio/wav' } });
      }
      if (request.operation === 'tts-local-install') {
        window.voiceInstallRequests.push(request.input.language);
        localTts.languages.ru.installed = true;
        return Response.json({ result: localTts });
      }
      if (request.operation === 'tts-local-status') return Response.json({ result: localTts });
      const original = await fetchFromHost(url, options);
      if (request.operation !== 'reader-open' || !original.ok) return original;
      const body = await original.json();
      localTts = body.result.localTts;
      localTts.installed = true;
      for (const spec of Object.values(localTts.languages)) spec.installed = spec.pack === 'en';
      body.result.localTts = localTts;
      return Response.json(body);
    };
  ` });
  await send('Page.navigate', { url: `${baseUrl}/?read=${encodeURIComponent('Капитализм')}` });
  for (let i = 0; i < 80 && (await evalJs('document.title')) !== 'done'; i++) await sleep(250);
  assert.equal(await evalJs('document.title'), 'done', 'Russian book opened');
  const fallback = await evalJs(`(async () => {
    const click = label => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === label).click();
    click('Listen');
    const tools = document.querySelector('.mylib-tts-more');
    const languageSelect = tools.querySelector('[aria-label="Language to install"]');
    const languages = [...languageSelect.options].map(option => option.value);
    const mode = tools.querySelector('[aria-label="Speech engine"]').value;
    click('▶ Play');
    for (let i = 0; i < 30 && !window.spoken.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
    const readingLanguage = tools.querySelector('[aria-label="Reading language"]').selectedOptions[0].textContent;
    return { languages, mode, readingLanguage, spoken: window.spoken[0], localCalls: window.localSpeechRequests.length };
  })()`);
  assert.equal(fallback.mode, 'local');
  assert.deepEqual(fallback.languages, ['', 'ru']);
  assert.equal(fallback.readingLanguage, 'Use book language · Russian');
  assert.match(fallback.spoken.text, /[А-Яа-яЁё]/);
  assert.equal(fallback.spoken.locale, 'ru-RU');
  assert.equal(fallback.localCalls, 0, 'Russian text falls back to system speech with English models only');
  const override = await evalJs(`(async () => {
    const selector = document.querySelector('[aria-label="Reading language"]');
    selector.value = 'fr';
    selector.dispatchEvent(new Event('change'));
    for (let i = 0; i < 30 && (selector.disabled || !window.localSpeechRequests.length); i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const voice = document.querySelector('[aria-label="Local voice"]');
    return { requestLanguage: window.localSpeechRequests[0]?.language, voice: voice.value, visible: !voice.hidden };
  })()`);
  assert.deepEqual(override, { requestLanguage: 'fr', voice: 'ff_siwis', visible: true });
  const installCheck = await evalJs(`(async () => {
    const languages = document.querySelector('[aria-label="Language to install"]');
    languages.value = 'ru';
    languages.dispatchEvent(new Event('change'));
    const button = [...document.querySelectorAll('.mylib-tts-more button')]
      .find(button => button.textContent === 'Install voices');
    button.click();
    for (let i = 0; i < 30 && !languages.hidden; i++) await new Promise(resolve => setTimeout(resolve, 50));
    return { requests: window.voiceInstallRequests, pickerHidden: languages.hidden && button.hidden };
  })()`);
  assert.deepEqual(installCheck.requests, ['ru']);
  assert(installCheck.pickerHidden, 'The installer is hidden once all languages are available');
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });

  assert.strictEqual(errors.length, 0, `Browser console/runtime errors: ${errors.join(' | ')}`);
  socket.close();
  console.log('ALL BROWSER E2E TESTS PASSED');
} finally {
  chrome.kill();
  serverProc.kill();
  await sleep(400);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
