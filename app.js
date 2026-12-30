import * as db from './db.js';
import { Detector, Resampler, encodeClip, FRAME, FRAME_MS } from './detector.js';
import { createVad } from './vad.js';

const $ = id => document.getElementById(id);
const VERSION = '0.3.0', MAYBE_MAX = 30;
const cfg = { sens: 'mid', days: 3, keep: false, plug: true, asr: false, asrM: 'base' };
try { Object.assign(cfg, JSON.parse(localStorage.negoto || '{}')); } catch {}
const save = () => { try { localStorage.negoto = JSON.stringify(cfg); } catch {} };
const hm = t => new Date(t).toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit' });
const hms = t => new Date(t).toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const dur = ms => { const m = Math.round(ms / 60000); return m < 60 ? `${m}分` : `${Math.floor(m / 60)}時間${m % 60}分`; };
// 朝6時より前に始めたものは前日の夜として扱う
const nightName = n => { const d = new Date(n.start - 6 * 36e5); return `${d.getMonth() + 1}/${d.getDate()}（${'日月火水木金土'[d.getDay()]}）`; };
const pct = id => { const v = $(id).value; return v === '' ? null : Math.max(0, Math.min(100, Math.round(+v))); };

let toastTimer;
function toast(msg, undo) {
  $('toast').hidden = false; $('toast').firstElementChild.textContent = msg;
  const b = $('toast').lastElementChild; b.hidden = !undo;
  b.onclick = () => { $('toast').hidden = true; undo(); };
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 6000);
}

/* ---------- 判定モデル ---------- */
let vadP;
const loadVad = () => vadP ??= (async () => {
  const ort = await import('./vendor/ort.wasm.bundle.min.mjs');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: new URL('./vendor/ort-wasm-simd-threaded.wasm', location.href).href };
  const r = await fetch('./vendor/silero_vad.onnx');
  if (!r.ok) throw new Error('モデルを読み込めません');
  return createVad(ort, new Uint8Array(await r.arrayBuffer()));
})().catch(e => { vadP = null; throw e; });

/* ---------- 録音 ---------- */
let rec = null; // 録音中の状態
const note = why => { if (rec) rec.night.stops.push({ at: Date.now(), why }); };

async function openMic(r) {
  r.stream?.getTracks().forEach(t => { t.onended = t.onmute = null; t.stop(); });
  r.src?.disconnect();
  r.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  if (rec !== r) { r.stream.getTracks().forEach(t => t.stop()); return; }
  const t = r.stream.getAudioTracks()[0];
  t.onended = () => note('マイクが切れました');
  t.onmute = () => note('マイクが一時停止されました');
  r.src = r.ctx.createMediaStreamSource(r.stream);
  r.src.connect(r.tap);
}

async function wake(r) {
  if (!('wakeLock' in navigator)) { r.wakeNg = true; return; }
  try { r.lock = await navigator.wakeLock.request('screen'); r.wakeNg = false; } catch { r.wakeNg = true; }
}

async function start() {
  if (rec) return;
  stopAudio(); stopAsr();
  $('start').disabled = true; $('startLabel').textContent = '準備中';
  const r = rec = { ctx: new AudioContext(), chain: Promise.resolve(), buf: [], last: Date.now(), alive: Date.now(), retry: 0, talk: 0, maybes: [] };
  const lockP = wake(r); // タップ直後に求める
  try {
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch {}
    r.ctx.resume();
    await r.ctx.audioWorklet.addModule('./worklet.js');
    r.tap = new AudioWorkletNode(r.ctx, 'tap', { channelCount: 1, channelCountMode: 'explicit' });
    const mute = r.ctx.createGain(); mute.gain.value = 0;
    r.tap.connect(mute).connect(r.ctx.destination);
    r.night = { id: Date.now(), start: Date.now(), end: null, seen: Date.now(), recMs: 0, noise: 0, stops: [], bat0: pct('bat0'), bat1: null, plug: cfg.plug, sens: cfg.sens, ver: VERSION };
    await openMic(r);
    const vad = await loadVad();
    await lockP;
    navigator.storage?.persist?.().catch(() => {});
    r.night.id = r.night.start = r.night.seen = r.last = r.alive = Date.now();
    await db.putNight(r.night);
    r.rs = new Resampler(r.ctx.sampleRate);
    r.det = new Detector({ vad, sens: cfg.sens, keepNoise: cfg.keep, onNoise: () => r.night.noise++, onClip: c => saveClip(r, c) });
    r.tap.port.onmessage = e => feed(r, e.data);
    r.timer = setInterval(() => watch(r), 5000);
    $('dark').hidden = false; peek();
  } catch (e) {
    console.error(e);
    await closeMic(r); rec = null;
    toast(e.name === 'NotAllowedError' ? 'マイクが許可されていません。端末の設定から許可してください' : e.name === 'NotFoundError' ? 'マイクが見つかりません' : `始められませんでした（${e.message}）`);
  }
  $('start').disabled = false; $('startLabel').textContent = 'おやすみ';
}

function feed(r, data) {
  r.last = Date.now();
  for (const v of r.rs.push(data)) r.buf.push(v);
  while (r.buf.length >= FRAME) {
    const f = Float32Array.from(r.buf.splice(0, FRAME)), at = Date.now();
    if (!f.some(v => v !== 0)) continue; // 完全な無音 = マイクが止められている
    r.alive = at; r.night.recMs += FRAME_MS;
    r.chain = r.chain.then(() => r.det.push(f, at)).catch(e => { console.error(e); r.err = e.message; });
  }
}

async function saveClip(r, c) {
  const { wav, bars } = encodeClip(c.pcm), night = r.night.id;
  const clip = { id: `${night}-${Math.round(c.at)}`, night, kind: c.kind, noise: c.noise, at: c.at, ms: c.ms, p: c.maxP, voicedMs: c.voicedMs, bars };
  await db.addClip(clip, wav);
  if (c.kind === 'talk') { r.talk++; return; }
  // 未確定が増えすぎないよう、声らしい順に残す
  r.maybes.push(clip);
  if (r.maybes.length > MAYBE_MAX) {
    r.maybes.sort((a, b) => b.p - a.p);
    const x = r.maybes.pop(); await db.delClip(x.id); r.night.noise++;
  }
}

async function watch(r) {
  const now = Date.now();
  if (r.lock?.released && !document.hidden) wake(r);
  if (r.ctx.state !== 'running') r.ctx.resume().catch(() => {});
  const dead = now - Math.min(r.last, r.alive) > 12000;
  if (dead && !r.dead) note('音が届かなくなりました');
  r.dead = dead;
  if (dead && !document.hidden && now - r.retry > 30000) { r.retry = now; openMic(r).catch(() => {}); }
  if (now - r.night.seen > 30000) { r.night.seen = now; db.putNight(r.night).catch(e => r.err = e.message); }
  drawDark();
}

async function closeMic(r) {
  clearInterval(r.timer);
  if (r.tap) r.tap.port.onmessage = null;
  r.stream?.getTracks().forEach(t => { t.onended = t.onmute = null; t.stop(); });
  await r.ctx.close().catch(() => {});
  r.lock?.release?.().catch(() => {});
  try { if (navigator.audioSession) navigator.audioSession.type = 'auto'; } catch {}
}

async function stop() {
  const r = rec; if (!r || r.stopping) return;
  r.stopping = true;
  let failed = false;
  try {
    await closeMic(r);
    await r.chain; await r.det.flush().catch(console.error);
    r.night.end = r.night.seen = Date.now();
    await db.putNight(r.night);
  } catch (e) { console.error(e); failed = true; }
  // 保存に失敗しても、暗い画面に閉じ込めない
  rec = null; $('dark').hidden = true;
  if (failed) {
    current = r.night.id; tab = 'talk'; go('list').catch(console.error);
    return toast('終了時の記録を保存できませんでした。端末の空き容量を確かめてください');
  }
  $('bat1').value = ''; if (batt) $('bat1').value = Math.round(batt.level * 100);
  $('sheet').hidden = false; current = r.night.id;
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) tries(0); // 自分で閉じた場合は、落ちたとはみなさない
  if (!rec?.det) return;
  if (document.hidden) { note('画面が消えたか、別のアプリに切り替わりました'); db.putNight(rec.night).catch(() => {}); }
  else { wake(rec); rec.ctx.resume().catch(() => {}); peek(); }
});

/* ---------- 録音中の暗い画面 ---------- */
let peekTimer, holdTimer;
function drawDark() {
  if (!rec?.night) return;
  $('clock').textContent = hm(Date.now());
  $('darkState').textContent = rec.dead ? 'マイクの音が届いていません。再接続しています' : rec.err ? `エラー：${rec.err}` :
    `録音しています（${dur(Date.now() - rec.night.start)}）` + (rec.wakeNg ? '。この端末では自動で画面が消えます。設定で自動ロックを「なし」にしてください' : '');
}
function peek() { drawDark(); $('dark').classList.remove('off'); clearTimeout(peekTimer); peekTimer = setTimeout(() => $('dark').classList.add('off'), 6000); }
$('dark').addEventListener('pointerdown', peek);
$('dark').addEventListener('contextmenu', e => e.preventDefault());
$('stop').addEventListener('pointerdown', () => { $('stop').classList.add('hold'); holdTimer = setTimeout(() => { unhold(); stop(); }, 1200); });
const unhold = () => { clearTimeout(holdTimer); $('stop').classList.remove('hold'); };
for (const e of ['pointerup', 'pointerleave', 'pointercancel']) $('stop').addEventListener(e, unhold);
$('stop').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.repeat) stop(); });
$('endForm').addEventListener('submit', async e => {
  e.preventDefault();
  const n = (await db.nights()).find(x => x.id === current);
  if (n) { n.bat1 = pct('bat1'); await db.putNight(n); }
  $('bat0').value = ''; $('sheet').hidden = true; tab = 'talk'; go('list');
});

/* ---------- 文字起こし ---------- */
// 録音中は動かさない（電池と、寝言の判定を優先する）。終わったらワーカーを止めてメモリを空ける
let asr = null, asrErr = ''; // asrErr: 前回うまくいかなかった理由
const asrSkip = new Set(); // 今回うまくいかなかった録音
const esc = s => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
// 高精度に変えたら、標準で文字にした録音もやり直す（逆はしない）
const waiting = async () => (await db.allClips()).filter(c => (c.text === undefined || cfg.asrM === 'small' && c.by !== 'small') && (!c.noise || c.kind === 'talk') && !asrSkip.has(c.id))
  .sort((a, b) => (b.kind === 'talk') - (a.kind === 'talk') || b.at - a.at);
const tries = n => { try { if (n) localStorage.negotoAsrTry = n; else delete localStorage.negotoAsrTry; } catch {} };
const textHtml = c => c.text ? `「${esc(c.text)}」` : c.text === '' ? '言葉としては聞き取れませんでした' : '';

function stopAsr() { if (!asr) return; asr.w.terminate(); asr.cancel(); asr = null; tries(0); drawAsr(); }

async function runAsr() {
  if (!cfg.asr || rec || asr) return;
  const w = new Worker('./asr-worker.js', { type: 'module' });
  const a = asr = { w, mb: 0, ready: false, left: 0, cancel() {} };
  asrErr = '';
  let error = '';
  try {
    for (let q; asr === a && (q = await waiting()).length;) {
      const c = q[0], wav = await db.audioOf(c.id);
      if (asr !== a) return;
      if (!wav) { asrSkip.add(c.id); continue; }
      a.left = q.length; drawAsr();
      if (!a.ready) tries(+(localStorage.negotoAsrTry || 0) + 1); // メモリ不足で落ちたかどうかを、次の起動時に見る
      const r = await new Promise(ok => {
        a.cancel = () => ok(null);
        w.onerror = e => ok({ fatal: true, error: e.message || '読み込めません' });
        w.onmessage = ({ data: d }) => { if (d.id) return ok(d); if (d.ready) a.ready = true; else a.mb = d.mb; drawAsr(); };
        w.postMessage({ id: c.id, wav, model: cfg.asrM });
      });
      if (asr !== a || !r) return;
      tries(0);
      if (r.fatal) { console.error(r.error); error = '文字起こしの準備ができませんでした。通信の状態を確かめて、もう一度お試しください'; break; }
      if (r.error) { console.error(r.error); asrSkip.add(c.id); error = '文字にできない録音がありました'; continue; }
      await db.setText(c.id, r.text, cfg.asrM);
      const el = document.querySelector(`[data-c="${c.id}"] .text`);
      if (el) { el.innerHTML = textHtml(r); el.classList.toggle('none', !r.text); }
    }
  } catch (e) { console.error(e); error = '文字起こしが途中で止まりました'; }
  if (asr !== a) return;
  w.terminate(); asr = null; asrErr = error;
  drawAsr();
}

function drawAsr() {
  const el = $('asrBox'); if (!el) return;
  const box = (msg, btn) => `<div class="card"><p class="sub">${msg}</p>${btn ? `<button class="more" data-a="asr">${btn}</button>` : ''}</div>`;
  el.innerHTML = !cfg.asr ? box(`録音を文字にして読めます。初回だけ、音声認識のモデル（約${cfg.asrM === 'small' ? 250 : 80}MB）をダウンロードします。録音が端末の外に送られることはありません。`, '文字起こしを始める')
    : asr ? box(asr.ready ? `文字にしています（残り${asr.left}件）` : `文字起こしの準備をしています${asr.mb ? `（${Math.round(asr.mb)}MB）` : ''}`)
    : asrErr ? box(asrErr, 'もう一度試す') : '';
  el.hidden = !el.innerHTML;
}
const ASR_TEXT = { base: '約80MB。はっきりした声向けです。', small: '約250MB。小声やこもった声の聞き間違いが減りますが、数倍の時間がかかり、機種によっては途中で止まることがあります。文字にした録音もやり直します。' };
$('asrM').onclick = e => {
  const v = e.target.dataset.v; if (!v || v === cfg.asrM) return;
  stopAsr(); cfg.asrM = v; save(); drawSet(); asrSkip.clear(); runAsr();
};
function setAsr(on) {
  cfg.asr = on; save(); $('asr').checked = on;
  if (on) { asrSkip.clear(); runAsr(); } else stopAsr();
  drawAsr();
}

/* ---------- 表示 ---------- */
let current = null, tab = 'talk';
const BLUE = '#3f74ee', PINK = '#f0578f', GRAY = '#aeb9cc';
const nightsDesc = async () => (await db.nights()).sort((a, b) => b.start - a.start);

function summary(n, clips) {
  const talk = clips.filter(c => c.kind === 'talk').length, maybe = clips.length - talk;
  const parts = [[talk, PINK, '寝言'], [maybe, BLUE, '未確定'], [n.noise, GRAY, '消した物音']];
  const sum = talk + maybe + n.noise, C = 2 * Math.PI * 45; let off = 0;
  const arcs = parts.map(([v, col]) => { const len = sum ? v / sum * C : 0; const s = v ? `<circle cx="52" cy="52" r="45" stroke="${col}" stroke-dasharray="${Math.max(len - (v < sum ? 2 : 0), 1)} ${C}" stroke-dashoffset="${-off}"/>` : ''; off += len; return s; }).join('');
  const end = n.end || n.seen, span = Math.max(end - n.start, 1), x = t => Math.max(0.5, Math.min(99.5, (t - n.start) / span * 100));
  return `<div class="sum"><div class="ring"><svg viewBox="0 0 104 104" aria-hidden="true"><circle cx="52" cy="52" r="45" stroke="#e8eef8"/>${arcs}</svg><div><b>${talk}</b>寝言</div></div>
  <ul class="leg">${parts.map(([v, c, l]) => `<li><i style="background:${c}"></i>${l}<b>${v}件</b></li>`).join('')}</ul></div>
  <div class="tl"><div class="bar" role="img" aria-label="録音された時刻">${[...clips].sort((a, b) => (a.kind === 'talk') - (b.kind === 'talk')).map(c => `<i style="left:${x(c.at)}%;background:${c.kind === 'talk' ? PINK : BLUE}"></i>`).join('')}</div><p><span>${hm(n.start)}</span><span>${hm(end)}</span></p></div>`;
}

async function drawHome() {
  const [n] = await nightsDesc();
  $('latest').innerHTML = n ? `<div class="card"><h2>${nightName(n)}の夜</h2><div style="height:12px"></div>${summary(n, await db.clipsOf(n.id))}<button class="more" id="openLatest">録音を聞く</button></div>` : '';
  if (n) $('openLatest').onclick = () => { current = n.id; tab = 'talk'; go('list'); };
}

function health(n) {
  const span = Math.max((n.end || n.seen) - n.start, 1), rate = Math.min(100, Math.round(n.recMs / span * 100));
  const hours = span / 36e5, hasBat = n.bat0 != null && n.bat1 != null, d = hasBat ? n.bat0 - n.bat1 : 0;
  const bat = hasBat ? `${n.bat0}% → ${n.bat1}%${d > 0 && hours > 0.5 ? `（1時間に約${(d / hours).toFixed(1)}%）` : ''}` : '未入力';
  return `<div class="card"><h2>録音の状態</h2><dl>
  <dt>録音できた時間</dt><dd class="${rate < 97 ? 'warn' : ''}">${dur(n.recMs)}（${rate}%）</dd>
  <dt>電池${n.plug ? '（充電あり）' : '（充電なし）'}</dt><dd>${bat}</dd>
  <dt>感度</dt><dd>${{ low: '低い', mid: '標準', high: '高い' }[n.sens]}</dd></dl>
  ${n.cut ? `<p class="sub warn">${hm(n.seen)}ごろ、アプリが途中で終了しました。</p>` : ''}
  ${n.stops.slice(0, 8).map(s => `<p class="sub">${hms(s.at)}　${s.why}</p>`).join('')}${n.stops.length > 8 ? `<p class="sub">ほか${n.stops.length - 8}件</p>` : ''}</div>`;
}

async function drawList() {
  const ns = await nightsDesc();
  if (!ns.length) { $('chips').innerHTML = ''; $('night').innerHTML = '<div class="card empty">まだ録音がありません。<br>「録音」の画面で「おやすみ」を押すと始まります。</div>'; return; }
  const n = ns.find(x => x.id === current) || ns[0]; current = n.id;
  $('chips').innerHTML = ns.map(x => `<button data-id="${x.id}" class="${x.id === n.id ? 'on' : ''}">${nightName(x)}</button>`).join('');
  const all = (await db.clipsOf(n.id)).sort((a, b) => a.at - b.at), clips = all.filter(c => c.kind === tab);
  const cnt = k => all.filter(c => c.kind === k).length;
  $('night').innerHTML = `<div class="card">${summary(n, all)}</div>
  <div class="seg"><button data-tab="talk" class="${tab === 'talk' ? 'on' : ''}">寝言 ${cnt('talk')}</button><button data-tab="maybe" class="${tab === 'maybe' ? 'on' : ''}">未確定 ${cnt('maybe')}</button></div>
  ${tab === 'maybe' && clips.length && cfg.days ? `<p class="sub">${cfg.days}日たつと自動で消えます。残したいものは「寝言にする」を押してください。</p>` : ''}
  ${all.length ? '<div id="asrBox" hidden></div>' : ''}
  ${clips.some(c => !c.noise) && (cfg.asr || clips.some(c => c.text)) ? '<p class="sub">文字は機械の推測です。声でない音にも言葉が付くことがあるので、再生して確かめてください。</p>' : ''}
  ${clips.map(c => `<div class="card clip ${c.kind}" data-c="${c.id}"><button class="pl" data-a="play" aria-label="${hms(c.at)}の録音を再生"><svg><use href="#play"/></svg></button>
  <div><div class="meta"><b>${hms(c.at)}</b><span>${c.noise ? '物音・' : ''}${Math.round(c.ms / 1000)}秒</span></div><div class="wave">${c.bars.map(b => `<i style="height:${b}%"></i>`).join('')}</div></div>
  <p class="text${c.text ? '' : ' none'}">${textHtml(c)}</p>
  <div class="act">${c.kind === 'maybe' ? '<button data-a="talk"><svg><use href="#check"/></svg>寝言にする</button>' : ''}<button data-a="del"><svg><use href="#trash"/></svg>${c.kind === 'talk' ? '寝言ではないので消す' : '消す'}</button></div></div>`).join('')
  || `<div class="card empty">${tab === 'talk' ? 'この夜の寝言はありません。' : '未確定の録音はありません。'}</div>`}
  ${health(n)}<button class="danger" id="delNight">この夜の記録をすべて消す</button>`;
  drawAsr();
}

/* ---------- 再生と操作 ---------- */
const player = new Audio(); let playing = null, url;
function stopAudio() {
  player.pause();
  const el = playing && document.querySelector(`[data-c="${playing}"]`);
  if (el) { el.classList.remove('playing'); el.querySelector('.pl use').setAttribute('href', '#play'); el.querySelectorAll('.wave .on').forEach(i => i.classList.remove('on')); }
  playing = null;
}
player.onended = stopAudio;
player.ontimeupdate = () => {
  const el = playing && document.querySelector(`[data-c="${playing}"]`); if (!el || !player.duration) return;
  el.querySelectorAll('.wave i').forEach((b, i) => b.classList.toggle('on', i / 36 < player.currentTime / player.duration));
};
async function play(id, el) {
  if (playing === id) return stopAudio();
  stopAudio(); playing = id;
  const wav = await db.audioOf(id); if (!wav || playing !== id) return;
  if (url) URL.revokeObjectURL(url);
  player.src = url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
  el.classList.add('playing'); el.querySelector('.pl use').setAttribute('href', '#pause');
  player.play().catch(() => { stopAudio(); toast('再生できませんでした。もう一度押してください'); });
}
let armed = 0;
$('night').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tab) { stopAudio(); tab = b.dataset.tab; return drawList(); }
  if (b.id === 'delNight') {
    if (Date.now() - armed > 5000) { armed = Date.now(); b.textContent = 'もう一度押すと消えます（元に戻せません）'; return; }
    armed = 0; stopAudio(); await db.delNight(current, (await db.clipsOf(current)).map(c => c.id)); current = null; toast('消しました'); return drawList();
  }
  if (b.dataset.a === 'asr') return setAsr(true);
  const el = b.closest('[data-c]'); if (!el) return;
  const id = el.dataset.c, a = b.dataset.a;
  if (a === 'play') return play(id, el);
  stopAudio();
  const c = (await db.clipsOf(current)).find(x => x.id === id);
  if (a === 'talk') { await db.putClip({ ...c, kind: 'talk', mine: true }); runAsr(); toast('寝言に移しました', async () => { await db.putClip(c); drawList(); }); }
  if (a === 'del') { const wav = await db.audioOf(id); await db.delClip(id); toast('消しました', async () => { await db.addClip(c, wav); drawList(); runAsr(); }); }
  drawList();
});
$('chips').addEventListener('click', e => { const id = e.target.dataset.id; if (id) { stopAudio(); current = +id; drawList(); } });

/* ---------- 設定・起動 ---------- */
const SENS_TEXT = { low: 'はっきりした寝言だけを録ります。無駄な録音は最も少なくなります。', mid: 'まずはこの設定でお試しください。', high: '小さなつぶやきも拾いますが、咳やいびきが「寝言」に混ざりやすくなります。' };
async function drawSet() {
  for (const k of ['sens', 'days', 'asrM']) $(k).querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === String(cfg[k])));
  $('asr').checked = cfg.asr; $('asrText').textContent = ASR_TEXT[cfg.asrM]; $('sensText').textContent = SENS_TEXT[cfg.sens]; $('keep').checked = cfg.keep;
  const e = await navigator.storage?.estimate?.().catch(() => null);
  $('usage').textContent = e?.usage ? `使用量：約${Math.round(e.usage / 1e6)}MB（アプリ本体を含む）` : '';
}
$('sens').onclick = e => { if (e.target.dataset.v) { cfg.sens = e.target.dataset.v; save(); drawSet(); } };
$('days').onclick = e => { if (e.target.dataset.v) { cfg.days = +e.target.dataset.v; save(); drawSet(); } };
$('keep').onchange = e => { cfg.keep = e.target.checked; save(); };
$('asr').onchange = e => setAsr(e.target.checked);
$('plug').checked = cfg.plug; $('plug').onchange = e => { cfg.plug = e.target.checked; save(); };

function go(t) {
  stopAudio();
  for (const v of ['home', 'list', 'set']) $(`v-${v}`).hidden = v !== t;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  scrollTo(0, 0);
  if (t === 'list') runAsr();
  return { home: drawHome, list: drawList, set: drawSet }[t]();
}
$('tabs').onclick = e => { const b = e.target.closest('button'); if (b) go(b.dataset.t); };
$('start').onclick = start;

let batt = null;
navigator.getBattery?.().then(b => { batt = b; $('bat0').value = Math.round(b.level * 100); }).catch(() => {});
(async () => {
  for (const n of await db.nights()) if (!n.end) { n.end = n.seen; n.cut = true; await db.putNight(n); } // 途中で落ちた夜
  if (cfg.days) for (const c of await db.allClips()) if (c.kind === 'maybe' && Date.now() - c.at > cfg.days * 864e5) await db.delClip(c.id);
  // 文字起こしの準備中に2回続けて落ちたら、開くたびに落ちるのを防ぐため、軽くするか切る
  if (+(localStorage.negotoAsrTry || 0) >= 2) {
    tries(0);
    if (cfg.asrM === 'small') { cfg.asrM = 'base'; toast('文字起こしの途中でアプリが止まったため、精度を「標準」に戻しました'); }
    else { cfg.asr = false; toast('文字起こしの途中でアプリが止まったため、文字起こしを切りました。設定から戻せます'); }
    save();
  }
  await go('home');
  runAsr();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
  loadVad().catch(console.error); // 先に読み込んでおき、すぐ始められるようにする
})();
