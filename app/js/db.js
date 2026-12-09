// IndexedDB データ層。フォルダ / センテンス / 音声キャッシュ を保存する。
// すべてのレコードに updatedAt を持たせ、Googleドライブ同期(sync.js)で新しい方を残す。
// 削除は「墓標(tombstone)」として localStorage に記録し、別の端末にも削除を伝える。

const DB_NAME = 'echophrase'; // 旧名のまま(変更すると既存データが見えなくなる)
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('folders')) {
        db.createObjectStore('folders', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('sentences')) {
        const s = db.createObjectStore('sentences', { keyPath: 'id' });
        s.createIndex('folderId', 'folderId', { unique: false });
      }
      if (!db.objectStoreNames.contains('audio')) {
        db.createObjectStore('audio', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function run(store, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let result;
    const req = fn(os);
    if (req) req.onsuccess = () => { result = req.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

// ---------- 変更通知・削除記録(同期用) ----------
const TOMB_KEY = 'sayable.tombstones';
let changeListener = null;
/** 文やフォルダが変わったときに呼ばれる関数を登録(同期の自動実行に使う) */
export function setChangeListener(fn) { changeListener = fn; }
function changed() { try { changeListener && changeListener(); } catch {} }

export function getTombstones() {
  try { return JSON.parse(localStorage.getItem(TOMB_KEY) || '{}') || {}; } catch { return {}; }
}
export function setTombstones(t) {
  localStorage.setItem(TOMB_KEY, JSON.stringify(t));
}
function addTombstone(id) {
  const t = getTombstones();
  t[id] = Date.now();
  setTombstones(t);
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ---------- folders ----------
export async function listFolders() {
  const list = await run('folders', 'readonly', s => s.getAll());
  return list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
export function getFolder(id) {
  return run('folders', 'readonly', s => s.get(id));
}
export function putFolder(folder) {
  folder.updatedAt = Date.now();
  if (!folder.createdAt) folder.createdAt = folder.updatedAt;
  if (folder.order == null) folder.order = folder.createdAt;
  return run('folders', 'readwrite', s => s.put(folder)).finally(changed);
}
export async function deleteFolder(id) {
  const sentences = await listSentences(id);
  for (const s of sentences) await deleteSentence(s.id);
  addTombstone(id);
  return run('folders', 'readwrite', s => s.delete(id)).finally(changed);
}

// ---------- sentences ----------
export async function listSentences(folderId) {
  const list = await run('sentences', 'readonly', s => s.index('folderId').getAll(folderId));
  return list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
export function listAllSentences() {
  return run('sentences', 'readonly', s => s.getAll());
}
export function getSentence(id) {
  return run('sentences', 'readonly', s => s.get(id));
}
export function putSentence(sentence) {
  sentence.updatedAt = Date.now();
  if (!sentence.createdAt) sentence.createdAt = sentence.updatedAt;
  if (sentence.order == null) sentence.order = sentence.createdAt;
  return run('sentences', 'readwrite', s => s.put(sentence)).finally(changed);
}
export async function putSentences(sentences) {
  const now = Date.now();
  sentences.forEach((s, i) => {
    s.updatedAt = now;
    if (!s.createdAt) s.createdAt = now;
    if (s.order == null) s.order = now + i;
  });
  return run('sentences', 'readwrite', s => { sentences.forEach(x => s.put(x)); return null; }).finally(changed);
}
export async function deleteSentence(id) {
  await deleteAudioForSentence(id);
  addTombstone(id);
  return run('sentences', 'readwrite', s => s.delete(id)).finally(changed);
}
export async function countByFolder() {
  const all = await listAllSentences();
  const counts = {};
  for (const s of all) counts[s.folderId] = (counts[s.folderId] || 0) + 1;
  return counts;
}

// ---------- audio cache ----------
export function getAudio(key) {
  return run('audio', 'readonly', s => s.get(key));
}
export function putAudio(rec) {
  return run('audio', 'readwrite', s => s.put(rec));
}
export function deleteAudioForSentence(sentenceId) {
  return run('audio', 'readwrite', s => {
    s.delete(`${sentenceId}|en`);
    s.delete(`${sentenceId}|ja`);
    return null;
  });
}
export function clearAudio() {
  return run('audio', 'readwrite', s => s.clear());
}
export async function audioStats() {
  const all = await run('audio', 'readonly', s => s.getAll());
  let bytes = 0;
  for (const a of all) bytes += a.blob?.size || 0;
  return { count: all.length, bytes };
}

// ---------- backup ----------
export async function exportAll() {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    folders: await listFolders(),
    sentences: await listAllSentences(),
  };
}
export async function importAll(data, { merge = true } = {}) {
  if (!merge) {
    await run('folders', 'readwrite', s => { s.clear(); return null; });
    await run('sentences', 'readwrite', s => { s.clear(); return null; });
  }
  await run('folders', 'readwrite', s => { (data.folders || []).forEach(f => s.put(f)); return null; });
  await run('sentences', 'readwrite', s => { (data.sentences || []).forEach(x => s.put(x)); return null; });
  changed();
}

/**
 * 同期で受け取った内容をそのまま反映する(updatedAt は変えない・変更通知も出さない)。
 * changes = { folders: { put: [rec], del: [{ id, upTo }] }, sentences: {...}, audioStale: [id] }
 * 同期中に手元で編集された(より新しい)レコードは上書き・削除しない。
 */
export async function applyRemote(changes) {
  const db = await open();
  const tomb = getTombstones();
  for (const store of ['folders', 'sentences']) {
    const c = changes[store];
    if (!c || (!c.put.length && !c.del.length)) continue;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      const os = tx.objectStore(store);
      for (const x of c.put) {
        const g = os.get(x.id);
        g.onsuccess = () => { const cur = g.result; if ((!cur && !(tomb[x.id] >= (x.updatedAt || 0))) || (cur && (cur.updatedAt || 0) < (x.updatedAt || 0))) os.put(x); };
      }
      for (const d of c.del) {
        const g = os.get(d.id);
        g.onsuccess = () => { const cur = g.result; if (cur && (cur.updatedAt || 0) <= d.upTo) os.delete(d.id); };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  for (const id of changes.audioStale || []) await deleteAudioForSentence(id);
}
