// 音声認識（Whisper）。画面が固まらないよう、別スレッドで動かす。録音は端末の外へ出さない
import { cleanText, wavToFloat } from './asr-text.js';
const MODEL = 'onnx-community/whisper-base', REV = '27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c';
let pipeP;
const load = () => pipeP ??= (async () => {
  const ort = await import('./vendor/ort.wasm.bundle.min.mjs');
  // transformers.js より先に決めておき、外部のCDNではなく同梱のファイルを使わせる
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: new URL('./vendor/ort-wasm-simd-threaded.wasm', import.meta.url).href };
  const { pipeline } = await import('./vendor/transformers.web.min.js');
  const files = {};
  return pipeline('automatic-speech-recognition', MODEL, {
    revision: REV, device: 'wasm', dtype: 'q8',
    progress_callback: p => {
      if (p.status !== 'progress' || !p.total) return;
      files[p.file] = [p.loaded, p.total];
      const v = Object.values(files);
      postMessage({ mb: v.reduce((s, x) => s + x[0], 0) / 1e6 });
    },
  });
})();
onmessage = async ({ data: { id, wav } }) => {
  let pipe;
  try { pipe = await load(); } catch (e) { return postMessage({ id, fatal: true, error: e.message }); }
  try {
    postMessage({ ready: true });
    const r = await pipe(wavToFloat(wav), { language: 'japanese', task: 'transcribe', chunk_length_s: 30, stride_length_s: 3, max_new_tokens: 160 });
    postMessage({ id, text: cleanText(r.text) });
  } catch (e) { postMessage({ id, error: e.message }); }
};
