// 匿名化チェック: Gemini に送る前・保存する前に、会社や個人が特定されそうな語を見つけて置き換え案を出す。
// 実際の社名・製品名はコードに書かず、端末の設定(ngWords)にだけ登録する。
import { settings } from './settings.js';

const isJa = text => /[぀-ヿ一-鿿]/.test(text);

// 置き換え案(日本語の文には日本語、英語の文には英語)
const REPLACE = {
  acronym: { ja: '関係部署', en: 'the other team' },
  proper: { ja: '〇〇', en: '[name]' },
  money: { ja: '一定の金額', en: 'a certain amount' },
  percent: { ja: '一定の割合', en: 'a certain percentage' },
  count: { ja: '数件', en: 'several cases' },
  people: { ja: '数人', en: 'several people' },
  number: { ja: 'ある数', en: 'a certain number' },
  date: { ja: 'ある日', en: 'a certain date' },
};
export const TYPE_LABELS = {
  ng: 'NGワード', acronym: '略語', proper: '固有名詞', money: '金額', percent: '割合',
  count: '件数', people: '人数', number: '数値', date: '日付',
};

// 英語の文中で大文字始まりでも固有名詞とみなさない語
const COMMON_CAPS = new Set(('I Im Ill Ive Id OK Mr Mrs Ms Dr ' +
  'Monday Tuesday Wednesday Thursday Friday Saturday Sunday ' +
  'January February March April May June July August September October November December ' +
  'English Japanese Japan US USA UK ' +
  // よく使う一般的な略語(特定につながらない)
  'KPI KPIs ROI CEO CFO COO CTO VP HR IT PR FAQ ASAP FYI EOD EOW ETA TBD AI PDF PC Q&A ' +
  'Q1 Q2 Q3 Q4 FY AM PM').split(' ').map(w => w.toLowerCase()));

const NUM = '[0-9０-９][0-9０-９,，.．]*';
const DATE_RES = [
  /\d{4}[\/\-.年]\s?\d{1,2}[\/\-.月]\s?\d{1,2}日?/g,
  /[0-9０-９]{1,2}月[0-9０-９]{1,2}日/g,
  /[0-9０-９]{1,2}月(?:上旬|中旬|下旬|末)?/g,
  /\b\d{1,2}\/\d{1,2}\b/g,
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?\b/g,
];
const NUMBER_RES = [
  ['money', new RegExp(`(?:[¥$€£＄￥]\\s?${NUM}(?:[kKmMbB]|万|億|千)?|${NUM}\\s?(?:億|万|千)?\\s?(?:円|ドル|ユーロ)|${NUM}\\s?(?:億|万)(?![人件])|\\b\\d+(?:\\.\\d+)?\\s?(?:million|billion|thousand|yen|dollars?)\\b)`, 'gi')],
  ['percent', new RegExp(`${NUM}\\s?(?:[%％]|パーセント|percent\\b)`, 'gi')],
  ['count', new RegExp(`${NUM}\\s?件|\\b\\d+\\s?(?:cases|deals|orders|accounts)\\b`, 'gi')],
  ['people', new RegExp(`${NUM}\\s?(?:人|名)|\\b\\d+\\s?(?:people|employees|staff|users|customers)\\b`, 'gi')],
];
// 英大文字の略語(HQ など 2文字以上)
const ACRONYM_RE = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]*(?:&[A-Z0-9]+)*(?![A-Za-z0-9])/g;
// 英字の語(連続する大文字始まりの語はひとまとまりに)
const LATIN_WORDS_RE = /[A-Za-z][A-Za-z0-9'’.\-]*(?:\s+[A-Z][A-Za-z0-9'’.\-]*)*/g;

// 英語の文で、大文字始まりの語の連続
const CAPS_RUN_RE = /(?<![A-Za-z0-9])[A-Z][A-Za-z0-9'’\-]*(?:\s+[A-Z][A-Za-z0-9'’\-]*)*/g;
const isCommon = w => COMMON_CAPS.has(w.replace(/['’.]/g, '').toLowerCase());

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * text を調べ、{ hits: [{ word, type, replace, start, end }], replaced } を返す。
 * replaced は置き換え案をすべて当てた文。hits が空なら問題なし。
 */
export function check(text, ngWords = settings.ngWords || []) {
  const src = String(text || '');
  if (!src.trim()) return { hits: [], replaced: src };
  const lang = isJa(src) ? 'ja' : 'en';
  const found = []; // { start, end, word, type, replace }
  const add = (start, word, type, replace) => {
    const end = start + word.length;
    if (found.some(f => start < f.end && end > f.start)) return; // 先に見つかったもの優先
    found.push({ start, end, word, type, replace });
  };
  // 1) NGワード(設定)
  for (const ng of ngWords) {
    const w = (ng && ng.word || '').trim();
    if (!w) continue;
    const re = new RegExp(escapeRe(w), 'gi');
    for (const m of src.matchAll(re)) add(m.index, m[0], 'ng', (ng.replace || '').trim() || REPLACE.proper[lang]);
  }
  // 2) 日付
  for (const re of DATE_RES) for (const m of src.matchAll(re)) add(m.index, m[0], 'date', REPLACE.date[lang]);
  // 3) 数字+単位
  for (const [type, re] of NUMBER_RES) for (const m of src.matchAll(re)) add(m.index, m[0].trim(), type, REPLACE[type][lang]);
  // 4) 略語
  for (const m of src.matchAll(ACRONYM_RE)) {
    const w = m[0];
    if (w.replace(/[^A-Z]/g, '').length < 2 || COMMON_CAPS.has(w.toLowerCase())) continue;
    add(m.index, w, 'acronym', REPLACE.acronym[lang]);
  }
  // 5) 英字の固有名詞らしい語
  if (lang === 'ja') {
    // 日本語の文に混ざった英字の語は、大文字を含めば固有名詞とみなす(製品名・ツール名など)
    for (const m of src.matchAll(LATIN_WORDS_RE)) {
      const phrase = m[0].replace(/[.'’\-]+$/, '');
      const words = phrase.split(/\s+/);
      if (!/[A-Z]/.test(phrase) || words.every(isCommon)) continue;
      add(m.index, phrase, 'proper', REPLACE.proper.ja);
    }
  } else {
    // 英語の文: 文頭以外で大文字始まりの語(続く場合はひとまとまり)
    for (const m of src.matchAll(CAPS_RUN_RE)) {
      let start = m.index, phrase = m[0];
      const before = src.slice(0, start).trimEnd();
      if (!before || /[.!?:;"“(]$/.test(before)) {
        const first = phrase.match(/^\S+\s*/)[0];
        start += first.length; phrase = phrase.slice(first.length);
      }
      if (!phrase || phrase.split(/\s+/).every(isCommon)) continue;
      add(start, phrase, 'proper', REPLACE.proper.en);
    }
  }
  found.sort((a, b) => a.start - b.start);
  return { hits: found, replaced: apply(src, found) };
}

/** hits の replace を当てた文を返す(確認欄で置き換え語を変えたとき用) */
export function apply(text, hits) {
  let out = '', pos = 0;
  for (const h of [...hits].sort((a, b) => a.start - b.start)) {
    out += text.slice(pos, h.start) + h.replace;
    pos = h.end;
  }
  return out + text.slice(pos);
}

/** 設定画面のテキスト(1行に「語 = 置き換え」)を ngWords に変換 */
export function parseNgWords(text) {
  return String(text || '').split(/\r?\n/).map(line => {
    const m = line.match(/^(.*?)\s*(?:=|→|->|\t)\s*(.*)$/);
    const word = (m ? m[1] : line).trim();
    return word ? { word, replace: (m ? m[2] : '').trim() } : null;
  }).filter(Boolean);
}
export function formatNgWords(list) {
  return (list || []).map(n => n.replace ? `${n.word} = ${n.replace}` : n.word).join('\n');
}
