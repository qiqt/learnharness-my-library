// Reads aloud with system voices or a speech service.

const MAX_CHUNK = 240;

/** Split text into natural spoken sentences with [start, end] offsets into `text`. */
export function splitSentences(text) {
  const out = [];
  const len = text.length;
  let start = 0;
  const pushSpan = (a, b) => {
    while (a < b && /\s/.test(text[a])) a += 1;
    while (b > a && /\s/.test(text[b - 1])) b -= 1;
    if (b <= a) return;
    // Break overly long sentences at commas/semicolons/spaces so each request has a bounded length.
    if (b - a > MAX_CHUNK) {
      let cur = a;
      while (cur < b) {
        let cut = Math.min(b, cur + MAX_CHUNK);
        if (cut < b) {
          const punct = Math.max(text.lastIndexOf('; ', cut), text.lastIndexOf(', ', cut), text.lastIndexOf(' — ', cut));
          const space = text.lastIndexOf(' ', cut);
          if (punct > cur + 60) cut = punct + 1;
          else if (space > cur + 40) cut = space;
        }
        pushSpan(cur, cut);
        cur = cut;
      }
      return;
    }
    const slice = text.slice(a, b);
    if (/[A-Za-zА-Яа-яЁё0-9]/.test(slice)) out.push({ text: slice, start: a, end: b });
  };

  for (let i = 0; i < len; i += 1) {
    const ch = text[i];
    if (ch === '\n') {
      pushSpan(start, i);
      start = i + 1;
      continue;
    }
    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      let end = i + 1;
      while (end < len && /["'»”’)\]]/.test(text[end])) end += 1;
      if (end >= len || /\s/.test(text[end])) {
        // Avoid splitting after very short abbreviations like "p." or "Dr." or initials "A."
        const prevWord = text.slice(Math.max(start, i - 6), i);
        const isAbbrev = ch === '.' && /(?:^|\s)(?:p|pp|fig|ch|dr|mr|mrs|ms|vs|etc|eg|ie|г|т|с|стр|рис|[A-ZА-Я])$/i.test(prevWord);
        if (!isAbbrev) {
          pushSpan(start, end);
          start = end;
          i = end - 1;
        }
      }
    }
  }
  if (start < len) pushSpan(start, len);
  return out;
}

/** Collect all text nodes under `root` mapped into a single string with offset table. */
function collectTextMap(root, blockSelector) {
  const doc = root.ownerDocument;
  const pieces = []; // { node, start, end, block }
  let full = '';

  const walkElement = (el, block) => {
    const walker = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
    let node;
    while ((node = walker.nextNode())) {
      const raw = node.nodeValue || '';
      if (!raw) continue;
      if (full && !/\s$/.test(full) && !/^\s/.test(raw)) full += ' ';
      const start = full.length;
      full += raw;
      pieces.push({ node, start, end: full.length, block });
    }
  };

  if (blockSelector) {
    const blocks = root.querySelectorAll(blockSelector);
    for (const block of blocks) {
      if (full && !full.endsWith('\n')) full += '\n';
      walkElement(block, block);
    }
  } else {
    walkElement(root, root);
  }
  return { full, pieces };
}

/** Convert a [start, end] range in the text map to DOM Range objects. */
export function buildRangesForSpan(pieces, start, end, doc) {
  const ranges = [];
  for (const p of pieces) {
    if (p.end <= start) continue;
    if (p.start >= end) break;
    const localStart = Math.max(0, start - p.start);
    const localEnd = Math.min(p.node.nodeValue.length, end - p.start);
    if (localEnd > localStart) {
      try {
        const range = doc.createRange();
        range.setStart(p.node, localStart);
        range.setEnd(p.node, localEnd);
        ranges.push({ range, block: p.block });
      } catch { /* detached node */ }
    }
  }
  return ranges;
}

/** Extract speakable sentences from either a PDF text layer or a structured article DOM. */
export function extractSentences(container, kind) {
  if (!container) return { sentences: [], pieces: [] };
  const selector = kind === 'pdf' ? null : 'h1, h2, h3, h4, p, li, blockquote, figcaption';
  const { full, pieces } = collectTextMap(container, selector);
  const sentences = splitSentences(full);
  return { sentences, pieces };
}

/** Paint highlight rectangles onto a PDF page overlay layer from DOM ranges. */
export function paintPdfOverlay(sheetEl, overlayEl, ranges, className) {
  if (!sheetEl || !overlayEl) return null;
  for (const old of [...overlayEl.querySelectorAll(`.${className}`)]) old.remove();
  if (!ranges || !ranges.length) return null;
  const sheetRect = sheetEl.getBoundingClientRect();
  if (!sheetRect.width || !sheetRect.height) return null;
  const doc = sheetEl.ownerDocument;
  let firstEl = null;
  for (const item of ranges) {
    const rects = item.range.getClientRects();
    for (const r of rects) {
      if (r.width < 1 || r.height < 1) continue;
      const box = doc.createElement('div');
      box.className = className;
      box.style.left = `${((r.left - sheetRect.left) / sheetRect.width) * 100}%`;
      box.style.top = `${((r.top - sheetRect.top) / sheetRect.height) * 100}%`;
      box.style.width = `${(r.width / sheetRect.width) * 100}%`;
      box.style.height = `${(r.height / sheetRect.height) * 100}%`;
      overlayEl.append(box);
      if (!firstEl) firstEl = box;
    }
  }
  return firstEl;
}

// Use the same language check as the local speech worker.
export function localVoiceLanguage(text) {
  const cyrillic = (text.match(/[А-Яа-яЁё]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return cyrillic > 0 && cyrillic >= latin ? 'ru' : 'en';
}

/** Pick a system voice that matches the reading language. */
export function pickVoiceForText(voices, locale, preferredUri) {
  if (!voices || !voices.length) return null;
  if (preferredUri && preferredUri !== 'auto') {
    const chosen = voices.find(v => v.voiceURI === preferredUri || v.name === preferredUri);
    if (chosen) return chosen;
  }
  const wanted = locale.toLowerCase();
  const matching = voices.filter(v => v.lang?.toLowerCase().split('-')[0] === wanted.split('-')[0]);
  const exact = matching.filter(v => v.lang.toLowerCase() === wanted);
  const candidates = exact.length ? exact : matching;
  return candidates.find(v => /natural|neural/i.test(v.name)) || candidates[0] || null;
}

/**
 * Create a TTS controller bound to the reader window.
 * callbacks:
 *   getPageTarget() -> Promise<{ kind: 'pdf'|'dom', pageNum, container, sheetEl?, overlayEl? } | null>
 *   advancePage() -> Promise<boolean> (returns true if moved to a next page/section)
 *   speakNeural(text, speed) -> Promise<{ mimeType, data }>
 *   onStateChange(state) -> void
 *   onError(message) -> void
 */
export function createTtsController(win, callbacks) {
  const doc = win.document;
  let playing = false;
  let paused = false;
  let engine = 'system'; // 'system' | 'neural'
  let rate = 1.0;
  let voiceUri = 'auto';
  let runToken = 0;

  let currentTarget = null;
  let currentPieces = [];
  let sentences = [];
  let sentenceIndex = 0;
  let resumeIndex = 0;
  let activeAudio = null;
  let activeAudioUrl = null;
  let activeBlockEl = null;
  let prefetchCache = null; // { key, promise }

  const hasCustomHighlights = Boolean(win.CSS && win.CSS.highlights && typeof win.Highlight === 'function');

  const clearHighlights = () => {
    if (currentTarget && currentTarget.overlayEl) {
      currentTarget.overlayEl.replaceChildren();
    }
    if (activeBlockEl) {
      activeBlockEl.classList.remove('is-tts-active');
      activeBlockEl = null;
    }
    if (hasCustomHighlights) {
      try {
        win.CSS.highlights.delete('mylib-tts-sentence');
        win.CSS.highlights.delete('mylib-tts-word');
      } catch { /* ignore */ }
    }
  };

  const emitState = () => {
    callbacks.onStateChange({
      playing,
      paused,
      engine,
      rate,
      voiceUri,
      sentenceIndex,
      sentenceCount: sentences.length,
    });
  };

  const discardPrefetch = () => {
    const queued = prefetchCache;
    prefetchCache = null;
    void queued?.promise.then(item => { if (item?.url) URL.revokeObjectURL(item.url); });
  };

  const stopAudio = () => {
    if (win.speechSynthesis) {
      try { win.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
    if (activeAudio) {
      try { activeAudio.pause(); activeAudio.src = ''; } catch { /* ignore */ }
      activeAudio = null;
    }
    if (activeAudioUrl) {
      try { URL.revokeObjectURL(activeAudioUrl); } catch { /* ignore */ }
      activeAudioUrl = null;
    }
    discardPrefetch();
  };

  const scrollIntoComfortZone = el => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const rect = el.getBoundingClientRect();
    const vh = win.innerHeight || 800;
    if (rect.top < 110 || rect.bottom > vh - 160) {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
    }
  };

  const highlightSpan = (start, end, isWord = false) => {
    if (!currentTarget) return;
    const ranges = buildRangesForSpan(currentPieces, start, end, doc);
    if (!ranges.length) return;
    if (currentTarget.kind === 'pdf') {
      const cls = isWord ? 'mylib-tts-word' : 'mylib-tts-sent';
      const firstBox = paintPdfOverlay(currentTarget.sheetEl, currentTarget.overlayEl, ranges, cls);
      if (!isWord && firstBox) scrollIntoComfortZone(firstBox);
    } else {
      if (!isWord) {
        if (activeBlockEl && activeBlockEl !== ranges[0].block) activeBlockEl.classList.remove('is-tts-active');
        activeBlockEl = ranges[0].block;
        if (activeBlockEl && activeBlockEl !== currentTarget.container) {
          activeBlockEl.classList.add('is-tts-active');
          scrollIntoComfortZone(activeBlockEl);
        }
      }
      if (hasCustomHighlights) {
        try {
          const hl = new win.Highlight(...ranges.map(r => r.range));
          win.CSS.highlights.set(isWord ? 'mylib-tts-word' : 'mylib-tts-sentence', hl);
        } catch { /* ignore */ }
      }
    }
  };

  const getNeuralAudio = async (text, spd) => {
    const res = await callbacks.speakNeural(text, spd, engine);
    const bin = atob(res.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return {
      url: URL.createObjectURL(new Blob([bytes], { type: res.mimeType || 'audio/wav' })),
      applyClientSpeed: Boolean(res.applyClientSpeed),
    };
  };

  const speakSentenceSystem = (sentence, token) => new Promise((resolve, reject) => {
    if (!win.speechSynthesis || typeof win.SpeechSynthesisUtterance !== 'function') {
      reject(new Error('Speech synthesis is not available in this browser.'));
      return;
    }
    const utt = new win.SpeechSynthesisUtterance(sentence.text);
    utt.rate = rate;
    const voices = win.speechSynthesis.getVoices ? win.speechSynthesis.getVoices() : [];
    const locale = callbacks.getSpeechLocale?.(sentence.text) || (localVoiceLanguage(sentence.text) === 'ru' ? 'ru-RU' : 'en-US');
    const voice = pickVoiceForText(voices, locale, engine === 'system' ? voiceUri : 'auto');
    if (voice) utt.voice = voice;
    utt.lang = voice?.lang || locale;

    utt.onboundary = event => {
      if (token !== runToken || !playing) return;
      if (event.name === 'word' && typeof event.charIndex === 'number') {
        const wStart = sentence.start + event.charIndex;
        let wLen = event.charLength || 0;
        if (!wLen) {
          const tail = sentence.text.slice(event.charIndex);
          const m = /^[^\s]+/.exec(tail);
          wLen = m ? m[0].length : 1;
        }
        highlightSpan(wStart, Math.min(sentence.end, wStart + wLen), true);
      }
    };
    utt.onend = () => resolve('end');
    utt.onerror = event => {
      if (event && (event.error === 'interrupted' || event.error === 'canceled')) resolve('cancelled');
      else reject(new Error(`Speech error: ${(event && event.error) || 'unknown'}`));
    };
    win.speechSynthesis.speak(utt);
  });

  const usesGeneratedAudio = sentence => engine !== 'system'
    && (engine !== 'local' || callbacks.hasLocalVoice(sentence.text));

  const speakSentenceNeural = async (sentence, nextSentence, token) => {
    const cacheKey = `${engine}|${sentence.text}|${rate}`;
    let item;
    if (prefetchCache && prefetchCache.key === cacheKey) {
      const { promise } = prefetchCache;
      prefetchCache = null;
      item = await promise;
    } else {
      discardPrefetch();
      item = await getNeuralAudio(sentence.text, rate);
    }
    if (!item || !item.url) throw new Error('Could not generate neural TTS audio.');
    if (token !== runToken || !playing) {
      URL.revokeObjectURL(item.url);
      return 'cancelled';
    }
    // Load the next clip while this one plays.
    if (nextSentence && usesGeneratedAudio(nextSentence)) {
      const nextKey = `${engine}|${nextSentence.text}|${rate}`;
      prefetchCache = { key: nextKey, promise: getNeuralAudio(nextSentence.text, rate).catch(() => null) };
    }
    return new Promise((resolve, reject) => {
      const audio = new win.Audio(item.url);
      if (item.applyClientSpeed) {
        audio.playbackRate = rate;
        if ('preservesPitch' in audio) audio.preservesPitch = true;
      }
      activeAudio = audio;
      activeAudioUrl = item.url;
      audio.onended = () => {
        if (activeAudioUrl === item.url) { URL.revokeObjectURL(item.url); activeAudioUrl = null; activeAudio = null; }
        resolve('end');
      };
      audio.onerror = () => {
        if (activeAudioUrl === item.url) { URL.revokeObjectURL(item.url); activeAudioUrl = null; activeAudio = null; }
        reject(new Error('Could not play neural TTS audio.'));
      };
      audio.play().catch(err => reject(err));
    });
  };

  const runLoop = async (token, startIdx = 0) => {
    let emptyPageStreak = 0;
    let idx = startIdx;

    while (token === runToken && playing) {
      clearHighlights();
      const target = await callbacks.getPageTarget();
      if (token !== runToken || !playing) break;
      if (!target || !target.container) {
        playing = false; paused = false; emitState();
        return;
      }
      currentTarget = target;
      const extracted = extractSentences(target.container, target.kind);
      sentences = extracted.sentences;
      currentPieces = extracted.pieces;

      if (!sentences.length) {
        emptyPageStreak += 1;
        if (emptyPageStreak >= 5) {
          callbacks.onError('No readable text was found on these pages (scanned pages cannot be read aloud).');
          stop();
          return;
        }
        const moved = await callbacks.advancePage();
        if (!moved || token !== runToken || !playing) { stop(); return; }
        idx = 0;
        continue;
      }

      emptyPageStreak = 0;
      sentenceIndex = Math.max(0, Math.min(idx, sentences.length - 1));
      resumeIndex = sentenceIndex;
      emitState();

      for (; sentenceIndex < sentences.length; sentenceIndex += 1) {
        if (token !== runToken || !playing) return;
        resumeIndex = sentenceIndex;
        const sent = sentences[sentenceIndex];
        const nextSent = sentences[sentenceIndex + 1] || null;
        highlightSpan(sent.start, sent.end, false);
        emitState();
        if (callbacks.onSentenceProgress) callbacks.onSentenceProgress(sentenceIndex, sentences.length);
        try {
          const outcome = usesGeneratedAudio(sent)
            ? await speakSentenceNeural(sent, nextSent, token)
            : await speakSentenceSystem(sent, token);
          if (outcome === 'cancelled' || token !== runToken || !playing) return;
        } catch (error) {
          if (token !== runToken) return;
          callbacks.onError(error && error.message ? error.message : String(error));
          stop();
          return;
        }
      }

      // Continue reading on the next page.
      clearHighlights();
      resumeIndex = 0;
      const moved = await callbacks.advancePage();
      if (!moved || token !== runToken || !playing) {
        stop();
        return;
      }
      idx = 0;
    }
  };

  const start = (fromIndex = resumeIndex) => {
    stopAudio();
    clearHighlights();
    runToken += 1;
    playing = true;
    paused = false;
    resumeIndex = Math.max(0, Number(fromIndex) || 0);
    emitState();
    void runLoop(runToken, resumeIndex);
  };

  const pause = () => {
    if (!playing || paused) return;
    paused = true;
    if (engine !== 'system' && activeAudio) {
      try { activeAudio.pause(); } catch { /* ignore */ }
    } else if (win.speechSynthesis) {
      try { win.speechSynthesis.pause(); } catch { /* ignore */ }
    }
    emitState();
  };

  const resume = () => {
    if (!playing || !paused) return;
    paused = false;
    if (engine !== 'system' && activeAudio) {
      activeAudio.play().catch(() => {});
    } else if (win.speechSynthesis) {
      try { win.speechSynthesis.resume(); } catch { /* ignore */ }
    }
    emitState();
  };

  const stop = () => {
    runToken += 1;
    playing = false;
    paused = false;
    stopAudio();
    clearHighlights();
    emitState();
  };

  const refreshVoice = () => {
    if (paused) stop();
    else if (playing) start(sentenceIndex);
    else discardPrefetch();
  };

  const jumpSentence = delta => {
    if (!playing) return;
    const next = Math.max(0, Math.min(sentences.length - 1, sentenceIndex + delta));
    start(next);
  };

  const normWords = s => String(s || '')
    .toLowerCase()
    .replace(/[\u00AD‐-]\s+/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

  const findSentenceForSelection = (container, kind, snippet, anchor) => {
    const { sentences: list, pieces } = extractSentences(container, kind);
    if (!list.length) return 0;

    // First match the selection by its position in the text layer.
    if (anchor && anchor.node && container.contains(anchor.node)) {
      let targetNode = anchor.node;
      let targetOffset = anchor.offset || 0;
      if (targetNode.nodeType !== 3) {
        const walker = doc.createTreeWalker(targetNode, 4 /* SHOW_TEXT */);
        const firstText = walker.nextNode();
        if (firstText) { targetNode = firstText; targetOffset = 0; }
      }
      const piece = pieces.find(p => p.node === targetNode);
      if (piece) {
        const charPos = piece.start + Math.min(targetOffset, (piece.node.nodeValue || '').length);
        let idx = list.findIndex(s => charPos >= s.start && charPos <= s.end);
        if (idx < 0) idx = list.findIndex(s => s.end >= charPos);
        if (idx >= 0) return idx;
      }
    }

    // Compare words if the text layer has been rebuilt.
    const cleanQuote = normWords(snippet);
    if (!cleanQuote) return 0;
    const words = cleanQuote.split(' ').filter(Boolean);
    const probes = [
      words.slice(0, 8).join(' '),
      words.slice(0, 5).join(' '),
      words.slice(0, 3).join(' '),
      words.slice(0, 2).join(' '),
    ].filter(p => p.length >= 4);

    // Search individual sentences first, then sliding pair of adjacent sentences (if quote crosses sentence boundary).
    const normSents = list.map(s => normWords(s.text));
    for (const probe of probes) {
      const exactIdx = normSents.findIndex(ns => ns.includes(probe));
      if (exactIdx >= 0) return exactIdx;
      for (let i = 0; i < normSents.length - 1; i += 1) {
        if (`${normSents[i]} ${normSents[i + 1]}`.includes(probe)) return i;
      }
    }
    return 0;
  };

  const startFromTextMatch = (snippet, anchor) => {
    if (!snippet && !anchor) { start(0); return; }
    callbacks.getPageTarget().then(target => {
      if (!target || !target.container) { start(0); return; }
      const idx = findSentenceForSelection(target.container, target.kind, snippet, anchor);
      start(idx);
    }).catch(() => start(0));
  };

  return {
    start,
    pause,
    resume,
    togglePlay: () => { if (!playing) start(resumeIndex); else if (paused) resume(); else pause(); },
    stop,
    jumpSentence,
    startFromTextMatch,
    setResumeIndex: idx => { resumeIndex = Math.max(0, Number(idx) || 0); },
    getResumeIndex: () => resumeIndex,
    setRate: next => {
      rate = Math.max(0.5, Math.min(2.5, Number(next) || 1));
      if (playing && !paused) start(sentenceIndex);
      else emitState();
    },
    setVoice: uri => {
      voiceUri = uri || 'auto';
      if (playing && !paused && engine === 'system') start(sentenceIndex);
      else emitState();
    },
    setEngine: next => {
      const selected = ['local', 'remote', 'system'].includes(next) ? next : 'system';
      if (engine === selected) return;
      engine = selected;
      refreshVoice();
      if (!playing) emitState();
    },
    refreshVoice,
    isPlaying: () => playing,
    isPaused: () => paused,
    dispose: () => { stop(); },
  };
}
