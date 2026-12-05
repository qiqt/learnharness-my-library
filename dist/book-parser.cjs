'use strict';
// EPUB and FB2 parsing for the reader and Markdown export.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', laquo: '\u00AB', raquo: '\u00BB',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D', copy: '\u00A9',
  reg: '\u00AE', trade: '\u2122', times: '\u00D7', minus: '\u2212', deg: '\u00B0',
  bull: '\u2022', middot: '\u00B7', shy: '', zwsp: '', thsp: ' ', ensp: ' ', emsp: ' ',
};

function decodeEntities(str) {
  if (!str || !str.includes('&')) return str || '';
  return str.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10FFFF) {
        try { return String.fromCodePoint(code); } catch { return ''; }
      }
      return '';
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : full;
  });
}

function parseAttrs(raw) {
  const attrs = {};
  if (!raw) return attrs;
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (let m; (m = re.exec(raw));) {
    const key = m[1].toLowerCase();
    attrs[key] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function stripTags(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  ).replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
}

function cleanInlineText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  ).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n /g, '\n').replace(/ \n/g, '\n').trim();
}

function resolvePosix(baseFile, href) {
  if (!href) return '';
  let clean = href.split('#')[0].split('?')[0];
  try { clean = decodeURIComponent(clean); } catch { /* keep as is */ }
  const dir = path.posix.dirname(baseFile || '');
  const joined = dir === '.' || !dir ? clean : path.posix.join(dir, clean);
  return path.posix.normalize(joined).replace(/^\/+/, '');
}

// ZIP reader for stored and deflated entries
function openZip(filePath) {
  const buf = fs.readFileSync(filePath);
  let eocd = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a valid ZIP/EPUB archive (missing end of central directory).');
  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  const entriesLower = new Map();
  let p = cdOff;
  for (let i = 0; i < cdCount && p + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const comp = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commLen = buf.readUInt16LE(p + 32);
    const locOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/').replace(/^\/+/, '');
    const meta = { name, comp, compSize, uncompSize, locOff };
    entries.set(name, meta);
    entriesLower.set(name.toLowerCase(), meta);
    p += 46 + nameLen + extraLen + commLen;
  }

  const find = name => {
    const clean = String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (entries.has(clean)) return entries.get(clean);
    if (entriesLower.has(clean.toLowerCase())) return entriesLower.get(clean.toLowerCase());
    try {
      const dec = decodeURIComponent(clean);
      if (entries.has(dec)) return entries.get(dec);
      if (entriesLower.has(dec.toLowerCase())) return entriesLower.get(dec.toLowerCase());
    } catch { /* ignore */ }
    return null;
  };

  const readBuffer = name => {
    const meta = find(name);
    if (!meta) return null;
    if (meta.locOff + 30 > buf.length || buf.readUInt32LE(meta.locOff) !== 0x04034b50) return null;
    const lNameLen = buf.readUInt16LE(meta.locOff + 26);
    const lExtraLen = buf.readUInt16LE(meta.locOff + 28);
    const dataStart = meta.locOff + 30 + lNameLen + lExtraLen;
    const slice = buf.subarray(dataStart, dataStart + meta.compSize);
    if (meta.comp === 0) return Buffer.from(slice);
    if (meta.comp === 8) return zlib.inflateRawSync(slice);
    throw new Error(`Unsupported ZIP compression method ${meta.comp} for ${meta.name}`);
  };

  const readText = name => {
    const data = readBuffer(name);
    if (!data) return null;
    return data.toString('utf8').replace(/^\uFEFF/, '');
  };

  return { entries, find, readBuffer, readText };
}

// Convert XHTML to text blocks and image references
function extractBlocksFromHtml(html, chapterPath, zip) {
  let body = html;
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (bodyMatch) body = bodyMatch[1];
  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  const blocks = [];
  const pushImage = (src, alt) => {
    if (!src || /^https?:\/\//i.test(src) || /^data:/i.test(src)) return;
    const resolved = resolvePosix(chapterPath, src);
    if (!resolved) return;
    const entry = zip.find(resolved);
    if (!entry) return;
    blocks.push({ type: 'image', ref: entry.name, alt: (alt || '').trim() });
  };

  // Extract inline images inside any fragment, and return text around them.
  const extractImagesInFragment = fragment => {
    const found = [];
    const imgRe = /<(?:img|image)\b([^>]*?)\/?>/gi;
    for (let m; (m = imgRe.exec(fragment));) {
      const attrs = parseAttrs(m[1]);
      const src = attrs.src || attrs['xlink:href'] || attrs.href || '';
      if (src) found.push({ src, alt: attrs.alt || attrs.title || '' });
    }
    return found;
  };

  // Walk block-level elements in document order.
  const blockRe = /<(h[1-6]|p|blockquote|pre|ul|ol|figure|table|hr|img|svg)\b([^>]*)>([\s\S]*?)<\/\1>|<(hr|img)\b([^>]*?)\/?>/gi;
  let lastIndex = 0;

  const flushLooseText = slice => {
    // Handle text/images inside bare <div> without <p> tags
    if (!slice) return;
    const imgs = extractImagesInFragment(slice);
    const cleaned = cleanInlineText(slice);
    for (const img of imgs) pushImage(img.src, img.alt);
    if (cleaned) {
      for (const part of cleaned.split(/\n{2,}/)) {
        const t = part.trim();
        if (t) blocks.push({ type: 'paragraph', text: t });
      }
    }
  };

  for (let m; (m = blockRe.exec(body));) {
    if (m.index > lastIndex) flushLooseText(body.slice(lastIndex, m.index));
    lastIndex = blockRe.lastIndex;

    const tag = (m[1] || m[4] || '').toLowerCase();
    const attrStr = m[1] ? m[2] : m[5];
    const inner = m[1] ? m[3] : '';
    const attrs = parseAttrs(attrStr);

    if (tag === 'hr') {
      blocks.push({ type: 'hr', ...(attrs.id ? { id: attrs.id } : {}) });
    } else if (tag === 'img') {
      pushImage(attrs.src || '', attrs.alt || attrs.title || '');
    } else if (tag === 'svg') {
      const imgs = extractImagesInFragment(inner);
      for (const img of imgs) pushImage(img.src, img.alt);
    } else if (tag === 'figure') {
      const imgs = extractImagesInFragment(inner);
      for (const img of imgs) pushImage(img.src, img.alt);
      const capMatch = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i.exec(inner);
      const caption = capMatch ? cleanInlineText(capMatch[1]) : cleanInlineText(inner);
      if (caption) blocks.push({ type: 'caption', text: caption, ...(attrs.id ? { id: attrs.id } : {}) });
    } else if (tag.startsWith('h') && tag.length === 2) {
      const imgs = extractImagesInFragment(inner);
      for (const img of imgs) pushImage(img.src, img.alt);
      const text = cleanInlineText(inner);
      const innerIdMatch = !attrs.id ? /\bid\s*=\s*["']([^"']+)["']/i.exec(inner) : null;
      const id = attrs.id || (innerIdMatch ? innerIdMatch[1] : undefined);
      if (text) blocks.push({ type: 'heading', level: Math.min(4, Math.max(1, Number(tag[1]))), text, ...(id ? { id } : {}) });
    } else if (tag === 'pre') {
      const text = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(/^\n+|\n+$/g, '');
      if (text) blocks.push({ type: 'code', text, ...(attrs.id ? { id: attrs.id } : {}) });
    } else if (tag === 'blockquote') {
      const imgs = extractImagesInFragment(inner);
      for (const img of imgs) pushImage(img.src, img.alt);
      const text = cleanInlineText(inner.replace(/<\/p>/gi, '\n'));
      if (text) blocks.push({ type: 'quote', text, ...(attrs.id ? { id: attrs.id } : {}) });
    } else if (tag === 'ul' || tag === 'ol') {
      const items = [];
      const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
      for (let li; (li = liRe.exec(inner));) {
        const imgs = extractImagesInFragment(li[1]);
        for (const img of imgs) pushImage(img.src, img.alt);
        const text = cleanInlineText(li[1]);
        if (text) items.push(text);
      }
      if (items.length) blocks.push({ type: 'list', ordered: tag === 'ol', items, ...(attrs.id ? { id: attrs.id } : {}) });
    } else if (tag === 'table') {
      const rows = [];
      const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
      for (let tr; (tr = trRe.exec(inner));) {
        const cells = [];
        const cellRe = /<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
        for (let c; (c = cellRe.exec(tr[1]));) cells.push(cleanInlineText(c[1]).replace(/\n+/g, ' '));
        if (cells.some(Boolean)) rows.push(cells.join(' | '));
      }
      if (rows.length) blocks.push({ type: 'quote', text: rows.join('\n'), ...(attrs.id ? { id: attrs.id } : {}) });
    } else if (tag === 'p') {
      const imgs = extractImagesInFragment(inner);
      for (const img of imgs) pushImage(img.src, img.alt);
      const text = cleanInlineText(inner);
      const innerIdMatch = !attrs.id ? /\bid\s*=\s*["']([^"']+)["']/i.exec(inner) : null;
      const id = attrs.id || (innerIdMatch ? innerIdMatch[1] : undefined);
      if (text) blocks.push({ type: 'paragraph', text, ...(id ? { id } : {}) });
    }
  }
  if (lastIndex < body.length) flushLooseText(body.slice(lastIndex));
  return blocks;
}

function blocksToPlainText(blocks) {
  const out = [];
  for (const b of blocks) {
    if (b.type === 'heading') out.push(`${'#'.repeat(Math.min(4, Math.max(1, b.level || 2)))} ${b.text}`);
    else if (b.type === 'paragraph' || b.type === 'caption') out.push(b.text);
    else if (b.type === 'quote') out.push(b.text.split('\n').map(l => `> ${l}`).join('\n'));
    else if (b.type === 'code') out.push('```\n' + b.text + '\n```');
    else if (b.type === 'list') out.push(b.items.map((it, i) => `${b.ordered ? `${i + 1}.` : '-'} ${it}`).join('\n'));
    else if (b.type === 'hr') out.push('* * *');
  }
  return out.join('\n\n');
}

// EPUB parser
function resolveHrefPosition(basePath, href, pathToSection, fragToSection) {
  if (!href) return null;
  const hashIdx = href.indexOf('#');
  const frag = hashIdx >= 0 ? href.slice(hashIdx + 1) : '';
  const resolved = resolvePosix(basePath, href);
  if (frag) {
    const key = `${resolved}#${frag}`;
    const pos = fragToSection.get(key) || fragToSection.get(key.toLowerCase()) || fragToSection.get(`#${frag}`) || fragToSection.get(`#${frag.toLowerCase()}`);
    if (pos) return pos;
  }
  return pathToSection.get(resolved) || pathToSection.get(resolved.toLowerCase()) || null;
}

function parseNcxToc(ncxText, ncxPath, pathToSection, fragToSection) {
  const toc = [];
  if (!ncxText) return toc;
  const tokenRe = /<(\/?)navPoint\b[^>]*>|<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<\/navLabel>|<content\b([^>]*?)\/?>/gi;
  let depth = 0;
  let current = null;
  for (let m; (m = tokenRe.exec(ncxText));) {
    if (m[1] === '/') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (m[0].toLowerCase().startsWith('<navpoint')) {
      depth += 1;
      current = { title: '', level: Math.min(4, depth), position: null };
      continue;
    }
    if (m[2] !== undefined && current && !current.title) {
      current.title = stripTags(m[2]).replace(/\s+/g, ' ').trim();
      continue;
    }
    if (m[3] !== undefined && current && current.position === null) {
      const attrs = parseAttrs(m[3]);
      if (attrs.src) {
        const pos = resolveHrefPosition(ncxPath, attrs.src, pathToSection, fragToSection);
        if (pos && current.title) {
          current.position = pos;
          toc.push({ title: current.title, level: current.level, position: pos });
        }
      }
      current = null;
    }
  }
  return toc;
}

function parseNavToc(navText, navPath, pathToSection, fragToSection) {
  const toc = [];
  if (!navText) return toc;
  const navMatch = /<nav\b[^>]*epub:type=["'][^"']*toc[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i.exec(navText)
    || /<nav\b[^>]*>([\s\S]*?)<\/nav>/i.exec(navText);
  if (!navMatch) return toc;
  const inner = navMatch[1];
  const tokenRe = /<(\/?)ol\b[^>]*>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let depth = 0;
  for (let m; (m = tokenRe.exec(inner));) {
    if (m[0].toLowerCase().startsWith('<ol')) { depth += 1; continue; }
    if (m[1] === '/') { depth = Math.max(0, depth - 1); continue; }
    const attrs = parseAttrs(m[2]);
    const title = stripTags(m[3]).replace(/\s+/g, ' ').trim();
    if (!title || !attrs.href) continue;
    const pos = resolveHrefPosition(navPath, attrs.href, pathToSection, fragToSection);
    if (pos) toc.push({ title, level: Math.min(4, Math.max(1, depth)), position: pos });
  }
  return toc;
}

function parseEpub(filePath) {
  const zip = openZip(filePath);
  let opfPath = '';
  const containerXml = zip.readText('META-INF/container.xml');
  if (containerXml) {
    const m = /full-path\s*=\s*["']([^"']+)["']/i.exec(containerXml);
    if (m) opfPath = decodeEntities(m[1]).replace(/^\/+/, '');
  }
  if (!opfPath || !zip.find(opfPath)) {
    for (const name of zip.entries.keys()) {
      if (/\.opf$/i.test(name)) { opfPath = name; break; }
    }
  }
  if (!opfPath) throw new Error('EPUB has no package (.opf) file.');
  const opfText = zip.readText(opfPath);
  if (!opfText) throw new Error('Could not read EPUB package file.');
  const metadata = /<metadata\b[^>]*>([\s\S]*?)<\/metadata>/i.exec(opfText)?.[1] || '';
  const language = cleanInlineText(/<(?:[\w.-]+:)?language\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?language>/i.exec(metadata)?.[1] || '');

  const manifest = new Map();
  let navPath = null;
  let ncxPath = null;
  const itemRe = /<item\b([^>]*?)\/?>/gi;
  for (let m; (m = itemRe.exec(opfText));) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.id || !attrs.href) continue;
    const full = resolvePosix(opfPath, attrs.href);
    manifest.set(attrs.id, { id: attrs.id, href: full, mediaType: attrs['media-type'] || '', properties: attrs.properties || '' });
    if (/\bnav\b/i.test(attrs.properties || '')) navPath = full;
    if (attrs['media-type'] === 'application/x-dtbncx+xml' || /\.ncx$/i.test(full)) ncxPath = full;
  }

  const spineIds = [];
  const spineMatch = /<spine\b([^>]*)>([\s\S]*?)<\/spine>/i.exec(opfText);
  if (spineMatch) {
    const spineAttrs = parseAttrs(spineMatch[1]);
    if (!ncxPath && spineAttrs.toc && manifest.has(spineAttrs.toc)) ncxPath = manifest.get(spineAttrs.toc).href;
    const itemrefRe = /<itemref\b([^>]*?)\/?>/gi;
    for (let m; (m = itemrefRe.exec(spineMatch[2]));) {
      const attrs = parseAttrs(m[1]);
      if (attrs.idref && attrs.linear !== 'no') spineIds.push(attrs.idref);
    }
  }

  const sections = [];
  const pathToSection = new Map();
  const fragToSection = new Map();
  const registerSection = (href, blocks) => {
    const pos = sections.length + 1;
    const firstHeading = blocks.find(b => b.type === 'heading');
    const plain = blocksToPlainText(blocks);
    sections.push({
      position: pos,
      title: firstHeading ? firstHeading.text : `Section ${pos}`,
      blocks,
      text: plain,
    });
    if (!pathToSection.has(href)) {
      pathToSection.set(href, pos);
      pathToSection.set(href.toLowerCase(), pos);
    }
    for (const b of blocks) {
      if (b.id) {
        fragToSection.set(`${href}#${b.id}`, pos);
        fragToSection.set(`${href}#${b.id}`.toLowerCase(), pos);
        fragToSection.set(`#${b.id}`, pos);
        fragToSection.set(`#${b.id}`.toLowerCase(), pos);
      }
    }
  };

  // Collect fragment IDs referenced in TOC so single-file EPUBs split cleanly at TOC anchors.
  const tocAnchorIds = new Set();
  const collectAnchors = text => {
    if (!text) return;
    for (const m of text.matchAll(/(?:src|href)\s*=\s*["'][^"'#]*#([^"']+)["']/gi)) {
      tocAnchorIds.add(decodeEntities(m[1]));
    }
  };
  const navText = navPath ? zip.readText(navPath) : null;
  const ncxText = ncxPath ? zip.readText(ncxPath) : null;
  collectAnchors(navText);
  collectAnchors(ncxText);

  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) continue;
    const html = zip.readText(item.href);
    if (!html) continue;
    const blocks = extractBlocksFromHtml(html, item.href, zip);
    if (!blocks.length) continue;
    // If the entire book (or a huge chunk) lives in one giant XHTML file, split at TOC anchors or h1/h2.
    if (spineIds.length <= 3 && blocks.length > 80) {
      let current = [];
      for (const b of blocks) {
        const isTocBreak = b.id && tocAnchorIds.has(b.id);
        const isHeadingBreak = b.type === 'heading' && b.level <= 2;
        if ((isTocBreak || isHeadingBreak) && current.length >= 1) {
          registerSection(item.href, current);
          current = [];
        }
        if (isTocBreak && b.type === 'paragraph' && b.text.length < 140) {
          current.push({ ...b, type: 'heading', level: 2 });
        } else {
          current.push(b);
        }
      }
      if (current.length) registerSection(item.href, current);
    } else {
      registerSection(item.href, blocks);
    }
  }

  if (!sections.length) throw new Error('EPUB contains no readable sections.');

  let outline = [];
  if (navPath) outline = parseNavToc(navText, navPath, pathToSection, fragToSection);
  if (!outline.length && ncxPath) outline = parseNcxToc(ncxText, ncxPath, pathToSection, fragToSection);
  if (!outline.length) {
    for (const sec of sections) {
      const h = sec.blocks.find(b => b.type === 'heading');
      if (h) outline.push({ title: h.text, level: h.level || 1, position: sec.position });
    }
  }

  const getImage = ref => {
    const entry = zip.find(ref);
    if (!entry) return null;
    const data = zip.readBuffer(entry.name);
    if (!data) return null;
    const ext = path.posix.extname(entry.name).toLowerCase();
    return { mimeType: MIME_BY_EXT[ext] || 'application/octet-stream', data: data.toString('base64') };
  };

  return {
    format: 'epub',
    language,
    unit: 'part',
    total: sections.length,
    sections,
    outline,
    getImage,
    toMarkdown: title => {
      const header = `# ${title}\n\nText copy for reading and LearnHarness import. The original file is in the Books folder.\n\n`;
      return header + sections.map(s => s.text).filter(Boolean).join('\n\n* * *\n\n') + '\n';
    },
  };
}

// FB2 parser (UTF-8 & Windows-1251, embedded <binary> images, section TOC)
function readFb2Text(filePath) {
  const buf = fs.readFileSync(filePath);
  const head = buf.subarray(0, 256).toString('latin1');
  const encMatch = /encoding\s*=\s*["']([^"']+)["']/i.exec(head);
  const enc = (encMatch ? encMatch[1] : 'utf-8').toLowerCase();
  if (enc === 'utf-8' || enc === 'utf8') return buf.toString('utf8').replace(/^\uFEFF/, '');
  try {
    return new TextDecoder(enc).decode(buf).replace(/^\uFEFF/, '');
  } catch {
    return buf.toString('utf8').replace(/^\uFEFF/, '');
  }
}

function parseFb2SectionBlocks(xml, binaries) {
  const blocks = [];
  const pushImg = href => {
    const id = String(href || '').replace(/^#/, '').trim();
    if (id && binaries.has(id)) blocks.push({ type: 'image', ref: id, alt: '' });
  };
  const tokenRe = /<(title|subtitle|p|epigraph|cite|poem|empty-line|image|table)\b([^>]*)>([\s\S]*?)<\/\1>|<(empty-line|image)\b([^>]*?)\/?>/gi;
  for (let m; (m = tokenRe.exec(xml));) {
    const tag = (m[1] || m[4] || '').toLowerCase();
    const attrStr = m[1] ? m[2] : m[5];
    const inner = m[1] ? m[3] : '';
    const attrs = parseAttrs(attrStr);
    if (tag === 'empty-line') {
      continue;
    } else if (tag === 'image') {
      const href = attrs['l:href'] || attrs['xlink:href'] || attrs.href || '';
      pushImg(href);
    } else if (tag === 'title') {
      const text = cleanInlineText(inner.replace(/<\/p>/gi, ' ')).replace(/\s+/g, ' ').trim();
      if (text) blocks.push({ type: 'heading', level: 2, text });
    } else if (tag === 'subtitle') {
      const text = cleanInlineText(inner);
      if (text) blocks.push({ type: 'heading', level: 3, text });
    } else if (tag === 'epigraph' || tag === 'cite' || tag === 'poem') {
      const text = cleanInlineText(inner.replace(/<\/(?:p|v|stanza|text-author)>/gi, '\n'));
      if (text) blocks.push({ type: 'quote', text });
    } else if (tag === 'table') {
      const rows = [];
      const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
      for (let tr; (tr = trRe.exec(inner));) {
        const cells = [];
        const cellRe = /<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
        for (let c; (c = cellRe.exec(tr[1]));) cells.push(cleanInlineText(c[1]).replace(/\n+/g, ' '));
        if (cells.some(Boolean)) rows.push(cells.join(' | '));
      }
      if (rows.length) blocks.push({ type: 'quote', text: rows.join('\n') });
    } else if (tag === 'p') {
      // Check for inline images inside <p>
      const imgRe = /<image\b([^>]*?)\/?>/gi;
      for (let im; (im = imgRe.exec(inner));) {
        const ia = parseAttrs(im[1]);
        pushImg(ia['l:href'] || ia['xlink:href'] || ia.href || '');
      }
      const text = cleanInlineText(inner);
      if (text) blocks.push({ type: 'paragraph', text });
    }
  }
  return blocks;
}

function splitFb2Sections(bodyXml) {
  // Parse nested <section> tree into leaf/meaningful chunks while tracking heading depth.
  const tagRe = /<(\/?)section\b[^>]*>/gi;
  const stack = [{ depth: 0, title: '', chunks: [], start: 0 }];
  const leaves = [];
  let cursor = 0;

  for (let m; (m = tagRe.exec(bodyXml));) {
    const isClose = m[1] === '/';
    const top = stack[stack.length - 1];
    if (m.index > cursor) top.chunks.push(bodyXml.slice(cursor, m.index));
    cursor = tagRe.lastIndex;
    if (!isClose) {
      const node = { depth: stack.length, chunks: [], hasChildSection: false };
      top.hasChildSection = true;
      // Flush parent's own pre-child content (like a Part title + intro) as its own section
      if (top.depth > 0 && top.chunks.length) {
        const joined = top.chunks.join('');
        if (/<(?:p|title|image)\b/i.test(joined)) {
          leaves.push({ depth: top.depth, xml: joined });
        }
        top.chunks = [];
      }
      stack.push(node);
    } else if (stack.length > 1) {
      const finished = stack.pop();
      const joined = finished.chunks.join('');
      if (joined.trim()) leaves.push({ depth: finished.depth, xml: joined });
    }
  }
  if (cursor < bodyXml.length) {
    const rest = bodyXml.slice(cursor).trim();
    if (rest && /<(?:p|title|image)\b/i.test(rest)) leaves.push({ depth: 1, xml: rest });
  }
  return leaves;
}

function parseFb2(filePath) {
  const xml = readFb2Text(filePath);
  const titleInfo = /<title-info\b[^>]*>([\s\S]*?)<\/title-info>/i.exec(xml)?.[1] || '';
  const language = cleanInlineText(/<lang\b[^>]*>([\s\S]*?)<\/lang>/i.exec(titleInfo)?.[1] || '');
  const binaries = new Map();
  const binRe = /<binary\b([^>]*)>([\s\S]*?)<\/binary>/gi;
  for (let m; (m = binRe.exec(xml));) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.id) continue;
    binaries.set(attrs.id, {
      mimeType: attrs['content-type'] || 'image/jpeg',
      data: m[2].replace(/\s+/g, ''),
    });
  }

  const sections = [];
  const outline = [];

  // Optional cover image from <coverpage>
  const coverMatch = /<coverpage\b[^>]*>([\s\S]*?)<\/coverpage>/i.exec(xml);
  const coverBlocks = [];
  if (coverMatch) {
    const im = /<image\b([^>]*?)\/?>/i.exec(coverMatch[1]);
    if (im) {
      const attrs = parseAttrs(im[1]);
      const id = (attrs['l:href'] || attrs['xlink:href'] || attrs.href || '').replace(/^#/, '');
      if (id && binaries.has(id)) coverBlocks.push({ type: 'image', ref: id, alt: 'Cover' });
    }
  }
  const titleMatch = /<book-title\b[^>]*>([\s\S]*?)<\/book-title>/i.exec(xml);
  if (coverBlocks.length) {
    if (titleMatch) coverBlocks.push({ type: 'heading', level: 1, text: cleanInlineText(titleMatch[1]) });
    sections.push({ position: 1, title: 'Cover', blocks: coverBlocks, text: blocksToPlainText(coverBlocks) });
  }

  // Parse all <body> blocks (first is main book, subsequent like notes are grouped cleanly).
  const bodyRe = /<body\b([^>]*)>([\s\S]*?)<\/body>/gi;
  let bodyIdx = 0;
  for (let bm; (bm = bodyRe.exec(xml));) {
    bodyIdx += 1;
    const bodyAttrs = parseAttrs(bm[1]);
    const isNotes = bodyIdx > 1 || (bodyAttrs.name && /notes|comment/i.test(bodyAttrs.name));
    const rawLeaves = splitFb2Sections(bm[2]);
    if (!rawLeaves.length) continue;
    if (isNotes) {
      const allBlocks = [];
      for (const leaf of rawLeaves) allBlocks.push(...parseFb2SectionBlocks(leaf.xml, binaries));
      if (allBlocks.length) {
        const pos = sections.length + 1;
        const label = bodyAttrs.name ? bodyAttrs.name.charAt(0).toUpperCase() + bodyAttrs.name.slice(1) : 'Notes';
        sections.push({ position: pos, title: label, blocks: [{ type: 'heading', level: 2, text: label }, ...allBlocks], text: blocksToPlainText(allBlocks) });
        outline.push({ title: label, level: 1, position: pos });
      }
      continue;
    }
    for (const leaf of rawLeaves) {
      const blocks = parseFb2SectionBlocks(leaf.xml, binaries);
      if (!blocks.length) continue;
      for (const b of blocks) {
        if (b.type === 'heading' && b.level === 2) b.level = Math.min(4, Math.max(1, leaf.depth));
      }
      const pos = sections.length + 1;
      const firstHeading = blocks.find(b => b.type === 'heading');
      const secTitle = firstHeading ? firstHeading.text : `Section ${pos}`;
      sections.push({ position: pos, title: secTitle, blocks, text: blocksToPlainText(blocks) });
      if (firstHeading && !/^[\s*•—-]+$/.test(firstHeading.text)) {
        outline.push({ title: firstHeading.text, level: Math.min(4, Math.max(1, leaf.depth)), position: pos });
      }
    }
  }

  if (!sections.length) throw new Error('FB2 contains no readable sections.');

  const getImage = ref => binaries.get(ref) || null;

  return {
    format: 'fb2',
    language,
    unit: 'part',
    total: sections.length,
    sections,
    outline,
    getImage,
    toMarkdown: title => {
      const header = `# ${title}\n\nText copy for reading and LearnHarness import. The original file is in the Books folder.\n\n`;
      return header + sections.map(s => s.text).filter(Boolean).join('\n\n* * *\n\n') + '\n';
    },
  };
}

// Cached entrypoint
const bookCache = new Map();

function loadEbook(filePath) {
  const stat = fs.statSync(filePath);
  const cached = bookCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.book;
  const ext = path.extname(filePath).toLowerCase();
  let book;
  if (ext === '.epub') book = parseEpub(filePath);
  else if (ext === '.fb2') book = parseFb2(filePath);
  else throw new Error(`Unsupported ebook format: ${ext}`);
  if (bookCache.size >= 4) bookCache.delete(bookCache.keys().next().value);
  bookCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, book });
  return book;
}

module.exports = { loadEbook, parseEpub, parseFb2, openZip };
