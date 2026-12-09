import * as db from './db.js';
import { settings, set as saveSettings, usageState, DEFAULTS } from './settings.js';
import * as tts from './tts.js';
import { generateCandidates, hasGeminiKey } from './gemini.js';
import * as imp from './importer.js';
import * as anon from './anonymize.js';
import { Player } from './player.js';
import * as sync from './sync.js';

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));
const view = $('#view');
const titleEl = $('#title');
const backBtn = $('#back-btn');
const playerEl = $('#player');
const player = new Player($('#audio'));

const MODE_LABELS = { 'ja-en': '日→英', 'en-ja': '英→日', 'en': '英のみ', 'ja': '日のみ', 'recall': '思い出し' };
const RECALL_SECS = [3, 5, 8];
const REPEAT_LABELS = { all: '🔁 全体', one: '🔂 1文', none: '→ 1周' };
const RATES = [0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.5, 1.75, 2.0];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
let toastTimer = null;
function toast(msg, ms = 2800) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function setTitle(text, { back = null } = {}) {
  titleEl.textContent = text;
  backBtn.hidden = !back;
  backBtn.onclick = back ? () => { location.hash = back; } : null;
}
function go(hash) { location.hash = hash; }
/** 思い出しモード中は英文を隠す(body のクラスで切り替え) */
function applyRecallClass() {
  document.body.classList.toggle('recall-mode', settings.mode === 'recall');
}
function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(0) + ' KB';
  return (b / 1024 / 1024).toFixed(1) + ' MB';
}

// ================= ルーティング =================
async function route() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, query = ''] = raw.split('?');
  const params = new URLSearchParams(query);
  const [name, ...rest] = path.split('/');
  window.scrollTo(0, 0);
  try {
    if (!name) return await foldersView();
    if (name === 'folder') return await folderView(rest[0]);
    if (name === 'edit') return await editView(rest[0], params);
    if (name === 'import') return await importView(rest[0]);
    if (name === 'settings') return await settingsView();
    go('#/');
  } catch (e) {
    console.error(e);
    view.innerHTML = `<div class="card error">エラー: ${esc(e.message)}</div>`;
  }
}
window.addEventListener('hashchange', route);

// ================= Googleドライブ同期 =================
function fmtSyncTime(ms) {
  if (!ms) return '未同期';
  const d = new Date(ms), now = new Date();
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === now.toDateString() ? `今日 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
function syncBarHtml() {
  if (!sync.hasClientId()) return '';
  const st = sync.getStatus();
  const msg = st.state === 'syncing' ? '同期中…'
    : st.state === 'error' ? `<span class="danger-text">${esc(st.message)}</span>`
    : !settings.driveEnabled ? '未接続'
    : `最終同期: ${fmtSyncTime(settings.driveLastSync)}`;
  return `<div class="sync-bar card">
    <span class="sync-msg small">☁ ${msg}</span>
    <button type="button" id="sync-btn" class="btn" ${st.state === 'syncing' ? 'disabled' : ''}>${settings.driveEnabled ? '同期' : '接続'}</button>
  </div>`;
}
function bindSyncBar() {
  const b = $('#sync-btn');
  if (b) b.onclick = () => runSync({ interactive: true });
}
/** 同期を実行。ログインが切れていて interactive なら Google のログインへ移動(戻ったら自動で同期) */
async function runSync({ interactive = false } = {}) {
  if (!sync.hasClientId()) return;
  if (!sync.hasValidToken()) {
    if (interactive) sync.signIn({ chooseAccount: !settings.driveEnabled });
    return;
  }
  try {
    const r = await sync.syncNow();
    if (r.changed) {
      toast(`同期しました(${r.changed} 件を更新)`);
      // 入力中の画面は書き換えない
      if (!/^#\/(edit|import|settings)/.test(location.hash)) route();
    } else if (interactive) toast('同期しました(変更なし)');
  } catch (e) {
    if (sync.isNeedAuth(e) && interactive) return sync.signIn();
    if (interactive || !sync.isNeedAuth(e)) toast(e.message, 5000);
  }
}
sync.onStatus(() => {
  const bar = $('.sync-bar');
  if (bar) { bar.outerHTML = syncBarHtml(); bindSyncBar(); }
});
db.setChangeListener(() => sync.schedule());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && sync.isEnabled() && sync.hasValidToken()) runSync();
});

// ================= フォルダ一覧 =================
async function foldersView() {
  setTitle('Sayable');
  const folders = await db.listFolders();
  const counts = await db.countByFolder();
  const engine = tts.resolveEngine();
  let html = syncBarHtml();
  if (engine === 'webspeech') {
    html += `<div class="card hint">現在は<b>端末内蔵音声</b>で動作中です。ネイティブ音声・バックグラウンド再生にするには
      <a href="#/settings">設定</a>で Google Cloud TTS のキーを登録してください。</div>`;
  }
  if (!folders.length) {
    html += `<div class="card empty">
      <p>まずフォルダを作って、言えなかった英語を登録しましょう。</p>
      <p class="muted">例:「会議」「メール」「雑談」など用途別に分けると、まとめてリピート再生しやすくなります。</p>
    </div>`;
  }
  html += '<ul class="list folders">';
  for (const f of folders) {
    html += `<li><a class="row" href="#/folder/${f.id}">
      <span class="row-main"><span class="row-title">${esc(f.name)}</span></span>
      <span class="badge">${counts[f.id] || 0}</span><span class="chev">›</span></a></li>`;
  }
  html += '</ul>';
  html += `<div class="actions"><button id="add-folder" class="btn primary">＋ フォルダを追加</button></div>`;
  view.innerHTML = html;
  bindSyncBar();
  $('#add-folder').onclick = async () => {
    const name = prompt('フォルダ名', '');
    if (!name || !name.trim()) return;
    const f = { id: db.uid(), name: name.trim() };
    await db.putFolder(f);
    go(`#/folder/${f.id}`);
  };
}

// ================= フォルダ(センテンス一覧) =================
let currentFolderSentences = [];
let currentFolderId = null;

async function folderView(id) {
  const folder = await db.getFolder(id);
  if (!folder) return go('#/');
  saveSettings({ lastFolderId: id });
  currentFolderId = id;
  setTitle(folder.name, { back: '#/' });
  const sentences = await db.listSentences(id);
  currentFolderSentences = sentences;
  const engine = tts.resolveEngine();

  let html = `<div class="toolbar">
    <button id="play-all" class="btn primary" ${sentences.length ? '' : 'disabled'}>▶ すべて再生</button>
    <a class="btn" href="#/edit/new?folder=${id}">＋ 追加</a>
    <a class="btn" href="#/import/${id}">取り込み</a>
    <button id="more" class="btn">⋯</button>
  </div>
  <div id="more-menu" class="menu" hidden>
    <button data-act="rename">フォルダ名を変更</button>
    ${engine === 'google' ? '<button data-act="pregen">音声をまとめて生成(Wi-Fi推奨)</button>' : ''}
    <button data-act="export">CSV に書き出し</button>
    <button data-act="anon">匿名化チェック(全文)</button>
    <button data-act="delete" class="danger">フォルダを削除</button>
  </div>
  <div id="anon-report"></div>`;

  if (!sentences.length) {
    html += `<div class="card empty"><p>まだ文がありません。</p>
      <p class="muted">「＋ 追加」で1文ずつ登録するか、「取り込み」で CSV / Excel / 貼り付けからまとめて登録できます。</p></div>`;
  }
  html += '<ul class="list sentences">';
  sentences.forEach((s, i) => {
    html += `<li class="sentence" data-id="${s.id}" data-index="${i}">
      <div class="s-text">
        ${s.en ? '<div class="s-mask">？ タップで英文を表示</div>' : ''}
        <div class="s-en">${esc(s.en) || '<span class="muted">(英文なし)</span>'}</div>
        <div class="s-ja">${esc(s.ja)}</div>
        ${s.note ? `<div class="s-note">${esc(s.note)}</div>` : ''}
      </div>
      <div class="s-actions">
        <button class="icon-btn" data-act="play" title="ここから再生">▶</button>
        <button class="icon-btn" data-act="loop" title="この文をリピート">🔂</button>
        <a class="icon-btn" href="#/edit/${s.id}" title="編集">✎</a>
      </div>
    </li>`;
  });
  html += '</ul>';
  view.innerHTML = html;

  $('#play-all').onclick = () => player.play(sentences, 0, { folderName: folder.name });
  const menu = $('#more-menu');
  $('#more').onclick = () => { menu.hidden = !menu.hidden; };
  menu.onclick = async e => {
    const act = e.target.dataset.act;
    menu.hidden = true;
    if (act === 'rename') {
      const name = prompt('フォルダ名', folder.name);
      if (name && name.trim()) { folder.name = name.trim(); await db.putFolder(folder); route(); }
    } else if (act === 'delete') {
      if (confirm(`「${folder.name}」とその中の ${sentences.length} 文を削除します。よろしいですか?`)) {
        await db.deleteFolder(id);
        if (currentFolderId === id) player.stop();
        go('#/');
      }
    } else if (act === 'export') {
      imp.download(`${folder.name}.csv`, imp.toCSV(sentences), 'text/csv');
    } else if (act === 'pregen') {
      await pregenerate(sentences);
    } else if (act === 'anon') {
      const rows = anonReport(sentences);
      const box = $('#anon-report');
      box.innerHTML = `<div class="card anon">
        <p class="anon-title">匿名化チェック: ${rows.length ? `${rows.length} 文に要確認の語があります` : '該当する文はありません ✓'}</p>
        ${rows.length ? `<ul class="anon-list">${rows.map(r => `<li><a href="#/edit/${r.s.id}">
          <span class="s-en">${esc(r.s.en || r.s.ja)}</span>
          <span class="anon-words">${r.hits.map(w => `<span class="anon-word">${esc(w)}</span>`).join('')}</span></a></li>`).join('')}</ul>` : ''}
        <div class="actions"><button type="button" class="btn" id="anon-close">閉じる</button></div>
      </div>`;
      $('#anon-close').onclick = () => { box.innerHTML = ''; };
    }
  };
  $('.sentences').onclick = e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) {
      // 思い出しモード: 文をタップすると英文を表示/再び隠す
      const li = e.target.closest('li.sentence');
      if (li && settings.mode === 'recall' && e.target.closest('.s-text')) li.classList.toggle('revealed');
      return;
    }
    const li = e.target.closest('li.sentence');
    const i = Number(li.dataset.index);
    if (btn.dataset.act === 'play') {
      if (settings.repeat === 'one') saveSettings({ repeat: 'all' });
      player.play(sentences, i, { folderName: folder.name });
    } else if (btn.dataset.act === 'loop') {
      saveSettings({ repeat: 'one' });
      player.play(sentences, i, { folderName: folder.name });
    }
  };
  highlightCurrent(player.snapshot());
}

async function pregenerate(sentences) {
  const langs = ['en', 'ja'];
  let done = 0, total = 0;
  const todo = [];
  for (const s of sentences) for (const l of langs) if (s[l] && s[l].trim() && !(await tts.isCached(s, l))) todo.push([s, l]);
  total = todo.length;
  if (!total) return toast('すべて生成済みです');
  for (const [s, l] of todo) {
    try {
      await tts.getAudioBlob(s, l);
      done++;
      toast(`音声を生成中 ${done}/${total}`, 10000);
    } catch (e) {
      toast(e.message, 5000);
      break;
    }
  }
  toast(`音声生成 完了 ${done}/${total}`);
}

function highlightCurrent(st) {
  $$('li.sentence').forEach(li => {
    const on = st.hasPlaylist && st.item && li.dataset.id === st.item.id;
    li.classList.toggle('playing', !!on);
    if (on && st.playing) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (on && st.lang === 'en') li.classList.add('revealed'); // 英語が流れたら一覧でも表示
    else if (on && st.lang === 'ja') li.classList.remove('revealed');
  });
}

// ================= 匿名化チェック =================
/**
 * fields: [{ label, el }](input / textarea)。引っかかる語があれば box に確認欄を出す。
 * 戻り値: 'ok'(問題なし) | 'replaced' | 'asis' | 'cancel'
 */
function anonConfirm(box, fields, verb) {
  const checks = fields.map(f => ({ ...f, ...anon.check(f.el.value) })).filter(f => f.hits.length);
  if (!checks.length) { box.innerHTML = ''; return Promise.resolve('ok'); }
  box.innerHTML = `<div class="card anon">
    <p class="anon-title">⚠ 会社や人が特定されそうな語があります</p>
    <p class="muted small">置き換える語は編集できます。社名などは設定の「NGワード」に登録すると次回から自動で置き換え案が出ます。</p>
    ${checks.map((c, ci) => `<div class="anon-field"><div class="small muted">${esc(c.label)}</div>
      ${c.hits.map((h, hi) => `<div class="anon-hit">
        <span class="anon-word">${esc(h.word)}</span><span class="anon-type">${esc(anon.TYPE_LABELS[h.type] || '')}</span>
        <span class="anon-arrow">→</span><input data-c="${ci}" data-h="${hi}" value="${esc(h.replace)}" aria-label="置き換え後">
      </div>`).join('')}</div>`).join('')}
    <div class="actions wrap">
      <button type="button" class="btn primary" data-a="replaced">置き換えて${verb}</button>
      <button type="button" class="btn" data-a="asis">そのまま${verb}</button>
      <button type="button" class="btn" data-a="cancel">キャンセル</button>
    </div>
  </div>`;
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  return new Promise(resolve => {
    box.onclick = e => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (!a) return;
      if (a === 'replaced') {
        $$('input[data-c]', box).forEach(inp => { checks[inp.dataset.c].hits[inp.dataset.h].replace = inp.value; });
        for (const c of checks) c.el.value = anon.apply(c.el.value, c.hits);
      }
      box.onclick = null;
      box.innerHTML = '';
      resolve(a);
    };
  });
}

function anonReport(sentences) {
  const rows = [];
  for (const s of sentences) {
    const hits = ['ja', 'en', 'note'].flatMap(k => anon.check(s[k] || '').hits.map(h => h.word));
    if (hits.length) rows.push({ s, hits: [...new Set(hits)] });
  }
  return rows;
}

// ================= 文の追加・編集 =================
async function editView(id, params) {
  const isNew = id === 'new';
  let s = isNew ? { id: db.uid(), folderId: params.get('folder'), en: '', ja: '', note: '' } : await db.getSentence(id);
  if (!s) return go('#/');
  const folders = await db.listFolders();
  const folder = folders.find(f => f.id === s.folderId);
  setTitle(isNew ? '文を追加' : '文を編集', { back: `#/folder/${s.folderId}` });
  const canGen = hasGeminiKey();
  view.innerHTML = `
  <form id="edit-form" class="form">
    <label>言いたかったこと(日本語)
      <textarea name="ja" rows="2" placeholder="例: 締め切りを来週に延ばしてもらえないか相談したい">${esc(s.ja)}</textarea>
    </label>
    <div class="gen-row">
      <input name="context" placeholder="状況の補足(任意)例: 取引先へのメール">
      <button type="button" id="gen" class="btn accent" ${canGen ? '' : 'disabled'}>✨ 英文を生成</button>
    </div>
    <div id="anon-gen"></div>
    ${canGen ? '' : '<p class="muted small">英文の自動生成には <a href="#/settings">設定</a> で Gemini API キーの登録が必要です(無料)。</p>'}
    <div id="candidates"></div>
    <label>英語
      <textarea name="en" rows="3" placeholder="英文" spellcheck="true">${esc(s.en)}</textarea>
    </label>
    <label>メモ(任意)
      <input name="note" value="${esc(s.note || '')}" placeholder="使いどころ・ニュアンスなど">
    </label>
    <label>フォルダ(場面)
      <select name="folderId">${folders.map(f => `<option value="${f.id}" ${f.id === s.folderId ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select>
    </label>
    <div id="anon-save"></div>
    <div class="actions">
      <button type="submit" class="btn primary">保存</button>
      ${isNew ? '<button type="button" id="save-next" class="btn">保存して続けて追加</button>' : ''}
      <button type="button" id="preview" class="btn">🔊 試聴</button>
      ${isNew ? '' : '<button type="button" id="delete" class="btn danger">削除</button>'}
    </div>
  </form>`;

  const form = $('#edit-form');
  const read = () => ({
    ...s,
    ja: form.ja.value.trim(),
    en: form.en.value.trim(),
    note: form.note.value.trim(),
    folderId: form.folderId.value || s.folderId,
  });
  const save = async () => {
    const r = await anonConfirm($('#anon-save'), [{ label: '英語', el: form.en }, { label: 'メモ', el: form.note }], '保存');
    if (r === 'cancel') return null;
    const v = read();
    if (!v.en && !v.ja) { toast('英語か日本語を入力してください'); return null; }
    if (!isNew && (v.en !== s.en || v.ja !== s.ja)) await db.deleteAudioForSentence(s.id);
    await db.putSentence(v);
    return v;
  };
  const moved = v => {
    if (v.folderId !== s.folderId) toast(`「${folders.find(f => f.id === v.folderId)?.name || ''}」に移しました`);
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const v = await save();
    if (v) { moved(v); go(`#/folder/${s.folderId}`); }
  };
  const sn = $('#save-next');
  if (sn) sn.onclick = async () => {
    const v = await save();
    if (v) { toast(v.folderId !== s.folderId ? `「${folders.find(f => f.id === v.folderId)?.name || ''}」に保存しました` : '保存しました'); go(`#/edit/new?folder=${v.folderId}&t=${Date.now()}`); }
  };
  const del = $('#delete');
  if (del) del.onclick = async () => {
    if (confirm('この文を削除しますか?')) { await db.deleteSentence(s.id); go(`#/folder/${s.folderId}`); }
  };
  $('#preview').onclick = () => {
    const v = read();
    if (!v.en && !v.ja) return toast('英語か日本語を入力してください');
    player.play([v], 0, { folderName: folder?.name || '' });
  };
  const genBtn = $('#gen');
  genBtn.onclick = async () => {
    const ja = form.ja.value.trim();
    if (!ja) return toast('まず日本語で「言いたかったこと」を入力してください');
    // Gemini に送る前に匿名化チェック
    genBtn.disabled = true;
    const r = await anonConfirm($('#anon-gen'), [{ label: '言いたかったこと', el: form.ja }, { label: '状況の補足', el: form.context }], '生成');
    if (r === 'cancel') { genBtn.disabled = false; return; }
    genBtn.textContent = '生成中…';
    const box = $('#candidates');
    try {
      const cands = await generateCandidates(form.ja.value.trim(), form.context.value.trim());
      box.innerHTML = `<div class="cands"><p class="muted small">候補をタップすると英語・日本語・メモに反映されます</p>` +
        cands.map((c, i) => `<button type="button" class="cand" data-i="${i}">
          <span class="tone">${esc(c.tone)}</span>
          <span class="cand-en">${esc(c.en)}</span>
          <span class="cand-ja">${esc(c.ja)}</span>
          <span class="cand-note">${esc(c.note)}</span>
        </button>`).join('') + '</div>';
      box.onclick = e => {
        const b = e.target.closest('.cand');
        if (!b) return;
        const c = cands[Number(b.dataset.i)];
        form.en.value = c.en;
        form.ja.value = c.ja;
        if (!form.note.value) form.note.value = c.note;
        $$('.cand', box).forEach(x => x.classList.toggle('selected', x === b));
      };
    } catch (e) {
      toast(e.message, 5000);
    } finally {
      genBtn.disabled = false;
      genBtn.textContent = '✨ 英文を生成';
    }
  };
}

// ================= 取り込み =================
async function importView(folderId) {
  const folders = await db.listFolders();
  if (!folders.length) return go('#/');
  setTitle('取り込み', { back: folderId ? `#/folder/${folderId}` : '#/' });
  let parsed = [];
  view.innerHTML = `
  <div class="form">
    <label>取り込み先フォルダ
      <select id="imp-folder">${folders.map(f => `<option value="${f.id}" ${f.id === folderId ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}</select>
    </label>
    <label>貼り付け(1行1文)
      <textarea id="imp-text" rows="6" placeholder="Could you give me a few more days on this?
I'll circle back to you by Friday.	金曜までに折り返します。"></textarea>
    </label>
    <p class="muted small">「英文 [Tab] 日本語」「英文 | 日本語」の形式で和訳も一緒に登録できます。英語の段落を貼ると文ごとに分割します。</p>
    <label>または ファイルを選択(CSV / Excel / テキスト)
      <input type="file" id="imp-file" accept=".csv,.tsv,.txt,.xlsx,.xls">
    </label>
    <p class="muted small">CSV / Excel は1行目に「en, ja, note」などのヘッダーがあればその列を使います。無い場合は英語の列を自動判定します。</p>
    <div class="actions"><button id="imp-preview" class="btn">プレビュー</button></div>
    <div id="imp-result"></div>
  </div>`;

  const result = $('#imp-result');
  const showPreview = () => {
    if (!parsed.length) { result.innerHTML = '<p class="muted">取り込める文が見つかりませんでした。</p>'; return; }
    result.innerHTML = `<p><b>${parsed.length}</b> 文を取り込みます</p>
      <ul class="list preview">${parsed.slice(0, 50).map(p => `<li><div class="s-en">${esc(p.en)}</div><div class="s-ja">${esc(p.ja)}</div></li>`).join('')}
      ${parsed.length > 50 ? `<li class="muted">…ほか ${parsed.length - 50} 文</li>` : ''}</ul>
      <div class="actions"><button id="imp-go" class="btn primary">取り込む</button></div>`;
    $('#imp-go').onclick = async () => {
      const fid = $('#imp-folder').value;
      await db.putSentences(parsed.map(p => ({ id: db.uid(), folderId: fid, en: p.en, ja: p.ja, note: p.note })));
      toast(`${parsed.length} 文を取り込みました`);
      go(`#/folder/${fid}`);
    };
  };
  $('#imp-preview').onclick = () => {
    parsed = imp.parsePasted($('#imp-text').value);
    showPreview();
  };
  $('#imp-file').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      parsed = await imp.parseFile(f);
      showPreview();
    } catch (err) { toast(err.message, 5000); }
  };
}

// ================= 設定 =================
async function settingsView() {
  setTitle('設定', { back: settings.lastFolderId ? `#/folder/${settings.lastFolderId}` : '#/' });
  await tts.loadVoices();
  const wsEn = tts.wsVoicesFor('en'), wsJa = tts.wsVoicesFor('ja');
  const us = usageState();
  const stats = await db.audioStats();
  const opt = (list, cur, fmt = x => x) => list.map(v => `<option value="${esc(v.id ?? v)}" ${(v.id ?? v) == cur ? 'selected' : ''}>${esc(fmt(v))}</option>`).join('');
  const engineNow = tts.resolveEngine();

  view.innerHTML = `
  <div class="form settings">
    <h2>再生</h2>
    <label>再生順 <select name="mode">${opt(Object.keys(MODE_LABELS), settings.mode, k => MODE_LABELS[k])}</select></label>
    <label>速度 <select name="rate">${opt(RATES, settings.rate, r => r + 'x')}</select></label>
    <label>リピート <select name="repeat">${opt(Object.keys(REPEAT_LABELS), settings.repeat, k => REPEAT_LABELS[k])}</select></label>
    <label>ポーズの長さ(英文の長さ × 倍率)
      <input name="pauseFactor" type="number" step="0.1" min="0" max="5" value="${settings.pauseFactor}">
    </label>
    <label>ポーズの最短秒数 <input name="minPause" type="number" step="0.5" min="0" max="30" value="${settings.minPause}"></label>
    <label>日本語と英語の間(秒) <input name="gapSec" type="number" step="0.1" min="0" max="10" value="${settings.gapSec}"></label>
    <label>思い出しの間(秒) <select name="recallSec">${opt(RECALL_SECS, settings.recallSec, s => s + '秒')}</select></label>
    <p class="muted small">「思い出し」モードでは、日本語のあとこの秒数だけ無音になり、その間に英語を自分で言います。英文は英語が流れるまで「？」で隠れます。</p>
    <label>戻るボタンの秒数(カンマ区切り) <input name="seekSteps" value="${settings.seekSteps.join(',')}"></label>

    <h2>音声エンジン <span class="badge">${engineNow === 'google' ? 'Google' : '端末内蔵'}で動作中</span></h2>
    <label>使用するエンジン
      <select name="engine">
        <option value="auto" ${settings.engine === 'auto' ? 'selected' : ''}>自動(キーがあれば Google)</option>
        <option value="google" ${settings.engine === 'google' ? 'selected' : ''}>Google Cloud TTS</option>
        <option value="webspeech" ${settings.engine === 'webspeech' ? 'selected' : ''}>端末内蔵音声</option>
      </select>
    </label>
    <label>Google Cloud TTS API キー
      <input name="googleTtsKey" type="password" autocomplete="off" value="${esc(settings.googleTtsKey)}" placeholder="AIza…">
    </label>
    <div class="actions"><button type="button" id="test-google" class="btn">接続テスト</button></div>
    <label>英語の声 <select name="voiceEn">${opt(tts.GOOGLE_VOICES.en, settings.voiceEn, v => v.label)}</select></label>
    <label>日本語の声 <select name="voiceJa">${opt(tts.GOOGLE_VOICES.ja, settings.voiceJa, v => v.label)}</select></label>

    <h3>無料枠ガード(今月)</h3>
    <div class="meter"><div class="meter-bar ${us.stop ? 'stop' : us.warn ? 'warn' : ''}" style="width:${Math.min(100, us.pct).toFixed(1)}%"></div></div>
    <p class="small">${us.used.toLocaleString()} / ${settings.freeLimit.toLocaleString()} 文字(${us.pct.toFixed(2)}%)
      ${us.stop ? '<b class="danger-text">— 上限に達したため生成停止中</b>' : us.warn ? '<b class="warn-text">— 警告ライン超過</b>' : ''}</p>
    <label>無料枠(文字/月) <input name="freeLimit" type="number" min="0" value="${settings.freeLimit}"></label>
    <div class="grid2">
      <label>警告 (%) <input name="warnPct" type="number" min="0" max="100" value="${settings.warnPct}"></label>
      <label>自動停止 (%) <input name="stopPct" type="number" min="0" max="100" value="${settings.stopPct}"></label>
    </div>
    <p class="muted small">Google Cloud 側でも「予算アラート(例: 1円)」を設定しておくと二重に安全です。</p>

    <h3>端末内蔵音声(フォールバック)</h3>
    <label>英語の声 <select name="wsVoiceEn"><option value="">自動</option>${opt(wsEn.map(v => ({ id: v.name, label: `${v.name} (${v.lang})` })), settings.wsVoiceEn, v => v.label)}</select></label>
    <label>日本語の声 <select name="wsVoiceJa"><option value="">自動</option>${opt(wsJa.map(v => ({ id: v.name, label: `${v.name} (${v.lang})` })), settings.wsVoiceJa, v => v.label)}</select></label>
    <p class="muted small">iPhone は「設定 › アクセシビリティ › 読み上げコンテンツ › 声」で高品質な声を追加できます。</p>

    <h2>英文生成</h2>
    <label>Gemini API キー
      <input name="geminiKey" type="password" autocomplete="off" value="${esc(settings.geminiKey)}" placeholder="AIza…">
    </label>
    <label>モデル <input name="geminiModel" value="${esc(settings.geminiModel)}"></label>
    <label>NGワード(1行に「語 = 置き換え」)
      <textarea name="ngWords" rows="4" placeholder="ABC社 = a partner company
XYZ = our internal platform">${esc(anon.formatNgWords(settings.ngWords))}</textarea>
    </label>
    <p class="muted small">英文生成・保存の前に、ここの語と、略語・英字の固有名詞・金額や人数などの数字・日付をチェックします。NGワードはこの端末にだけ保存されます。</p>
    <p class="muted small"><a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a> で無料で取得できます(カード登録不要)。</p>

    <h2>Googleドライブ同期 <span class="badge">${!sync.hasClientId() ? '未設定' : settings.driveEnabled ? '接続中' : '未接続'}</span></h2>
    <p class="muted small">フォルダと文を、自分の Googleドライブの「アプリ専用の保存場所」に置いて、PC と iPhone で同じ内容にします。
      API キー・NGワード・再生設定は同期しません(端末ごと)。</p>
    <label>OAuth クライアント ID
      <input name="driveClientId" autocomplete="off" value="${esc(settings.driveClientId)}" placeholder="xxxx.apps.googleusercontent.com">
    </label>
    <p class="muted small">Google Cloud に登録する「承認済みのリダイレクト URI」: <code>${esc(sync.redirectUri())}</code></p>
    <p class="small">最終同期: ${fmtSyncTime(settings.driveLastSync)}</p>
    <div class="actions wrap">
      <button type="button" id="drive-connect" class="btn">${settings.driveEnabled ? '今すぐ同期' : '接続して同期'}</button>
      ${settings.driveEnabled ? '<button type="button" id="drive-disconnect" class="btn danger">接続を解除</button>' : ''}
    </div>

    <h2>データ</h2>
    <p class="small">音声キャッシュ: ${stats.count} ファイル / ${fmtBytes(stats.bytes)}</p>
    <div class="actions wrap">
      <button type="button" id="backup" class="btn">バックアップ(JSON)</button>
      <label class="btn">復元(JSON)<input type="file" id="restore" accept=".json" hidden></label>
      <button type="button" id="export-all" class="btn">全文を CSV 書き出し</button>
      <button type="button" id="clear-audio" class="btn">音声キャッシュを削除</button>
    </div>
    <p class="muted small">バックアップ JSON を別の端末で復元しても、データを移せます。</p>

    <div class="actions"><button type="button" id="save-settings" class="btn primary">保存</button></div>
  </div>`;

  const form = $('.settings');
  const val = n => form.querySelector(`[name=${n}]`).value;
  const collect = () => ({
    mode: val('mode'),
    rate: Number(val('rate')),
    repeat: val('repeat'),
    pauseFactor: Math.max(0, Number(val('pauseFactor')) || 0),
    minPause: Math.max(0, Number(val('minPause')) || 0),
    gapSec: Math.max(0, Number(val('gapSec')) || 0),
    recallSec: Number(val('recallSec')) || DEFAULTS.recallSec,
    seekSteps: val('seekSteps').split(/[,、\s]+/).map(Number).filter(n => n > 0).sort((a, b) => a - b).slice(0, 6),
    engine: val('engine'),
    googleTtsKey: val('googleTtsKey').trim(),
    voiceEn: val('voiceEn'),
    voiceJa: val('voiceJa'),
    freeLimit: Math.max(0, Number(val('freeLimit')) || DEFAULTS.freeLimit),
    warnPct: Number(val('warnPct')) || DEFAULTS.warnPct,
    stopPct: Number(val('stopPct')) || DEFAULTS.stopPct,
    wsVoiceEn: val('wsVoiceEn'),
    wsVoiceJa: val('wsVoiceJa'),
    geminiKey: val('geminiKey').trim(),
    geminiModel: val('geminiModel').trim() || DEFAULTS.geminiModel,
    ngWords: anon.parseNgWords(val('ngWords')),
    driveClientId: val('driveClientId').trim(),
  });
  $('#save-settings').onclick = () => {
    const c = collect();
    if (!c.seekSteps.length) c.seekSteps = [...DEFAULTS.seekSteps];
    saveSettings(c);
    applyRecallClass();
    renderPlayerControls();
    player.setRate(settings.rate);
    player.refresh();
    toast('保存しました');
    history.back();
  };
  $('#drive-connect').onclick = () => {
    const id = val('driveClientId').trim();
    if (!/\.apps\.googleusercontent\.com$/.test(id)) return toast('OAuth クライアント ID を入力してください(…apps.googleusercontent.com)', 5000);
    saveSettings({ driveClientId: id });
    if (sync.hasValidToken()) return runSync({ interactive: true }).then(() => route());
    sync.signIn({ returnHash: '#/settings', chooseAccount: !settings.driveEnabled });
  };
  const dis = $('#drive-disconnect');
  if (dis) dis.onclick = async () => {
    if (!confirm('この端末の同期を解除しますか?(ドライブと、この端末のデータはどちらも消えません)')) return;
    await sync.disconnect();
    toast('同期を解除しました');
    route();
  };
  $('#test-google').onclick = async () => {
    saveSettings({ googleTtsKey: val('googleTtsKey').trim(), voiceEn: val('voiceEn') });
    if (!tts.hasGoogleKey()) return toast('API キーを入力してください');
    try {
      const blob = await tts.googleSynthesize('Hello! Your setup is working.', 'en');
      const a = $('#audio');
      a.src = URL.createObjectURL(blob);
      a.loop = false;
      await a.play();
      toast('接続 OK');
    } catch (e) { toast(e.message, 6000); }
  };
  $('#backup').onclick = async () => {
    const data = await db.exportAll();
    if (confirm('API キーと再生設定もバックアップに含めますか?\n(含めると、別の端末で「復元」するだけでキー入力なしで使えます。ファイルは他人に渡さないでください)\n\nOK = 含める / キャンセル = 文データのみ')) {
      const { usage, lastFolderId, ...rest } = settings;
      data.settings = rest;
    }
    imp.download(`sayable-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 1), 'application/json');
  };
  $('#restore').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!data.folders || !data.sentences) throw new Error('バックアップ形式が違います');
      await db.importAll(data, { merge: true });
      if (data.settings) {
        saveSettings(data.settings);
        applyRecallClass();
        renderPlayerControls();
      }
      toast(`復元しました(フォルダ ${data.folders.length}・文 ${data.sentences.length}${data.settings ? '・設定とキー' : ''})`);
      setTimeout(() => route(), 800);
    } catch (err) { toast(err.message, 5000); }
  };
  $('#export-all').onclick = async () => {
    const all = await db.listAllSentences();
    const folders = await db.listFolders();
    const name = Object.fromEntries(folders.map(f => [f.id, f.name]));
    const esc2 = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const csv = '﻿folder,en,ja,note\r\n' + all.map(s => [esc2(name[s.folderId] || ''), esc2(s.en), esc2(s.ja), esc2(s.note)].join(',')).join('\r\n');
    imp.download('sayable-all.csv', csv, 'text/csv');
  };
  $('#clear-audio').onclick = async () => {
    if (confirm('生成済みの音声をすべて削除します(次回再生時に再生成され、無料枠を消費します)。よろしいですか?')) {
      await db.clearAudio();
      toast('削除しました');
      route();
    }
  };
}

// ================= プレイヤーバー =================
function renderPlayerControls() {
  const steps = [...settings.seekSteps].sort((a, b) => b - a);
  playerEl.innerHTML = `
    <div class="p-text" id="p-text">
      <div class="p-en" id="p-en"></div>
      <div class="p-ja" id="p-ja"></div>
    </div>
    <div class="p-row">
      <div class="p-seeks">${steps.map(s => `<button class="seek" data-sec="${s}">−${s}s</button>`).join('')}</div>
      <button id="p-prev" class="p-btn" title="前の文">⏮</button>
      <button id="p-toggle" class="p-btn big" title="再生/停止">▶</button>
      <button id="p-next" class="p-btn" title="次の文">⏭</button>
    </div>
    <div class="p-row2">
      <select id="p-mode" title="再生順">${Object.keys(MODE_LABELS).map(k => `<option value="${k}" ${k === settings.mode ? 'selected' : ''}>${MODE_LABELS[k]}</option>`).join('')}</select>
      <select id="p-repeat" title="リピート">${Object.keys(REPEAT_LABELS).map(k => `<option value="${k}" ${k === settings.repeat ? 'selected' : ''}>${REPEAT_LABELS[k]}</option>`).join('')}</select>
      <select id="p-rate" title="速度">${RATES.map(r => `<option value="${r}" ${r === settings.rate ? 'selected' : ''}>${r}x</option>`).join('')}</select>
      <span id="p-engine" class="p-engine"></span>
      <button id="p-close" class="p-btn small" title="閉じる">✕</button>
    </div>`;
  $('#p-toggle').onclick = () => player.toggle();
  $('#p-prev').onclick = () => player.prev();
  $('#p-next').onclick = () => player.next();
  $('#p-close').onclick = () => player.stop();
  $$('.seek', playerEl).forEach(b => { b.onclick = () => player.seekBack(Number(b.dataset.sec)); });
  $('#p-mode').onchange = e => { saveSettings({ mode: e.target.value }); applyRecallClass(); player.refresh(); };
  $('#p-repeat').onchange = e => { saveSettings({ repeat: e.target.value }); player.refresh(); };
  $('#p-rate').onchange = e => { saveSettings({ rate: Number(e.target.value) }); player.setRate(settings.rate); };
  $('#p-text').onclick = () => { if (currentFolderId && !location.hash.startsWith('#/folder/')) go(`#/folder/${currentFolderId}`); };
}

let revealedKey = null;
function updatePlayer(st) {
  playerEl.hidden = !st.hasPlaylist;
  document.body.classList.toggle('has-player', st.hasPlaylist);
  if (!st.hasPlaylist) return;
  const en = $('#p-en'), ja = $('#p-ja');
  if (st.building) {
    en.textContent = st.progress || '準備中…';
    ja.textContent = '';
  } else if (st.item) {
    // 思い出しモード: その文の英語が流れるまで英文を「？」で隠す
    // (日本語が流れ始めたら再び隠す → リピート時も毎回思い出す)
    if (st.lang === 'en') revealedKey = st.item.id;
    else if (st.lang === 'ja') revealedKey = null;
    const hide = settings.mode === 'recall' && st.item.en && revealedKey !== st.item.id;
    en.textContent = hide ? '？' : (st.item.en || '');
    en.classList.toggle('masked', !!hide);
    ja.textContent = st.item.ja || '';
    en.classList.toggle('active', st.lang === 'en');
    ja.classList.toggle('active', st.lang === 'ja');
  }
  $('#p-toggle').textContent = st.building ? '…' : st.playing ? '⏸' : '▶';
  $('#p-engine').textContent = st.engine === 'google' ? '' : '端末音声';
  $$('.seek', playerEl).forEach(b => { b.title = st.engine === 'google' ? `${b.dataset.sec}秒戻る` : '文の先頭に戻る'; });
  highlightCurrent(st);
}
player.addEventListener('change', e => updatePlayer(e.detail));
player.addEventListener('error', e => toast(e.detail, 5000));

// キーボード(PC): Space=再生/停止, ←→=前後の文
document.addEventListener('keydown', e => {
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if (!player.snapshot().hasPlaylist) return;
  if (e.code === 'Space') { e.preventDefault(); player.toggle(); }
  else if (e.key === 'ArrowLeft') player.prev();
  else if (e.key === 'ArrowRight') player.next();
});

// ================= 起動 =================
const login = sync.handleRedirect(); // Google のログインから戻ってきた場合はここで受け取る
applyRecallClass();
renderPlayerControls();
updatePlayer(player.snapshot());
tts.loadVoices();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
if (!location.hash && settings.lastFolderId) {
  db.getFolder(settings.lastFolderId).then(f => { if (f) location.hash = `#/folder/${f.id}`; else route(); });
} else {
  route();
}
if (login && !login.ok) toast(login.error, 6000);
else if (login?.ok) runSync({ interactive: true });
else if (sync.isEnabled() && sync.hasValidToken()) runSync();
