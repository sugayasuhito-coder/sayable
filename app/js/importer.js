// CSV / Excel / 貼り付けテキスト の取り込みと、CSV 書き出し

/** RFC4180 風の CSV パーサ(引用符・改行・BOM 対応) */
export function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += c;
    } else if (c === '"') {
      inQ = true;
    } else if (c === ',' || c === '\t') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}

const EN_HEADERS = ['en', 'english', '英語', '英文', 'sentence', 'front'];
const JA_HEADERS = ['ja', 'jp', 'japanese', '日本語', '和訳', '訳', 'back'];
const NOTE_HEADERS = ['note', 'notes', 'memo', 'メモ', '備考', '状況'];

function isEnglish(s) {
  return /^[\x00-\x7F]*$/.test(s) && /[A-Za-z]/.test(s);
}

/**
 * 2次元配列 → [{en, ja, note}]
 * 1行目がヘッダーならそれで列を決める。無ければ「英語らしい列」を自動判定。
 */
export function rowsToSentences(rows) {
  if (!rows.length) return [];
  const head = rows[0].map(h => String(h).trim().toLowerCase());
  let enCol = head.findIndex(h => EN_HEADERS.includes(h));
  let jaCol = head.findIndex(h => JA_HEADERS.includes(h));
  let noteCol = head.findIndex(h => NOTE_HEADERS.includes(h));
  let body = rows;
  if (enCol >= 0 || jaCol >= 0) {
    body = rows.slice(1);
  } else {
    // ヘッダー無し: 最初の行の内容から判定
    const first = rows[0].map(x => String(x));
    enCol = first.findIndex(isEnglish);
    if (enCol < 0) enCol = 0;
    jaCol = first.findIndex((x, i) => i !== enCol && x.trim() && !isEnglish(x));
    noteCol = first.findIndex((x, i) => i !== enCol && i !== jaCol && x.trim());
  }
  const out = [];
  for (const r of body) {
    const en = enCol >= 0 ? String(r[enCol] ?? '').trim() : '';
    const ja = jaCol >= 0 ? String(r[jaCol] ?? '').trim() : '';
    const note = noteCol >= 0 ? String(r[noteCol] ?? '').trim() : '';
    if (en || ja) out.push({ en, ja, note });
  }
  return out;
}

/**
 * 貼り付けテキスト → [{en, ja, note}]
 *  - 1行1文。「英文 <TAB> 日本語」「英文 | 日本語」「英文 / 日本語」 で和訳を付けられる
 *  - 英語の段落を貼った場合は文単位に分割する
 */
export function parsePasted(text, { splitSentences = true } = {}) {
  const out = [];
  const lines = text.replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    let parts = line.split('\t');
    if (parts.length < 2) parts = line.split(/\s*[|｜]\s*/);
    if (parts.length < 2 && /\s\/\s/.test(line)) parts = line.split(/\s\/\s/);
    if (parts.length >= 2) {
      const en = parts.find(isEnglish) ?? parts[0];
      const ja = parts.find(p => p !== en && !isEnglish(p)) ?? '';
      const note = parts.filter(p => p !== en && p !== ja).join(' ');
      out.push({ en: en.trim(), ja: ja.trim(), note: note.trim() });
      continue;
    }
    if (isEnglish(line) && splitSentences) {
      const sents = line.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [line];
      for (const s of sents) {
        const t = s.trim();
        if (t) out.push({ en: t, ja: '', note: '' });
      }
    } else if (isEnglish(line)) {
      out.push({ en: line, ja: '', note: '' });
    } else {
      out.push({ en: '', ja: line, note: '' });
    }
  }
  return out;
}

/** Excel(.xlsx) は SheetJS を必要時にだけ読み込む */
async function loadSheetJS() {
  if (window.XLSX) return window.XLSX;
  await new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
    s.onload = res;
    s.onerror = () => rej(new Error('Excel 読み込み用ライブラリを取得できませんでした(オンラインで再試行してください)'));
    document.head.appendChild(s);
  });
  return window.XLSX;
}

export async function parseFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
    const XLSX = await loadSheetJS();
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    return rowsToSentences(rows.map(r => r.map(x => String(x))));
  }
  const text = await file.text();
  if (name.endsWith('.csv') || name.endsWith('.tsv')) return rowsToSentences(parseCSV(text));
  return parsePasted(text);
}

export function toCSV(sentences) {
  const esc = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const lines = [['en', 'ja', 'note'].join(',')];
  for (const s of sentences) lines.push([esc(s.en), esc(s.ja), esc(s.note)].join(','));
  return '﻿' + lines.join('\r\n');
}

export function download(filename, content, type = 'text/plain') {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
