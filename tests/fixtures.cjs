const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { crc32 } = require('node:zlib');

const pageCount = 32;
const pageText = [
  'Deadlock is possible when threads wait for each other.',
  'A consistent lock order prevents this kind of wait.',
  'The first thread should release its lock before retrying.',
  'These issues are managed by agreeing on a lock order.',
  'Tests should include threads that contend for the same lock.',
  'A timeout can expose a problem during testing.',
];
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ZYAAAAASUVORK5CYII=', 'base64');

function pdf(withText) {
  const count = withText ? pageCount : 3;
  const outlineCount = withText ? 10 : 0;
  const pageRefs = Array.from({ length: count }, (_, i) => 6 + 2 * i);
  const firstOutline = 6 + 2 * count;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>',
    '<< /Type /Pages /Count ' + count + ' /Kids [' + pageRefs.map(ref => ref + ' 0 R').join(' ') + '] >>',
    outlineCount ? '<< /Type /Outlines /First ' + firstOutline + ' 0 R /Last ' + (firstOutline + outlineCount - 1) + ' 0 R /Count ' + outlineCount + ' >>' : '<< /Type /Outlines /Count 0 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< >>',
  ];
  for (const ref of pageRefs) {
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents ' + (ref + 1) + ' 0 R >>');
    const stream = withText
      ? 'BT /F1 14 Tf 50 705 Td 22 TL ' + pageText.map(line => '(' + line + ') Tj T*').join(' ') + ' ET'
      : '0.5 g 30 30 400 600 re f';
    objects.push('<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream');
  }
  for (let i = 0; i < outlineCount; i++) {
    const prev = i > 0 ? ' /Prev ' + (firstOutline + i - 1) + ' 0 R' : '';
    const next = i < outlineCount - 1 ? ' /Next ' + (firstOutline + i + 1) + ' 0 R' : '';
    objects.push('<< /Title (Chapter ' + (i + 1) + ') /Parent 3 0 R /Dest [' + pageRefs[i * 3] + ' 0 R /Fit]' + prev + next + ' >>');
  }
  let output = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  objects.forEach((object, i) => {
    offsets.push(String(output.length).padStart(10, '0') + ' 00000 n \n');
    output += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
  });
  const xref = output.length;
  return output + 'xref\n0 ' + offsets.length + '\n' + offsets.join('') +
    'trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
}

function zip(files) {
  const entries = [];
  const directory = [];
  let offset = 0;
  for (const [file, contents] of Object.entries(files)) {
    const name = Buffer.from(file);
    const data = Buffer.from(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    entries.push(local, name, data);
    directory.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(directory.reduce((sum, entry) => sum + entry.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...directory, end]);
}

function epub() {
  const chapters = Array.from({ length: 10 }, (_, i) => 'ch' + (i + 1));
  const links = chapters.map(id => '<li><a href="' + id + '.xhtml">' + id + '</a></li>').join('');
  const items = chapters.map(id => '<item id="' + id + '" href="' + id + '.xhtml" media-type="application/xhtml+xml"/>').join('');
  const spine = chapters.map(id => '<itemref idref="' + id + '"/>').join('');
  const files = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    'book.opf': '<package version="3.0"><metadata><dc:title>Music Theory for Beginners</dc:title><dc:language>en-US</dc:language></metadata><manifest>' + items +
      '<item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/><item id="dot" href="dot.png" media-type="image/png"/></manifest><spine>' + spine + '</spine></package>',
    'nav.xhtml': '<nav epub:type="toc"><ol>' + links + '</ol></nav>',
    'dot.png': image,
  };
  for (const id of chapters) {
    files[id + '.xhtml'] = '<html><body><h1>' + id + '</h1><p>A chord contains several notes. Try playing each note in turn.</p><img src="dot.png" alt="Example"/></body></html>';
  }
  return zip(files);
}

function fixtureLibrary(dataDirectory) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'library-fixtures-'));
  const subject = path.join(root, 'Examples');
  const books = path.join(subject, 'Books');
  const text = path.join(subject, 'Text');
  fs.mkdirSync(books, { recursive: true });
  fs.mkdirSync(text);
  fs.mkdirSync(dataDirectory, { recursive: true });
  fs.writeFileSync(path.join(dataDirectory, 'settings.json'), JSON.stringify({ libraryDir: root, autoExtract: false }));
  fs.writeFileSync(path.join(books, 'Concurrency in Go.pdf'), pdf(true));
  fs.writeFileSync(path.join(books, 'Scanned Notes.pdf'), pdf(false));
  fs.writeFileSync(path.join(books, 'Patterns - скан.pdf'), pdf(false));
  fs.writeFileSync(path.join(books, 'Music Theory for Beginners.epub'), epub());
  const sections = Array.from({ length: 8 }, (_, i) => '<section><title><p>Глава ' + (i + 1) + '</p></title><image l:href="#dot"/><p>Капитализм обсуждается в этой главе.</p></section>').join('');
  const fb2 = '<FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description><title-info><lang>rus</lang></title-info></description><body>' + sections +
    '</body><binary id="dot" content-type="image/png">' + image.toString('base64') + '</binary></FictionBook>';
  fs.writeFileSync(path.join(books, 'Капитализм.fb2'), fb2);
  fs.writeFileSync(path.join(books, 'Patterns.fb2'), fb2);
  fs.writeFileSync(path.join(text, 'Patterns.md'), 'Patterns in the sample book.');
  fs.writeFileSync(path.join(text, 'Капитализм.md'), 'Капитализм. '.repeat(1300));
  const pages = Array.from({ length: pageCount }, (_, i) => '[p. ' + (i + 1) + ']\n\n' + pageText.join(' '));
  fs.writeFileSync(path.join(text, 'Concurrency in Go.md'), pages.join('\n\n'));
  fs.writeFileSync(path.join(subject, 'Reading list.md'), '## Examples\n- [Example site](https://example.com/)\n');
  process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  return books;
}

module.exports = { fixtureLibrary, pageCount };
