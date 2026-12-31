'use strict';
const path = require('node:path');
const { htmlToText } = require('./html-safe.cjs');
const { unzipSync } = require('fflate');
const { XMLParser } = require('fast-xml-parser');
const { mediaFormat, decodeMedia } = require('./media.cjs');

const MAX_FILE = 8 * 1024 * 1024;
const MAX_TEXT = 200000;
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const xml = new XMLParser({ preserveOrder: true, removeNSPrefix: true, ignoreAttributes: false, trimValues: false, parseTagValue: false, processEntities: false });

function xmlText(value) {
  return String(value).replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (match, key) => {
    const lower = key.toLowerCase();
    const names = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (names[lower]) return names[lower];
    const code = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : Number(lower.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}
function children(nodes, tag) {
  const result = [];
  function visit(items) {
    for (const item of items || []) {
      for (const [key, value] of Object.entries(item)) {
        if (key === tag) result.push(item);
        else if (Array.isArray(value)) visit(value);
      }
    }
  }
  visit(nodes);
  return result;
}
function textual(nodes) {
  return children(nodes, '#text').map(n => xmlText(n['#text'])).join('');
}
function officeText(bytes, extension) {
  const patterns = { '.docx': /^word\/document\.xml$/, '.pptx': /^ppt\/slides\/slide\d+\.xml$/, '.xlsx': /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/ };
  let total = 0;
  const files = unzipSync(bytes, { filter(entry) {
    if (!patterns[extension].test(entry.name)) return false;
    total += entry.originalSize;
    if (total > 24 * 1024 * 1024) throw new Error('Office XML exceeds the extraction limit');
    return true;
  } });
  let inflated = 0;
  for (const data of Object.values(files)) {
    inflated += data.byteLength;
    if (inflated > 24 * 1024 * 1024) throw new Error('Office XML exceeds the extraction limit');
  }
  const parse = name => xml.parse(textDecoder.decode(files[name]));
  const names = Object.keys(files).sort((a,b) => a.localeCompare(b, 'en', { numeric: true }));
  if (extension !== '.xlsx') {
    return names.map(name => children(parse(name), 'p').map(node => children(node.p, 't').map(t => textual(t.t)).join('')).join('\n')).join('\n\n');
  }
  const shared = files['xl/sharedStrings.xml'] ? children(parse('xl/sharedStrings.xml'), 'si').map(node => textual(node.si)) : [];
  return names.filter(name => name.includes('/worksheets/')).map(name => {
    return children(parse(name), 'row').map(row => children(row.row, 'c').map(cell => {
      const type = cell[':@']?.['@_t'];
      const raw = children(cell.c, 'v').map(v => textual(v.v)).join('');
      return type === 's' ? shared[Number(raw)] ?? '' : type === 'inlineStr' ? textual(cell.c) : raw;
    }).join('\t')).join('\n');
  }).join('\n\n');
}
async function decodeFile(input, filename, mime = '') {
  const bytes = Buffer.from(input);
  if (bytes.length > MAX_FILE) throw new Error('Maximum file size is 8 MiB');
  const title = path.basename(String(filename || 'document'));
  const extension = path.extname(title).toLowerCase();
  const type = mime.split(';')[0].toLowerCase();
  const media = mediaFormat(extension, type);
  let content;
  if (type === 'application/pdf' || extension === '.pdf') {
    const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const document = await pdf.getDocument({ data: Uint8Array.from(bytes), isEvalSupported: false, useSystemFonts: false, verbosity: 0 }).promise;
    try {
      const blocks = [];
      let length = 0;
      for (let i = 1; i <= document.numPages; i++) {
        const page = await document.getPage(i);
        const { items } = await page.getTextContent();
        const text = items.filter(item => typeof item.str === 'string').map(item => item.str + (item.hasEOL ? '\n' : ' ')).join('');
        length += text.length;
        if (length > MAX_TEXT) throw new Error('Extracted text exceeds 200,000 characters');
        blocks.push(text);
        page.cleanup();
      }
      content = blocks.join('\n\n');
    } finally { await document.destroy(); }
  } else if (['.docx','.pptx','.xlsx'].includes(extension)) {
    content = officeText(bytes, extension);
  } else if (media) {
    content = await decodeMedia(bytes, media);
  } else if (type === 'text/html' || /\.html?$/i.test(title)) {
    content = (await htmlToText(textDecoder.decode(bytes))).text;
  } else {
    if (bytes.includes(0) || (!type.startsWith('text/') && !/\.(txt|md|rst|csv|tsv|jsonl?|ya?ml|xml|toml|js|jsx|ts|tsx|py|c|h|cpp|css|sql|go|java|rb|log|sh|ps1)$/i.test(title) && !['application/json','application/xml'].includes(type))) {
      throw new Error('Unsupported file format');
    }
    content = textDecoder.decode(bytes);
  }
  content = content.trim();
  if (!content) throw new Error('No extractable text in this document');
  if (content.length > MAX_TEXT) throw new Error('Extracted text exceeds 200,000 characters');
  return { content, title };
}
module.exports = { decodeFile, MAX_FILE, MAX_TEXT };
