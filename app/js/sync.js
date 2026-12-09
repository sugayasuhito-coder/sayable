// Googleドライブ同期。
// - 保存先: 本人の Googleドライブの「アプリ専用フォルダ(appDataFolder)」。ドライブの一覧には出ず、このアプリだけが読み書きできる。
// - ログイン: Google の OAuth(リダイレクト方式)。iPhone のホーム画面アプリでも動くよう、ポップアップは使わない。
// - 合わせ方: 文・フォルダごとに updatedAt が新しい方を残す。削除は墓標(tombstone)で伝える。
// - 同期するのは フォルダと文 だけ。API キー・NGワード・再生設定は端末ごと(送らない)。
import * as db from './db.js';
import { settings, set as saveSettings } from './settings.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const FILE_NAME = 'sayable-sync.json';
const TOKEN_KEY = 'sayable.driveToken';     // { token, exp }
const PENDING_KEY = 'sayable.drivePending'; // ログインから戻ったときに使う { state, returnHash }
const TOMB_KEEP_MS = 180 * 24 * 3600 * 1000; // 墓標は180日で掃除

// ================= 合わせる(純粋関数・テスト可能) =================
/**
 * local / remote = { folders: [], sentences: [], tombstones: { id: deletedAt } }
 * 戻り値 = 合わせた結果(同じ形)
 */
export function mergeData(local, remote, now = Date.now()) {
  const tomb = { ...(remote.tombstones || {}) };
  for (const [id, t] of Object.entries(local.tombstones || {})) tomb[id] = Math.max(tomb[id] || 0, t);

  const pick = (a = [], b = []) => {
    const m = new Map();
    for (const x of b) m.set(x.id, x);
    for (const x of a) {
      const o = m.get(x.id);
      if (!o || (x.updatedAt || 0) >= (o.updatedAt || 0)) m.set(x.id, x);
    }
    // 削除の方が新しければ消す
    for (const [id, x] of m) if (tomb[id] != null && tomb[id] >= (x.updatedAt || 0)) m.delete(id);
    return m;
  };
  const folders = pick(local.folders, remote.folders);
  const sentences = pick(local.sentences, remote.sentences);
  // フォルダが消えた文は残さない(見えなくなるため)
  for (const [id, s] of sentences) if (!folders.has(s.folderId)) sentences.delete(id);

  for (const [id, t] of Object.entries(tomb)) if (now - t > TOMB_KEEP_MS) delete tomb[id];
  return { folders: [...folders.values()], sentences: [...sentences.values()], tombstones: tomb };
}

/** 合わせた結果を手元に反映するための差分 */
export function diffLocal(local, merged) {
  const out = { folders: { put: [], del: [] }, sentences: { put: [], del: [] }, audioStale: [] };
  for (const store of ['folders', 'sentences']) {
    const before = new Map((local[store] || []).map(x => [x.id, x]));
    const after = new Map(merged[store].map(x => [x.id, x]));
    for (const [id, x] of after) {
      const o = before.get(id);
      if (!o || (o.updatedAt || 0) !== (x.updatedAt || 0)) {
        out[store].put.push(x);
        if (store === 'sentences' && o && (o.en !== x.en || o.ja !== x.ja)) out.audioStale.push(id);
      }
    }
    for (const [id, o] of before) if (!after.has(id)) {
      out[store].del.push({ id, upTo: o.updatedAt || 0 });
      if (store === 'sentences') out.audioStale.push(id);
    }
  }
  return out;
}

function sameContent(a, b) {
  const key = d => JSON.stringify({
    f: [...d.folders].sort((x, y) => x.id < y.id ? -1 : 1).map(x => [x.id, x.updatedAt]),
    s: [...d.sentences].sort((x, y) => x.id < y.id ? -1 : 1).map(x => [x.id, x.updatedAt]),
    t: Object.keys(d.tombstones || {}).sort(),
  });
  return key(a) === key(b);
}

// ================= ログイン(OAuth リダイレクト) =================
export function hasClientId() { return !!(settings.driveClientId || '').trim(); }
export function isEnabled() { return hasClientId() && !!settings.driveEnabled; }

function getToken() {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
    if (t && t.token && t.exp - 60000 > Date.now()) return t.token;
  } catch {}
  return null;
}
export function hasValidToken() { return !!getToken(); }
function clearToken() { localStorage.removeItem(TOKEN_KEY); }

/** このアプリの戻り先 URL(Google Cloud の「承認済みのリダイレクト URI」に登録する値) */
export function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

/** Google のログイン画面へ移動する。戻ってきたら handleRedirect() が受け取る。 */
export function signIn({ returnHash = location.hash || '#/', chooseAccount = false } = {}) {
  if (!hasClientId()) throw new Error('設定で OAuth クライアント ID を入力してください');
  const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
  localStorage.setItem(PENDING_KEY, JSON.stringify({ state, returnHash }));
  const p = new URLSearchParams({
    client_id: settings.driveClientId.trim(),
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: SCOPE,
    include_granted_scopes: 'true',
    state,
  });
  if (chooseAccount) p.set('prompt', 'select_account');
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + p.toString();
}

/**
 * 起動時に呼ぶ。Google から戻ってきた URL(#access_token=...)なら受け取ってハッシュを元に戻す。
 * 戻り値: null(関係なし) / { ok: true } / { ok: false, error }
 */
export function handleRedirect() {
  const h = location.hash.replace(/^#/, '');
  if (!/(^|&)(access_token|error)=/.test(h)) return null;
  const p = new URLSearchParams(h);
  let pending = {};
  try { pending = JSON.parse(localStorage.getItem(PENDING_KEY) || '{}') || {}; } catch {}
  localStorage.removeItem(PENDING_KEY);
  history.replaceState(null, '', location.pathname + location.search + (pending.returnHash || '#/'));
  if (!pending.state || p.get('state') !== pending.state) return { ok: false, error: 'ログインの確認に失敗しました。もう一度お試しください' };
  if (p.get('error')) return { ok: false, error: p.get('error') === 'access_denied' ? 'Googleドライブへのアクセスが許可されませんでした' : 'ログインエラー: ' + p.get('error') };
  const token = p.get('access_token');
  const sec = Number(p.get('expires_in')) || 3600;
  if (!(p.get('scope') || SCOPE).includes('drive.appdata')) return { ok: false, error: 'Googleドライブへのアクセスにチェックを入れてください' };
  localStorage.setItem(TOKEN_KEY, JSON.stringify({ token, exp: Date.now() + sec * 1000 }));
  saveSettings({ driveEnabled: true });
  return { ok: true };
}

/** 接続を解除(この端末のログイン情報を消す。ドライブのデータは残る) */
export async function disconnect() {
  const t = getToken();
  clearToken();
  saveSettings({ driveEnabled: false, driveLastSync: null });
  if (t) { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t), { method: 'POST' }); } catch {} }
}

// ================= Drive API =================
class NeedAuth extends Error {}

async function api(url, opts = {}) {
  const token = getToken();
  if (!token) throw new NeedAuth('ログインが必要です');
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token } });
  if (res.status === 401) { clearToken(); throw new NeedAuth('ログインが必要です'); }
  if (!res.ok) {
    let msg = `Googleドライブ エラー (${res.status})`;
    try { const j = await res.json(); if (j.error?.message) msg += ': ' + j.error.message; } catch {}
    if (res.status === 403 && /has not been used|disabled/i.test(msg)) msg = 'Google Cloud で「Google Drive API」を有効にしてください';
    throw new Error(msg);
  }
  return res;
}

async function findFile() {
  const q = encodeURIComponent(`name='${FILE_NAME}' and trashed=false`);
  const res = await api(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc`);
  const j = await res.json();
  return j.files?.[0] || null;
}
async function download(id) {
  const res = await api(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
  return res.json();
}
async function upload(id, data) {
  const body = JSON.stringify(data);
  if (id) {
    await api(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body,
    });
    return;
  }
  const boundary = 'sayable' + Date.now();
  const meta = JSON.stringify({ name: FILE_NAME, parents: ['appDataFolder'], mimeType: 'application/json' });
  const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart,
  });
}

// ================= 同期の実行 =================
let running = null;
let again = false;
let timer = null;
const listeners = new Set();
export function onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); }
let status = { state: 'idle', message: '' };
function setStatus(s) { status = s; listeners.forEach(fn => { try { fn(s); } catch {} }); }
export function getStatus() { return status; }

/**
 * 今すぐ同期。戻り値: { changed: 手元に反映した件数 } 。ログイン切れなら NeedAuth を投げる。
 */
export function syncNow() {
  if (running) { again = true; return running; }
  running = (async () => {
    setStatus({ state: 'syncing', message: '同期中…' });
    try {
      const local = { folders: await db.listFolders(), sentences: await db.listAllSentences(), tombstones: db.getTombstones() };
      const file = await findFile();
      const remote = file ? await download(file.id) : { folders: [], sentences: [], tombstones: {} };
      const merged = mergeData(local, remote);
      const diff = diffLocal(local, merged);
      await db.applyRemote(diff);
      const nowTomb = db.getTombstones(); // 同期中に増えた削除記録も残す
      for (const [id, t] of Object.entries(merged.tombstones)) nowTomb[id] = Math.max(nowTomb[id] || 0, t);
      for (const [id, t] of Object.entries(nowTomb)) if (Date.now() - t > TOMB_KEEP_MS) delete nowTomb[id];
      db.setTombstones(nowTomb);
      if (!file || !sameContent(merged, { folders: remote.folders || [], sentences: remote.sentences || [], tombstones: remote.tombstones || {} })) {
        await upload(file?.id, { version: 1, app: 'sayable', savedAt: new Date().toISOString(), ...merged });
      }
      const changed = diff.folders.put.length + diff.folders.del.length + diff.sentences.put.length + diff.sentences.del.length;
      saveSettings({ driveLastSync: Date.now() });
      setStatus({ state: 'ok', message: '同期しました', changed });
      return { changed };
    } catch (e) {
      setStatus({ state: e instanceof NeedAuth ? 'auth' : 'error', message: e.message });
      throw e;
    } finally {
      running = null;
      if (again) { again = false; schedule(500); }
    }
  })();
  return running;
}
export function isNeedAuth(e) { return e instanceof NeedAuth; }

/** 変更のあと少し待ってから同期(ログイン有効なときだけ。切れていたら次に開いたとき) */
export function schedule(ms = 2500) {
  if (!isEnabled() || !hasValidToken()) return;
  clearTimeout(timer);
  timer = setTimeout(() => { syncNow().catch(() => {}); }, ms);
}
