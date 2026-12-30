// 音の検出と振り分け。画面やマイクに依存しないので、単体でテストできる
export const RATE = 16000, FRAME = 512, FRAME_MS = 32;

// 任意のサンプリング周波数 → 16kHz（折り返し雑音を抑えるため、低域フィルタをかけながら間引く）
export class Resampler {
  constructor(inRate) {
    this.step = inRate / RATE; this.pos = 0; this.half = Math.ceil(8 * this.step);
    this.tail = new Float32Array(this.half * 2); this.phases = 64;
    const fc = Math.min(1, 1 / this.step) * 0.92, len = this.half * 2;
    this.table = Array.from({ length: this.phases }, (_, p) => {
      const h = new Float32Array(len); let sum = 0;
      for (let i = 0; i < len; i++) {
        const d = i - this.half + 1 - p / this.phases, a = Math.PI * d * fc;
        const w = 0.5 + 0.5 * Math.cos(Math.PI * Math.max(-1, Math.min(1, d / this.half)));
        h[i] = (Math.abs(a) < 1e-6 ? 1 : Math.sin(a) / a) * w; sum += h[i];
      }
      return h.map(v => v / sum);
    });
  }
  push(input) {
    const x = new Float32Array(this.tail.length + input.length);
    x.set(this.tail); x.set(input, this.tail.length);
    const out = [], len = this.half * 2;
    let pos = this.pos;
    while (Math.floor(pos) + len <= x.length) {
      const i0 = Math.floor(pos), h = this.table[Math.floor((pos - i0) * this.phases)];
      let s = 0; for (let k = 0; k < len; k++) s += x[i0 + k] * h[k];
      out.push(s); pos += this.step;
    }
    const cut = Math.min(Math.floor(pos), x.length);
    this.tail = x.slice(cut); this.pos = pos - cut;
    return out;
  }
}

// 感度ごとのしきい値。margin: 周囲の静けさより何dB大きければ調べるか / talkMs: 声が合計何ms続けば寝言か
export const SENS = {
  low:  { margin: 14, p: 0.6,  talkMs: 700, run: 8, maybeP: 0.45, maybeRun: 5 },
  mid:  { margin: 10, p: 0.5,  talkMs: 400, run: 5, maybeP: 0.3,  maybeRun: 3 },
  high: { margin: 6,  p: 0.4,  talkMs: 250, run: 4, maybeP: 0.2,  maybeRun: 2 },
};
const WIN = Math.round(3000 / FRAME_MS), PRE = Math.round(3000 / FRAME_MS), QUIET = Math.round(8000 / FRAME_MS), MAX = Math.round(120000 / FRAME_MS);

const longestRun = (probs, th) => {
  let best = 0, run = 0;
  for (const p of probs) { run = p >= th ? run + 1 : 0; if (run > best) best = run; }
  return best;
};

export class Detector {
  constructor({ vad, sens = 'mid', keepNoise = false, onClip, onNoise = () => {} }) {
    Object.assign(this, { vad, cfg: SENS[sens], keepNoise, onClip, onNoise });
    this.floor = null; this.pre = []; this.ev = null; this.loud = [];
  }
  async push(frame, now = Date.now()) {
    let s = 0; for (const v of frame) s += v * v;
    const db = 10 * Math.log10(s / frame.length + 1e-10);
    if (this.floor === null) this.floor = db;
    // 静かな方へは速く、うるさい方へはゆっくり合わせる（エアコンなど一定の音に慣れるため）
    this.floor += (db - this.floor) * (db < this.floor ? 0.1 : this.ev ? 0.0005 : 0.002);
    const isLoud = db > Math.max(this.floor + this.cfg.margin, -65);

    if (!this.ev) {
      this.pre.push(frame); if (this.pre.length > PRE) this.pre.shift();
      this.loud.push(isLoud); if (this.loud.length > 5) this.loud.shift();
      if (this.loud.filter(Boolean).length < 3) return;
      const frames = this.pre; this.pre = []; this.loud = [];
      this.ev = { frames: [], probs: [], quiet: 0, peak: 0.003, t0: now - (frames.length - 1) * FRAME_MS };
      this.vad.reset();
      for (const f of frames) await this.#add(f);
      return;
    }
    const p = await this.#add(frame), ev = this.ev;
    ev.quiet = isLoud || p >= this.cfg.maybeP ? 0 : ev.quiet + 1;
    if (ev.quiet >= QUIET || ev.frames.length >= MAX) await this.#close();
  }
  async #add(frame) {
    const ev = this.ev;
    for (const v of frame) if (Math.abs(v) > ev.peak) ev.peak = Math.abs(v);
    const g = Math.min(12, 0.4 / ev.peak);            // 小さな声でも判定できるように持ち上げる
    const p = await this.vad.prob(g > 1 ? frame.map(v => v * g) : frame);
    ev.frames.push(frame); ev.probs.push(p);
    return p;
  }
  async flush() { if (this.ev) await this.#close(); }
  async #close() {
    const { frames, probs, t0 } = this.ev, c = this.cfg;
    this.ev = null;
    this.pre = frames.slice(-PRE);
    // 3秒の区間ごとに声の量を見る（いびきのような短い反応が、長時間かけて積み上がるのを防ぐ）
    const need = Math.ceil(c.talkMs / FRAME_MS);
    let voiced = 0, first = -1, last = -1, most = 0;
    probs.forEach((p, i) => {
      if (p >= c.p) voiced++;
      if (i >= WIN && probs[i - WIN] >= c.p) voiced--;
      most = Math.max(most, voiced);
      if (voiced < need) return;
      const w = Math.max(0, i - WIN + 1);
      if (longestRun(probs.slice(w, i + 1), c.p) < c.run) return;
      if (first < 0) first = w + probs.slice(w).findIndex(q => q >= c.p);
      if (p >= c.p) last = i;
    });
    const maxP = Math.max(...probs), top = probs.indexOf(maxP);
    let kind = 'talk', noise = false;
    if (first < 0 || last < 0) {
      kind = 'maybe'; first = Math.max(0, top - 16); last = top + 16;
      if (longestRun(probs, c.maybeP) < c.maybeRun) {
        noise = true; this.onNoise(); if (!this.keepNoise) return;
        first = Math.min(PRE, frames.length - 1); last = first + 94;
      }
    }
    // 声の前2秒・後1.5秒だけ残し、長い無音は保存しない
    const a = Math.max(0, first - 62), b = Math.min(frames.length, last + 48);
    const pcm = new Float32Array((b - a) * FRAME);
    for (let i = a; i < b; i++) pcm.set(frames[i], (i - a) * FRAME);
    await this.onClip({ kind, noise, at: t0 + a * FRAME_MS, ms: (b - a) * FRAME_MS, voicedMs: most * FRAME_MS, maxP, pcm });
  }
}

// 聞き取りやすい音量にそろえて、WAVと波形表示用の値を作る
export function encodeClip(pcm) {
  let peak = 0; for (const v of pcm) peak = Math.max(peak, Math.abs(v));
  const g = Math.min(15, 0.85 / (peak || 1)), dv = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, s) => [...s].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, RATE, true); dv.setUint32(28, RATE * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
  const bars = new Array(36).fill(0);
  pcm.forEach((v, i) => {
    const y = Math.max(-1, Math.min(1, v * g)); dv.setInt16(44 + i * 2, y * 32767, true);
    const b = Math.floor(i / pcm.length * 36); if (Math.abs(y) > bars[b]) bars[b] = Math.abs(y);
  });
  return { wav: dv.buffer, bars: bars.map(v => Math.round(v * 100)) };
}
