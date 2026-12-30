// Silero VAD（人の声らしさを 0〜1 で返す）。16kHz・512サンプル（32ms）ごとに使う
export async function createVad(ort, model) {
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  let state, ctx;
  const reset = () => {
    state = new ort.Tensor('float32', new Float32Array(256), [2, 1, 128]);
    ctx = new Float32Array(64);
  };
  reset();
  return {
    reset,
    async prob(frame) {
      const x = new Float32Array(576);
      x.set(ctx); x.set(frame, 64);
      const out = await session.run({ input: new ort.Tensor('float32', x, [1, 576]), state, sr });
      state = out.stateN;
      ctx = x.slice(-64);
      return out.output.data[0];
    },
  };
}
