// 音声認識の前後の処理。モデルに依存しないので、単体でテストできる

// encodeClip が作るWAV（16kHz・16bit・モノラル、ヘッダー44バイト）→ -1〜1 の値
export const wavToFloat = wav => Float32Array.from(new Int16Array(wav, 44), v => v / 32768);

// Whisper が、声のない録音に対して出しがちな決まり文句。これだけのときは聞き取れなかったものとして扱う
const GHOST = /^(ご(視聴|清聴)(いただき)?(、)?(誠に)?ありがとうございま(した|す)|(チャンネル|高評価).*(登録|お願い).*|最後までご(視聴|覧).*|字幕|字幕(by|提供|視聴|制作).{0,12}|by\s?H\.)$/;

export function cleanText(s) {
  let t = s.replace(/[（(\[【♪][^）)\]】♪]*[）)\]】♪]/g, '').replace(/\s+/g, ' ').trim();
  t = t.replace(/(.{1,20}?)\1{3,}/g, '$1$1$1…'); // 同じ言葉を延々と繰り返す誤りを縮める
  const parts = t.split(/[。.!！?？\s]+/).filter(Boolean);
  if (!parts.length || parts.every(p => GHOST.test(p) || !/[\p{L}\p{N}]/u.test(p))) return '';
  return t;
}
