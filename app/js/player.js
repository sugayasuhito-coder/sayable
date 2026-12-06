// 再生エンジン
//  - google   : 各文の mp3 をキャッシュし、フォルダ全体を 1 本の WAV に結合して <audio> で再生
//               → iPhone でもバックグラウンド再生 / ロック画面操作 / 秒単位の巻き戻しが可能
//  - webspeech: 端末内蔵音声でその場で読み上げ(画面オンのとき用のフォールバック)
import { settings } from './settings.js';
import * as tts from './tts.js';

const SR = 16000; // 結合トラックのサンプルレート(音声用途には十分、ファイルサイズを抑える)

function makeWav(samples, sampleRate) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    o += 2;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

const SILENT_URL = URL.createObjectURL(makeWav(new Float32Array(SR), SR)); // 1秒の無音

function langsForMode(mode) {
  if (mode === 'ja-en' || mode === 'recall') return ['ja', 'en'];
  if (mode === 'en-ja') return ['en', 'ja'];
  return [mode];
}

/** 1文の中で、2つ目以降の言語の前に入れる間(秒)。思い出しモードは考える時間を取る */
function gapBefore(mode) {
  return mode === 'recall' ? settings.recallSec : settings.gapSec;
}

function decodeAudio(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    try {
      const p = ctx.decodeAudioData(arrayBuffer, resolve, reject);
      if (p && p.then) p.then(resolve, reject);
    } catch (e) { reject(e); }
  });
}

export class Player extends EventTarget {
  constructor(audioEl) {
    super();
    this.audio = audioEl;
    this.items = [];
    this.folderName = '';
    this.index = 0;
    this.curLang = null;
    this.engine = null;
    this.playing = false;
    this.building = false;
    this.progress = '';
    this.track = null;      // {signature, url, timeline, duration, single}
    this.ws = null;         // Web Speech セッション
    this.unlocked = false;
    this.seq = 0;           // 再生リクエストの世代番号(古い非同期処理を無効化)

    const a = this.audio;
    a.addEventListener('timeupdate', () => this.onTimeUpdate());
    a.addEventListener('play', () => { if (this.engine === 'google') { this.playing = true; this.emit(); } });
    a.addEventListener('pause', () => { if (this.engine === 'google' && !this.building) { this.playing = false; this.emit(); } });
    a.addEventListener('ended', () => { if (this.engine === 'google') { this.playing = false; this.emit(); } });
    this.setupMediaSession();
  }

  // ---------- 状態通知 ----------
  snapshot() {
    return {
      playing: this.playing,
      building: this.building,
      progress: this.progress,
      index: this.index,
      item: this.items[this.index] || null,
      lang: this.curLang,
      engine: this.engine,
      hasPlaylist: this.items.length > 0,
      count: this.items.length,
      folderName: this.folderName,
    };
  }
  emit() {
    this.updateMediaSession();
    this.dispatchEvent(new CustomEvent('change', { detail: this.snapshot() }));
  }
  error(msg) {
    this.dispatchEvent(new CustomEvent('error', { detail: msg }));
  }

  // ---------- 公開 API ----------
  /** ユーザー操作(タップ)から呼ぶこと。items: センテンス配列, index: 開始位置 */
  async play(items, index = 0, { folderName = '' } = {}) {
    this.stopInternal();
    this.items = items.filter(s => (s.en && s.en.trim()) || (s.ja && s.ja.trim()));
    if (!this.items.length) return;
    this.index = Math.min(Math.max(0, index), this.items.length - 1);
    this.folderName = folderName;
    this.engine = tts.resolveEngine();
    if (this.engine === 'google') {
      this.unlock();
      await this.startGoogle();
    } else {
      this.startWebSpeech();
    }
  }

  toggle() {
    if (!this.items.length) return;
    if (this.playing) this.pause(); else this.resume();
  }
  pause() {
    if (this.engine === 'google') this.audio.pause();
    else this.stopWebSpeech();
    this.playing = false;
    this.emit();
  }
  resume() {
    if (!this.items.length) return;
    if (this.engine === 'google') {
      if (!this.track) { this.unlock(); this.startGoogle(); return; }
      this.audio.play().catch(e => this.error('再生できませんでした: ' + e.message));
    } else {
      this.startWebSpeech();
    }
  }
  stop() {
    this.stopInternal();
    this.items = [];
    this.emit();
  }
  next() { this.jump(this.index + 1); }
  prev() { this.jump(this.index - 1); }

  jump(i) {
    if (!this.items.length) return;
    const n = this.items.length;
    i = ((i % n) + n) % n;
    if (this.engine === 'google') {
      if (this.track && !this.track.single) {
        this.seekToItem(i);
      } else {
        this.index = i;
        this.unlock();
        this.startGoogle();
      }
    } else {
      const wasPlaying = this.playing;
      this.stopWebSpeech();
      this.index = i;
      if (wasPlaying) this.startWebSpeech(); else this.emit();
    }
  }

  /** 指定秒だけ戻る(Web Speech モードでは現在の文の先頭に戻る) */
  seekBack(sec) {
    if (this.engine === 'google') {
      this.audio.currentTime = Math.max(0, this.audio.currentTime - sec);
    } else {
      this.jump(this.index);
    }
  }
  seekForward(sec) {
    if (this.engine === 'google') {
      this.audio.currentTime = Math.min(this.audio.duration || 0, this.audio.currentTime + sec);
    } else {
      this.next();
    }
  }
  setRate(rate) {
    if (this.engine === 'google') this.audio.playbackRate = rate;
  }
  /** モード・ポーズ・リピート設定の変更を反映(再生中なら作り直して続きから) */
  refresh() {
    if (!this.items.length) return;
    if (this.engine === 'google') {
      this.unlock();
      this.startGoogle({ autoplay: this.playing });
    } else if (this.playing) {
      this.stopWebSpeech();
      this.startWebSpeech();
    }
  }

  // ---------- 内部 ----------
  stopInternal() {
    this.seq++;
    this.stopWebSpeech();
    try { this.audio.pause(); } catch {}
    this.playing = false;
    this.building = false;
    this.progress = '';
    this.curLang = null;
  }

  /** iOS: タップ直後に無音を再生しておくと、以降 JS から自由に再生できる */
  unlock() {
    if (this.unlocked) return;
    try {
      this.audio.src = SILENT_URL;
      this.audio.loop = true;
      const p = this.audio.play();
      if (p && p.then) p.then(() => { this.unlocked = true; }).catch(() => {});
    } catch {}
  }

  // ===== Google(結合トラック)モード =====
  async startGoogle({ autoplay = true } = {}) {
    const seq = ++this.seq;
    this.building = true;
    this.progress = '音声を準備中…';
    this.emit();
    try {
      const single = settings.repeat === 'one';
      const list = single ? [this.items[this.index]] : this.items;
      const track = await this.buildTrack(list, single, seq);
      if (seq !== this.seq) return; // 途中で別の操作が入った
      this.track = track;
      const a = this.audio;
      const startAt = single ? 0 : this.itemStart(this.index);
      a.loop = settings.repeat !== 'none';
      a.playbackRate = settings.rate;
      if (a.src !== track.url) {
        a.src = track.url;
        await new Promise(res => {
          const done = () => res();
          a.addEventListener('loadedmetadata', done, { once: true });
          a.addEventListener('error', done, { once: true });
          setTimeout(done, 3000);
        });
      }
      if (seq !== this.seq) return;
      a.currentTime = startAt;
      this.building = false;
      this.progress = '';
      this.curLang = track.timeline[0]?.lang || null;
      if (autoplay) {
        await a.play();
        this.playing = true;
      }
      this.emit();
    } catch (e) {
      if (seq !== this.seq) return;
      this.building = false;
      this.progress = '';
      this.error(e.message || String(e));
      if (settings.engine === 'auto') {
        // 端末内蔵音声にフォールバック
        this.engine = 'webspeech';
        this.error('端末内蔵音声に切り替えます');
        this.startWebSpeech();
      } else {
        this.playing = false;
        this.emit();
      }
    }
  }

  itemStart(index) {
    if (!this.track) return 0;
    const seg = this.track.timeline.find(s => s.itemIndex === index);
    return seg ? seg.start : 0;
  }
  seekToItem(index) {
    this.index = index;
    this.audio.currentTime = this.itemStart(index);
    this.emit();
  }

  get decodeCtx() {
    if (!this._decodeCtx) {
      try { this._decodeCtx = new OfflineAudioContext(1, 1, SR); }
      catch { this._decodeCtx = new (window.AudioContext || window.webkitAudioContext)(); }
    }
    return this._decodeCtx;
  }

  async buildTrack(list, single, seq) {
    const mode = settings.mode;
    const sig = JSON.stringify([
      list.map(s => [s.id, s.en, s.ja]), mode, settings.pauseFactor, settings.minPause, settings.gapSec, settings.recallSec,
      settings.voiceEn, settings.voiceJa, single,
    ]);
    if (this.track && this.track.signature === sig) return this.track;

    const langs = langsForMode(mode);
    const entries = [];
    for (let i = 0; i < list.length; i++) {
      if (seq !== this.seq) throw new Error('cancelled');
      const item = list[i];
      this.progress = `音声を準備中 ${i + 1}/${list.length}`;
      this.emit();
      const bufs = {};
      for (const lang of langs) {
        if (!item[lang] || !item[lang].trim()) continue;
        const blob = await tts.getAudioBlob(item, lang);
        if (!blob) continue;
        let ab = await blob.arrayBuffer();
        try {
          bufs[lang] = await decodeAudio(this.decodeCtx, ab);
        } catch {
          // OfflineAudioContext でデコードできない環境向けフォールバック
          this._decodeCtx = new (window.AudioContext || window.webkitAudioContext)();
          ab = await blob.arrayBuffer();
          bufs[lang] = await decodeAudio(this._decodeCtx, ab);
        }
      }
      const present = langs.filter(l => bufs[l]);
      if (present.length) entries.push({ itemIndex: single ? this.index : i, langs: present, bufs });
    }
    if (!entries.length) throw new Error('再生できる文がありません');

    // タイムライン作成
    let t = 0;
    const timeline = [];
    const schedule = [];
    for (const e of entries) {
      const enDur = e.bufs.en ? e.bufs.en.duration : e.bufs.ja.duration;
      e.langs.forEach((lang, k) => {
        const b = e.bufs[lang];
        if (k > 0) t += gapBefore(mode);
        timeline.push({ start: t, end: t + b.duration, itemIndex: e.itemIndex, lang });
        schedule.push({ at: t, buffer: b });
        t += b.duration;
      });
      t += Math.max(settings.minPause, enDur * settings.pauseFactor);
    }
    this.progress = '音声を結合中…';
    this.emit();
    const off = new OfflineAudioContext(1, Math.ceil(t * SR) + SR, SR);
    for (const s of schedule) {
      const src = off.createBufferSource();
      src.buffer = s.buffer;
      src.connect(off.destination);
      src.start(s.at);
    }
    const rendered = await off.startRendering();
    const blob = makeWav(rendered.getChannelData(0), SR);
    if (this.track && this.track.url) URL.revokeObjectURL(this.track.url);
    return { signature: sig, url: URL.createObjectURL(blob), timeline, duration: t, single };
  }

  onTimeUpdate() {
    if (this.engine !== 'google' || !this.track) return;
    const ct = this.audio.currentTime;
    const tl = this.track.timeline;
    let seg = null;
    for (let i = tl.length - 1; i >= 0; i--) {
      if (ct >= tl[i].start) { seg = tl[i]; break; }
    }
    if (!seg) seg = tl[0];
    const idx = this.track.single ? this.index : seg.itemIndex;
    const lang = ct < seg.end ? seg.lang : null; // ポーズ中は null
    if (idx !== this.index || lang !== this.curLang) {
      this.index = idx;
      this.curLang = lang;
      this.emit();
    }
  }

  // ===== Web Speech モード =====
  startWebSpeech() {
    if (!tts.wsSupported()) { this.error('この端末では音声読み上げが使えません'); return; }
    this.stopWebSpeech();
    const session = { cancelled: false, timer: null, wake: null };
    this.ws = session;
    this.playing = true;
    this.emit();
    const wait = sec => new Promise(res => {
      session.wake = res;
      session.timer = setTimeout(res, sec * 1000);
    });
    const run = async () => {
      try {
        while (!session.cancelled) {
          const item = this.items[this.index];
          const langs = langsForMode(settings.mode).filter(l => item[l] && item[l].trim());
          if (!langs.length) { this.advanceWs(session); continue; }
          let enDur = 0;
          for (let k = 0; k < langs.length; k++) {
            const lang = langs[k];
            if (k > 0) { await wait(gapBefore(settings.mode)); if (session.cancelled) return; }
            this.curLang = lang;
            this.emit();
            const t0 = performance.now();
            const r = await tts.wsSpeak(item[lang], lang, settings.rate);
            if (session.cancelled || r === 'cancelled') return;
            const dur = (performance.now() - t0) / 1000;
            if (lang === 'en' || !enDur) enDur = dur;
          }
          this.curLang = null;
          this.emit();
          await wait(Math.max(settings.minPause, enDur * settings.pauseFactor));
          if (session.cancelled) return;
          if (!this.advanceWs(session)) return;
        }
      } catch (e) {
        if (!session.cancelled) {
          this.error(e.message || String(e));
          this.playing = false;
          this.emit();
        }
      }
    };
    run();
  }
  /** 次の文へ。続行するなら true */
  advanceWs(session) {
    if (settings.repeat === 'one') return true;
    if (this.index < this.items.length - 1) { this.index++; return true; }
    if (settings.repeat === 'all') { this.index = 0; return true; }
    session.cancelled = true;
    this.ws = null;
    this.playing = false;
    this.curLang = null;
    this.emit();
    return false;
  }
  stopWebSpeech() {
    const s = this.ws;
    if (!s) return;
    s.cancelled = true;
    if (s.timer) clearTimeout(s.timer);
    if (s.wake) s.wake();
    this.ws = null;
    tts.wsCancel();
    this.curLang = null;
  }

  // ===== Media Session(ロック画面・イヤホン操作) =====
  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const steps = settings.seekSteps;
    const safe = (name, fn) => { try { ms.setActionHandler(name, fn); } catch {} };
    safe('play', () => this.resume());
    safe('pause', () => this.pause());
    safe('previoustrack', () => this.prev());
    safe('nexttrack', () => this.next());
    safe('seekbackward', d => this.seekBack(d.seekOffset || steps[steps.length - 2] || 5));
    safe('seekforward', d => this.seekForward(d.seekOffset || 5));
  }
  updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const item = this.items[this.index];
    try {
      if (item) {
        ms.metadata = new MediaMetadata({
          title: item.en || item.ja || '',
          artist: item.ja || '',
          album: this.folderName || 'Sayable',
        });
      }
      ms.playbackState = this.playing ? 'playing' : 'paused';
    } catch {}
  }
}
