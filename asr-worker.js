// 音声認識（Whisper）。画面が固まらないよう、別スレッドで動かす。録音は端末の外へ出さない
import { cleanText, wavToFloat } from './asr-text.js';
const MODELS = {
  base: ['onnx-community/whisper-base', '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c'],
  small: ['onnx-community/whisper-small', '36050c46d777d46dc4b5f43f6d90574fc38f8732'],
};
let pipeP;
const load = model => pipeP ??= (async () => {
  const ort = await import('./vendor/ort.wasm.bundle.min.mjs');
  // transformers.js より先に決めておき、外部のCDNではなく同梱のファイルを使わせる
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: new URL('./vendor/ort-wasm-simd-threaded.wasm', import.meta.url).href };
  const { pipeline } = await import('./vendor/transformers.web.min.js');
  const files = {}, [name, revision] = MODELS[model];
  const pipe = await pipeline('automatic-speech-recognition', name, {
    revision, device: 'wasm', dtype: 'q8',
    progress_callback: p => {
      if (p.status !== 'progress' || !p.total) return;
      files[p.file] = [p.loaded, p.total];
      const v = Object.values(files);
      postMessage({ mb: v.reduce((s, x) => s + x[0], 0) / 1e6 });
    },
  });
  // 使わなくなった方のモデルを端末から消して、容量を空ける
  try {
    const c = await caches.open('transformers-cache');
    for (const k of await c.keys()) if (!k.url.includes(`/${name}/`)) await c.delete(k);
  } catch (e) { console.warn(e); }
  return pipe;
})();
onmessage = async ({ data: { id, wav, model } }) => {
  let pipe;
  try { pipe = await load(model); } catch (e) { return postMessage({ id, fatal: true, error: e.message }); }
  try {
    postMessage({ ready: true });
    const r = await pipe(wavToFloat(wav), { language: 'japanese', task: 'transcribe', chunk_length_s: 30, stride_length_s: 3, max_new_tokens: 160 });
    postMessage({ id, text: cleanText(r.text) });
  } catch (e) { postMessage({ id, error: e.message }); }
};
