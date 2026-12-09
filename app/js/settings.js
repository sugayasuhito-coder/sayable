// 設定は localStorage に保存(端末ごと)。
const KEY = 'echophrase.settings'; // 旧名のまま(変更すると保存済み設定が消える)

export const DEFAULTS = {
  // 再生
  mode: 'ja-en',          // 'ja-en' | 'en-ja' | 'en' | 'ja' | 'recall'
  rate: 1.0,              // 再生速度
  pauseFactor: 1.2,       // ポーズ = 英文の長さ × この倍率
  minPause: 1.0,          // ポーズの最短秒数
  gapSec: 0.6,            // 日本語と英語の間の間隔(秒)
  recallSec: 5,           // 思い出しモード: 日本語のあと英語を思い出す間(秒)
  seekSteps: [1, 3, 5, 10],
  repeat: 'all',          // 'all' | 'one' | 'none'
  // 音声エンジン
  engine: 'auto',         // 'auto' | 'google' | 'webspeech'
  googleTtsKey: '',
  voiceEn: 'en-US-Neural2-D',
  voiceJa: 'ja-JP-Neural2-B',
  wsVoiceEn: '',
  wsVoiceJa: '',
  // 無料枠ガード(文字数/月)
  freeLimit: 1000000,
  warnPct: 80,
  stopPct: 95,
  usage: {},              // { 'YYYY-MM': chars }
  // 英文生成
  geminiKey: '',
  geminiModel: 'gemini-3.6-flash',
  // 匿名化チェック: 送信前に置き換える語 [{ word, replace }](端末内だけに保存)
  ngWords: [],
  // Googleドライブ同期
  driveClientId: '',      // Google Cloud の OAuth クライアント ID(ウェブ アプリケーション)
  driveEnabled: false,    // 一度接続したら true
  driveLastSync: null,    // 最後に同期した時刻(ms)
  // その他
  lastFolderId: null,
};

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    const saved = raw ? JSON.parse(raw) : {};
    // 提供終了したモデル名が保存されていれば現行の初期値に置き換える
    if (saved.geminiModel === 'gemini-2.5-flash') saved.geminiModel = DEFAULTS.geminiModel;
    return { ...DEFAULTS, ...saved, usage: { ...(saved.usage || {}) }, ngWords: Array.isArray(saved.ngWords) ? saved.ngWords : [] };
  } catch {
    return { ...DEFAULTS };
  }
}

export const settings = load();

export function save() {
  localStorage.setItem(KEY, JSON.stringify(settings));
}

export function set(patch) {
  Object.assign(settings, patch);
  save();
}

export function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export function usageThisMonth() {
  return settings.usage[monthKey()] || 0;
}
export function addUsage(chars) {
  const k = monthKey();
  settings.usage[k] = (settings.usage[k] || 0) + chars;
  // 古い月は3ヶ月分だけ残す
  const keys = Object.keys(settings.usage).sort();
  while (keys.length > 3) delete settings.usage[keys.shift()];
  save();
}
export function usageState() {
  const used = usageThisMonth();
  const pct = settings.freeLimit > 0 ? (used / settings.freeLimit) * 100 : 0;
  return { used, pct, warn: pct >= settings.warnPct, stop: pct >= settings.stopPct };
}
