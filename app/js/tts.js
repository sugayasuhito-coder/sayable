// 音声合成: Google Cloud TTS(mp3 をキャッシュ) と 端末内蔵音声(Web Speech API)
import { settings, addUsage, usageState } from './settings.js';
import * as db from './db.js';

export const GOOGLE_VOICES = {
  en: [
    { id: 'en-US-Neural2-D', label: '米・男性 (Neural2-D)' },
    { id: 'en-US-Neural2-A', label: '米・男性 (Neural2-A)' },
    { id: 'en-US-Neural2-J', label: '米・男性 (Neural2-J)' },
    { id: 'en-US-Neural2-F', label: '米・女性 (Neural2-F)' },
    { id: 'en-US-Neural2-C', label: '米・女性 (Neural2-C)' },
    { id: 'en-US-Neural2-E', label: '米・女性 (Neural2-E)' },
    { id: 'en-GB-Neural2-B', label: '英・男性 (Neural2-B)' },
    { id: 'en-GB-Neural2-A', label: '英・女性 (Neural2-A)' },
  ],
  ja: [
    { id: 'ja-JP-Neural2-B', label: '女性 (Neural2-B)' },
    { id: 'ja-JP-Neural2-C', label: '男性 (Neural2-C)' },
    { id: 'ja-JP-Neural2-D', label: '男性 (Neural2-D)' },
  ],
};

export function hasGoogleKey() {
  return !!(settings.googleTtsKey && settings.googleTtsKey.trim());
}

/** 実際に使うエンジン名を返す */
export function resolveEngine() {
  if (settings.engine === 'google') return hasGoogleKey() ? 'google' : 'webspeech';
  if (settings.engine === 'webspeech') return 'webspeech';
  return hasGoogleKey() ? 'google' : 'webspeech';
}

function b64toBlob(b64, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

function voiceFor(lang) {
  return lang === 'en' ? settings.voiceEn : settings.voiceJa;
}

/** Google Cloud TTS で mp3 を生成(無料枠ガード付き) */
export async function googleSynthesize(text, lang) {
  const st = usageState();
  if (st.stop) {
    throw new Error(`今月の生成文字数が無料枠の ${settings.stopPct}% に達したため、音声生成を停止しています(設定で変更できます)。`);
  }
  const name = voiceFor(lang);
  const languageCode = name.split('-').slice(0, 2).join('-');
  const url = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(settings.googleTtsKey.trim())}`;
  const body = {
    input: { text },
    voice: { languageCode, name },
    audioConfig: { audioEncoding: 'MP3', speakingRate: 1.0, sampleRateHertz: 24000 },
  };
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const e = await res.json(); msg = e.error?.message || msg; } catch {}
    throw new Error('Google TTS エラー: ' + msg);
  }
  const json = await res.json();
  addUsage(text.length);
  return b64toBlob(json.audioContent, 'audio/mpeg');
}

/** キャッシュ済みならそれを、無ければ生成して保存して返す */
export async function getAudioBlob(sentence, lang) {
  const text = (sentence[lang] || '').trim();
  if (!text) return null;
  const voice = voiceFor(lang);
  const key = `${sentence.id}|${lang}`;
  const cached = await db.getAudio(key);
  if (cached && cached.text === text && cached.voice === voice) return cached.blob;
  const blob = await googleSynthesize(text, lang);
  await db.putAudio({ key, text, voice, blob, createdAt: Date.now() });
  return blob;
}

export async function isCached(sentence, lang) {
  const text = (sentence[lang] || '').trim();
  if (!text) return true;
  const cached = await db.getAudio(`${sentence.id}|${lang}`);
  return !!(cached && cached.text === text && cached.voice === voiceFor(lang));
}

// ---------- Web Speech API ----------
let voicesReady = null;
export function loadVoices() {
  if (voicesReady) return voicesReady;
  voicesReady = new Promise(resolve => {
    if (!wsSupported()) return resolve([]);
    const v = speechSynthesis.getVoices();
    if (v.length) return resolve(v);
    let done = false;
    speechSynthesis.onvoiceschanged = () => { if (!done) { done = true; resolve(speechSynthesis.getVoices()); } };
    setTimeout(() => { if (!done) { done = true; resolve(speechSynthesis.getVoices()); } }, 1500);
  });
  return voicesReady;
}

export function wsVoicesFor(lang) {
  if (!wsSupported()) return [];
  const prefix = lang === 'en' ? 'en' : 'ja';
  return speechSynthesis.getVoices().filter(v => v.lang.toLowerCase().startsWith(prefix));
}

export function wsSupported() {
  return 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
}

/**
 * 端末内蔵音声で読み上げ。終了で resolve。
 * 戻り値: 'done' | 'cancelled'
 */
export function wsSpeak(text, lang, rate = 1.0) {
  return new Promise((resolve, reject) => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang === 'en' ? 'en-US' : 'ja-JP';
    const want = lang === 'en' ? settings.wsVoiceEn : settings.wsVoiceJa;
    const voices = speechSynthesis.getVoices();
    let v = want ? voices.find(x => x.name === want) : null;
    if (!v) v = voices.find(x => x.lang.toLowerCase().startsWith(lang === 'en' ? 'en-us' : 'ja'));
    if (v) u.voice = v;
    u.rate = rate;
    u.onend = () => resolve('done');
    u.onerror = e => {
      if (e.error === 'interrupted' || e.error === 'canceled') resolve('cancelled');
      else reject(new Error('読み上げエラー: ' + e.error));
    };
    speechSynthesis.speak(u);
  });
}
export function wsCancel() {
  try { speechSynthesis.cancel(); } catch {}
}
