// Library shelves, inbox and LearnHarness actions.
import { mountReader } from './assets/reader.js';

const libraryIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4v16M8 4v16M12 6l5 14M4 20h4M3 4h6"/><path d="M11 6.5l2.6-.9 5 13.8-2.6.9"/></svg>';
const KIND_LABEL = { book: 'book', note: 'note', link: 'link', video: 'video', file: 'file', question: 'question' };

const el = (doc, tag, className, text) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const errorText = error => (error && error.message ? error.message : String(error));
const subjectLabel = name => name.replace(/^\d{2}\s+/, '');
const unitShort = unit => (unit === 'page' ? 'p.' : 'part');
const when = iso => {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};
const progressText = progress => {
  if (!progress) return '';
  const parts = [];
  if (progress.lessons) parts.push(`${progress.lessons} lesson${progress.lessons === 1 ? '' : 's'}`);
  if (progress.maxPos) parts.push(`taught to ${unitShort(progress.unit)} ${progress.maxPos} of ${progress.total}`);
  if (progress.readerPos) parts.push(`you are on ${unitShort(progress.readerUnit)} ${progress.readerPos}${progress.readerTotal ? ` of ${progress.readerTotal}` : ''}`);
  parts.push(when(progress.lastAt));
  return parts.join(' · ');
};
const randomId = win => (win.crypto && typeof win.crypto.randomUUID === 'function'
  ? win.crypto.randomUUID()
  : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

/** The opening message of a lesson about this item. */
function openerFor(item) {
  if (item.kind === 'question') return `${item.value}\n\n(This is a question from my library inbox.)`;
  if (item.kind === 'video' || item.kind === 'file' || (item.kind === 'link' && item.value)) return `Teach me this from my library inbox: "${item.title}".`;
  if (item.kind === 'link') return `Teach me this saved link from my library: "${item.title}".`;
  const progress = item.progress;
  if (progress && progress.maxPos && progress.maxPos < progress.total) return `Continue teaching me "${item.title}" from my library, from ${progress.unit} ${progress.maxPos + 1}.`;
  if (progress && progress.readerPos > 1) return `Teach me from "${item.title}" in my library. I am reading it myself and I am on ${progress.readerUnit} ${progress.readerPos}.`;
  return `Teach me from "${item.title}" in my library.`;
}

export function activate(ctx) {
  const registrations = [];
  const refreshers = new Set();
  const refreshAll = () => { for (const refresh of refreshers) void refresh(); };

  // Remembered across re-opening the view within this window.
  const ui = { filter: '', open: new Set(), showDone: false, linksOpen: new Set(), reading: null };

  const mountLibrary = (container, signal) => {
    const doc = container.ownerDocument;
    const win = doc.defaultView;
    const root = el(doc, 'div', 'mylib');
    container.append(root);
    let state = null;
    let message = null; // { text, tone }
    let messageTimer = 0;
    let draft = '';
    let closeReader = null;

    const say = (text, tone = 'info') => {
      message = { text, tone };
      win.clearTimeout(messageTimer);
      messageTimer = win.setTimeout(() => { message = null; if (!signal.aborted && !ui.reading) render(); }, 8000);
      if (!ui.reading) render();
    };
    const guarded = fn => async (...args) => {
      try { await fn(...args); } catch (error) { if (!signal.aborted) say(errorText(error), 'error'); }
    };
    const load = async () => {
      const next = await ctx.call('state');
      if (signal.aborted) return;
      state = next;
      if (!ui.reading) render();
    };

    const readResponseError = async response => {
      try {
        const body = await response.json();
        if (body && typeof body.error === 'string' && body.error) return body.error;
      } catch { /* ignore */ }
      return `the app answered ${response.status}`;
    };

    /**
     * Send a message (optionally with native base64 image blocks) directly into an
     * existing lesson without copy-pasting. If a turn is running (409), steers it.
     */
    const sendToExistingLesson = async (chatId, text, images) => {
      const input = { type: 'text', text, ...(images && images.length ? { images } : {}) };
      try {
        const response = await win.fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId, input }),
        });
        if (response.status === 409) {
          const steerRes = await win.fetch(`/api/chats/${encodeURIComponent(chatId)}/steer`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              input: { type: 'steer', id: `steer_${randomId(win)}`, text, ...(images && images.length ? { images } : {}) },
            }),
          });
          if (!steerRes.ok) throw new Error(await readResponseError(steerRes));
          ctx.app.openSession(chatId);
          return;
        }
        if (!response.ok) throw new Error(await readResponseError(response));
        // The server has already persisted the input and claimed the background turn;
        // opening the session attaches to the live stream automatically.
        ctx.app.openSession(chatId);
      } catch (error) {
        let copied = true;
        try { await win.navigator.clipboard.writeText(text); } catch { copied = false; }
        throw new Error(copied
          ? `Could not send directly to that lesson (${errorText(error)}). The message text is copied to your clipboard.`
          : `Could not send directly to that lesson (${errorText(error)}).`);
      }
    };

    /**
     * Start a new lesson with `text` (and optional cropped `images`) as its first message.
     * For plain text, hands off via sessionStorage (matching the app's own start screen).
     * When images are attached, creates the lesson and posts the turn directly to /api/chat.
     */
    const startLesson = async (text, item, images) => {
      let id = null;
      try {
        const response = await win.fetch('/api/chats', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: text.slice(0, 120) }),
        });
        if (!response.ok) throw new Error(await readResponseError(response));
        const created = await response.json();
        if (typeof created.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(created.id)) throw new Error('the app returned no lesson id');
        id = created.id;

        if (images && images.length) {
          const sendRes = await win.fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId: id, input: { type: 'text', text, images } }),
          });
          if (!sendRes.ok) throw new Error(await readResponseError(sendRes));
        } else {
          const stored = JSON.stringify({ text, attempted: false });
          win.sessionStorage.setItem(`lh.openingPrompt.${id}`, stored);
          if (win.sessionStorage.getItem(`lh.openingPrompt.${id}`) !== stored) throw new Error('the opening message could not be handed over');
        }
      } catch (error) {
        let copied = true;
        try { await win.navigator.clipboard.writeText(text); } catch { copied = false; }
        throw new Error(copied
          ? `Could not start the lesson automatically (${errorText(error)}). The message is copied: open a new lesson and paste it with Ctrl+V.`
          : `Could not start the lesson automatically (${errorText(error)}). Type this into a new lesson: ${text}`);
      }
      if (item && item.key) { try { await ctx.call('lesson-started', { key: item.key, chatId: id }); } catch { /* the teacher's first read links it anyway */ } }
      ctx.app.openSession(id);
    };

    /**
     * Turn saved highlights into spaced-repetition flashcards using LearnHarness's built-in
     * Flashcards plugin (file-based AI generation). Falls back to starting a flashcard
     * lesson if the Flashcards plugin is unavailable.
     */
    const exportHighlightsToFlashcards = async (bookTitle, list, item) => {
      const mdLines = [`# ${bookTitle} — Highlights\n`];
      for (const h of list) {
        mdLines.push(`## ${unitShort(h.unit)} ${h.position}\n\n> ${h.text.replace(/\n+/g, '\n> ')}\n`);
        if (h.note) mdLines.push(`Note: ${h.note}\n`);
      }
      const markdown = mdLines.join('\n');
      const deckName = `${bookTitle} — Highlights`;

      const callFlashcards = async (operation, input) => {
        const res = await win.fetch('/api/plugins/flashcards/call', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operation, input }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Flashcards answered ${res.status}`);
        return body.result;
      };

      try {
        const plan = await callFlashcards('preflight-file', { name: deckName, markdown });
        if (plan && plan.existingSourceId) {
          return { message: `Flashcards for this exact set of highlights already exist in “${plan.name}”. Open Flashcards to review them.` };
        }
        if (plan && plan.id) {
          await callFlashcards('start-generation', { preflightId: plan.id, requestId: randomId(win) });
          return { message: `Started generating flashcards for ${list.length} highlight${list.length === 1 ? '' : 's'} in Flashcards (“${deckName}”).` };
        }
      } catch {
        // Open a lesson if Flashcards is unavailable.
      }
      await startLesson(
        `Turn these saved highlights from "${bookTitle}" in my library into concise spaced-repetition flashcards (Question / Answer pairs) and quiz me on them:\n\n${markdown}`,
        item,
      );
      return { message: 'Opened a lesson to create flashcards from your highlights.' };
    };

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
      try { await run(); } catch (error) { if (!signal.aborted) (onError || (problem => say(errorText(problem), 'error')))(error); }
      finally { if (node.isConnected) { node.disabled = false; node.textContent = label; } }
    }, className);
    const matches = item => !ui.filter || `${item.title} ${item.shelf || ''} ${item.subject || ''} ${item.from || ''}`.toLowerCase().includes(ui.filter.toLowerCase());

    const itemRow = (item, options = {}) => {
      const row = el(doc, 'div', 'mylib-row');
      const dot = el(doc, 'span', `mylib-dot${item.progress ? ' is-started' : ''}`);
      dot.title = item.progress ? 'Started' : 'Not started';
      const main = el(doc, 'div', 'mylib-main');
      main.append(el(doc, 'div', 'mylib-title', item.title));
      const meta = [];
      if (options.showSubject && item.subject) meta.push(subjectLabel(item.subject));
      if (item.kind === 'book' && !item.hasText) meta.push('No text copy');
      if (item.highlightCount) meta.push(`${item.highlightCount} highlight${item.highlightCount === 1 ? '' : 's'}`);
      if (item.progress) meta.push(progressText(item.progress));
      if (meta.length) main.append(el(doc, 'div', 'mylib-meta', meta.join(' · ')));
      const actions = el(doc, 'div', 'mylib-actions');
      const hasLesson = item.progress && item.progress.chatId;
      if (item.canRead) actions.append(button('Read', () => openReader(item.key)));
      if (hasLesson) actions.append(button('Open last lesson', () => ctx.app.openSession(item.progress.chatId)));
      actions.append(actionButton(hasLesson ? 'New lesson' : 'Start lesson', 'Starting…', () => startLesson(openerFor(item), item), hasLesson ? 'mylib-btn is-quiet' : 'mylib-btn'));
      if (item.canOpen) actions.append(actionButton(item.kind === 'link' ? 'Open link' : 'Open file', 'Opening…', () => ctx.call('open', { key: item.key }), 'mylib-btn is-quiet'));
      row.append(dot, main, actions);
      return row;
    };

    const inboxRow = entry => {
      const row = el(doc, 'div', `mylib-row${entry.status === 'done' ? ' is-done' : ''}`);
      const badge = el(doc, 'span', 'mylib-kind', KIND_LABEL[entry.kind] || entry.kind);
      const main = el(doc, 'div', 'mylib-main');
      main.append(el(doc, 'div', 'mylib-title', entry.title));
      const meta = [];
      const address = entry.kind === 'question' ? '' : entry.value.replace(/^https?:\/\/(www\.)?/, '');
      if (address && address !== entry.title && entry.value !== entry.title) meta.push(address);
      if (entry.from) meta.push(`from bookmarks: ${entry.from}`);
      if (entry.status === 'started') meta.push('started');
      if (entry.status === 'done') meta.push('done');
      if (meta.length) main.append(el(doc, 'div', 'mylib-meta', meta.join(' · ')));
      const actions = el(doc, 'div', 'mylib-actions');
      const asItem = { key: entry.id, kind: entry.kind, title: entry.title, value: entry.value };
      if (entry.chatId) actions.append(button('Open lesson', () => ctx.app.openSession(entry.chatId)));
      if (entry.status !== 'done') {
        actions.append(actionButton(entry.chatId ? 'New lesson' : 'Start lesson', 'Starting…', () => startLesson(openerFor(asItem), asItem), entry.chatId ? 'mylib-btn is-quiet' : 'mylib-btn'));
        if (entry.kind !== 'question') actions.append(actionButton('Open', 'Opening…', () => ctx.call('open', { key: entry.id }), 'mylib-btn is-quiet'));
        actions.append(button('Done', guarded(async () => { await ctx.call('inbox-set', { id: entry.id, status: 'done' }); await load(); }), 'mylib-btn is-quiet'));
      } else {
        actions.append(button('Not done', guarded(async () => { await ctx.call('inbox-set', { id: entry.id, status: 'new' }); await load(); }), 'mylib-btn is-quiet'));
      }
      actions.append(button('Remove', guarded(async () => { await ctx.call('inbox-remove', { id: entry.id }); await load(); }), 'mylib-btn is-quiet'));
      row.append(badge, main, actions);
      return row;
    };

    const section = (title, count) => {
      const wrap = el(doc, 'section', 'mylib-section');
      const head = el(doc, 'h2', 'mylib-heading', title);
      if (count !== undefined) head.append(el(doc, 'span', 'mylib-count', String(count)));
      wrap.append(head);
      return wrap;
    };

    // Library list
    function render() {
      if (signal.aborted || ui.reading) return;
      const active = doc.activeElement;
      const refocus = active && root.contains(active) ? active.dataset.mylibField : null;
      const caret = refocus ? active.selectionStart : null;
      root.className = 'mylib';
      root.replaceChildren();

      const addForm = el(doc, 'form', 'mylib-add');
      const addInput = el(doc, 'input', 'mylib-input');
      addInput.type = 'text';
      addInput.dataset.mylibField = 'add';
      addInput.placeholder = 'Add to inbox: a link, a file path, or a question you want to understand';
      addInput.setAttribute('aria-label', 'Add to inbox');
      addInput.value = draft;
      addInput.addEventListener('input', () => { draft = addInput.value; });
      const addButton = el(doc, 'button', 'mylib-btn is-primary', 'Add');
      addButton.type = 'submit';
      addForm.append(addInput, addButton);
      addForm.addEventListener('submit', guarded(async event => {
        event.preventDefault();
        const text = draft.trim();
        if (!text) return;
        await ctx.call('inbox-add', { text });
        draft = '';
        await load();
      }));
      root.append(addForm);
      root.append(el(doc, 'p', 'mylib-hint', 'Mention a book by title to use it in a lesson.'));
      if (message) {
        const note = el(doc, 'div', `mylib-message is-${message.tone}`, message.text);
        note.setAttribute('role', message.tone === 'error' ? 'alert' : 'status');
        root.append(note);
      }
      if (!state) { root.append(el(doc, 'p', 'mylib-empty', 'Loading your library…')); return; }
      if (!state.exists) {
        root.append(el(doc, 'p', 'mylib-empty', `No library folder was found at ${state.libraryDir}.`));
        root.append(button('Choose the folder in settings', () => ctx.app.openSettings()));
        return;
      }

      if (state.extracting) {
        root.append(el(doc, 'div', 'mylib-message', `Creating text copy (${state.extracting.done + 1}/${state.extracting.total}): ${state.extracting.title}…`));
      }

      // Prominent resume banner for the last opened book and exact page
      if (state.lastOpened && !ui.filter) {
        const resume = el(doc, 'div', 'mylib-resume');
        const infoBox = el(doc, 'div', 'mylib-main');
        infoBox.append(
          el(doc, 'div', 'mylib-resume-label', 'Where you left off'),
          el(doc, 'div', 'mylib-title', state.lastOpened.title),
          el(doc, 'div', 'mylib-meta', `${subjectLabel(state.lastOpened.subject || '')} · ${unitShort(state.lastOpened.unit)} ${state.lastOpened.position}${state.lastOpened.total ? ` of ${state.lastOpened.total}` : ''} · ${when(state.lastOpened.at)}`),
        );
        resume.append(infoBox, button('Resume reading', () => openReader(state.lastOpened.key), 'mylib-btn is-primary'));
        root.append(resume);
      }

      const filter = el(doc, 'input', 'mylib-input mylib-filter');
      filter.type = 'search';
      filter.dataset.mylibField = 'filter';
      filter.placeholder = 'Search titles, shelves and subjects';
      filter.setAttribute('aria-label', 'Search your library');
      filter.value = ui.filter;
      filter.addEventListener('input', () => { ui.filter = filter.value; render(); });
      root.append(filter);

      const started = state.started.filter(matches);
      if (started.length) {
        const wrap = section('Continue');
        for (const item of started) wrap.append(itemRow(item, { showSubject: true }));
        root.append(wrap);
      }

      const inboxAll = state.inbox.filter(matches);
      const open = inboxAll.filter(entry => entry.status !== 'done');
      const done = inboxAll.filter(entry => entry.status === 'done');
      const inbox = section('Inbox', open.length);
      if (!state.inbox.length) inbox.append(el(doc, 'p', 'mylib-empty', 'Nothing here yet. Add anything you want to learn later with the box above.'));
      for (const entry of open) inbox.append(inboxRow(entry));
      if (ui.showDone) for (const entry of done) inbox.append(inboxRow(entry));
      const inboxTools = el(doc, 'div', 'mylib-tools');
      if (done.length) inboxTools.append(button(ui.showDone ? 'Hide done' : `Show done (${done.length})`, () => { ui.showDone = !ui.showDone; render(); }, 'mylib-btn is-quiet'));
      if (state.bookmarksAvailable) {
        inboxTools.append(button('Add my Read–Watch bookmarks', guarded(async () => {
          const result = await ctx.call('inbox-import-bookmarks');
          await load();
          say(result.added ? `Added ${result.added} bookmark${result.added === 1 ? '' : 's'} that were not already in your library.` : 'No new Read–Watch bookmarks. The rest are already in your library or inbox.');
        }), 'mylib-btn is-quiet'));
      }
      if (inboxTools.childElementCount) inbox.append(inboxTools);
      if (!ui.filter || inboxAll.length) root.append(inbox);

      const subjects = section('Subjects');
      let shown = 0;
      for (const subject of state.subjects) {
        const items = subject.items.filter(matches);
        const links = subject.links.filter(matches);
        if (ui.filter && !items.length && !links.length) continue;
        shown += 1;
        const details = el(doc, 'details', 'mylib-subject');
        details.open = Boolean(ui.filter) || ui.open.has(subject.name);
        details.addEventListener('toggle', () => { if (details.open) ui.open.add(subject.name); else ui.open.delete(subject.name); });
        const summary = el(doc, 'summary', 'mylib-summary');
        summary.append(el(doc, 'span', 'mylib-subject-name', subjectLabel(subject.name)));
        const startedCount = subject.items.filter(item => item.progress).length;
        const counts = [`${subject.items.length} to read`];
        if (startedCount) counts.push(`${startedCount} started`);
        if (subject.links.length) counts.push(`${subject.links.length} links`);
        summary.append(el(doc, 'span', 'mylib-meta', counts.join(' · ')));
        details.append(summary);
        let shelf = null;
        for (const item of items) {
          if (item.shelf !== shelf) { shelf = item.shelf; if (shelf) details.append(el(doc, 'h3', 'mylib-shelf', shelf)); }
          details.append(itemRow(item));
        }
        if (links.length) {
          const linkWrap = el(doc, 'details', 'mylib-links');
          linkWrap.open = Boolean(ui.filter) || ui.linksOpen.has(subject.name);
          linkWrap.addEventListener('toggle', () => { if (linkWrap.open) ui.linksOpen.add(subject.name); else ui.linksOpen.delete(subject.name); });
          linkWrap.append(el(doc, 'summary', 'mylib-shelf', `Saved links (${links.length})`));
          let group = null;
          for (const link of links) {
            if (link.shelf !== group) { group = link.shelf; if (group) linkWrap.append(el(doc, 'h4', 'mylib-group', group)); }
            linkWrap.append(itemRow(link));
          }
          details.append(linkWrap);
        }
        subjects.append(details);
      }
      if (!shown) subjects.append(el(doc, 'p', 'mylib-empty', ui.filter ? 'Nothing in your library matches that search.' : 'The library folder has no subject folders yet.'));
      root.append(subjects);

      const foot = el(doc, 'div', 'mylib-footrow');
      foot.append(
        el(doc, 'span', 'mylib-foot', `Reading from ${state.libraryDir}.`),
        actionButton('Check for new books', 'Scanning…', async () => {
          const res = await ctx.call('extract-missing');
          await load();
          say(res.extracted ? `Created text copies for ${res.extracted} new book${res.extracted === 1 ? '' : 's'}.` : 'All readable books already have text copies.');
        }, 'mylib-btn is-quiet'),
      );
      root.append(foot);

      if (refocus) {
        const field = root.querySelector(`[data-mylib-field="${refocus}"]`);
        if (field) { field.focus(); try { field.setSelectionRange(caret, caret); } catch { /* search inputs may refuse */ } }
      }
    }

    function openReader(key) {
      ui.reading = key;
      if (closeReader) closeReader();
      closeReader = mountReader({
        root,
        ctx,
        key,
        signal,
        startLesson,
        sendToExistingLesson,
        exportHighlightsToFlashcards,
        onLeave: () => {
          closeReader = null;
          ui.reading = null;
          if (!signal.aborted) { render(); void load().catch(() => {}); }
        },
      });
    }

    const refresh = () => load().catch(error => { if (!signal.aborted) say(errorText(error), 'error'); });
    refreshers.add(refresh);
    if (ui.reading) openReader(ui.reading); else render();
    void refresh();
    return () => {
      refreshers.delete(refresh);
      win.clearTimeout(messageTimer);
      if (closeReader) closeReader();
      root.remove();
    };
  };

  registrations.push(ctx.registerView({ id: 'library', name: 'Library', mount: mountLibrary }));
  registrations.push(ctx.registerAction({ id: 'open', name: 'Library', icon: libraryIcon, run: () => ctx.app.openView('library') }));
  registrations.push(ctx.placeAction({ id: 'open-sidebar', actionId: 'open', location: 'sidebar' }));
  registrations.push(ctx.onNotification(event => { if ((!event.pluginId || event.pluginId === ctx.manifest.id) && event.topic === 'changed') refreshAll(); }));
  registrations.push(ctx.onResync(refreshAll));

  // Compact one-line presentation of the library tools inside a lesson.
  for (const toolName of ['library_find', 'library_read', 'library_search']) {
    registrations.push(ctx.registerToolRenderer({
      toolName,
      mount(container, tool) {
        const doc = container.ownerDocument;
        const line = el(doc, 'div', 'mylib-tool');
        const details = tool.output && typeof tool.output === 'object' ? tool.output : null;
        if (tool.state === 'output-error') line.textContent = `Library: ${tool.errorText || 'the request failed'}`;
        else if (details && typeof details.summary === 'string') line.textContent = `Library: ${details.summary}`;
        else line.textContent = 'Library: looking…';
        container.append(line);
        return () => line.remove();
      },
    }));
  }

  // Settings: library folder, automatic text extraction, optional neural TTS model endpoint.
  registrations.push(ctx.registerSettings((container, signal) => {
    let handle = null;
    const rows = settings => [
      {
        key: 'libraryDir', type: 'text', label: 'Library folder', value: settings.libraryDir,
        description: 'The folder that holds your subject folders. Leave empty to use Documents\\Learning Library.',
        onChange: async next => {
          const saved = await ctx.call('settings-set', { libraryDir: next });
          if (handle) handle.update({ rows: rows(saved) });
          refreshAll();
        },
      },
      {
        key: 'autoExtract', type: 'toggle', label: 'Automatic text copies', value: Boolean(settings.autoExtract),
        description: 'Automatically create Markdown text copies in each subject’s Text folder when you drop in a new PDF, EPUB, or FB2.',
        onChange: async next => {
          const saved = await ctx.call('settings-set', { autoExtract: Boolean(next) });
          if (handle) handle.update({ rows: rows(saved) });
          refreshAll();
        },
      },
      {
        key: 'ttsUrl', type: 'text', label: 'Speech service URL (optional)', value: settings.ttsUrl || '',
        description: 'OpenAI-compatible /v1/audio/speech URL (e.g. local Kokoro http://localhost:8880/v1/audio/speech or https://api.openai.com/v1/audio/speech). Leave blank to use system or installed voices.',
        onChange: async next => {
          const saved = await ctx.call('settings-set', { ttsUrl: next });
          if (handle) handle.update({ rows: rows(saved) });
        },
      },
      {
        key: 'ttsModel', type: 'text', label: 'Speech model', value: settings.ttsModel || 'kokoro',
        description: 'Model name used by your speech service (e.g. kokoro, tts-1, gpt-4o-mini-tts).',
        onChange: async next => {
          const saved = await ctx.call('settings-set', { ttsModel: next });
          if (handle) handle.update({ rows: rows(saved) });
        },
      },
      {
        key: 'ttsVoice', type: 'text', label: 'Speech voice', value: settings.ttsVoice || 'af_heart',
        description: 'Voice ID used by your speech service (e.g. af_heart, am_adam, alloy, nova).',
        onChange: async next => {
          const saved = await ctx.call('settings-set', { ttsVoice: next });
          if (handle) handle.update({ rows: rows(saved) });
        },
      },
      {
        key: 'ttsApiKey', type: 'text', label: 'Speech service API key (optional)', value: settings.ttsApiKey || '',
        description: 'Enter a key if your speech service requires one.',
        onChange: async next => {
          const saved = await ctx.call('settings-set', { ttsApiKey: next });
          if (handle) handle.update({ rows: rows(saved) });
        },
      },
    ];
    ctx.call('settings-get').then(settings => {
      if (signal.aborted) return;
      handle = ctx.ui.mountSettingsRows(container, { rows: rows(settings) }, { signal });
    }).catch(error => { if (!signal.aborted) container.textContent = errorText(error); });
    return () => { if (handle) handle.dispose(); container.replaceChildren(); };
  }));

  const dispose = () => {
    for (const unregister of registrations.splice(0).reverse()) {
      try { if (typeof unregister === 'function') unregister(); else if (unregister && unregister.dispose) unregister.dispose(); } catch { /* already gone */ }
    }
    refreshers.clear();
  };
  ctx.cleanup(dispose);
  return dispose;
}
