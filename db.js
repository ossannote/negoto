// 端末内（IndexedDB）だけに保存する
let dbp;
const open = () => dbp ??= new Promise((ok, ng) => {
  const r = indexedDB.open('negoto', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('nights', { keyPath: 'id' });
    r.result.createObjectStore('clips', { keyPath: 'id' }).createIndex('night', 'night');
    r.result.createObjectStore('audio');
  };
  r.onsuccess = () => ok(r.result); r.onerror = () => { dbp = null; ng(r.error); };
});
const tx = async (stores, mode, fn) => {
  const t = (await open()).transaction(stores, mode);
  const req = fn(...stores.map(s => t.objectStore(s)));
  return new Promise((ok, ng) => { t.oncomplete = () => ok(req?.result); t.onerror = t.onabort = () => ng(t.error); });
};
export const nights = () => tx(['nights'], 'readonly', s => s.getAll());
export const putNight = n => tx(['nights'], 'readwrite', s => s.put(n));
export const clipsOf = id => tx(['clips'], 'readonly', s => s.index('night').getAll(id));
export const allClips = () => tx(['clips'], 'readonly', s => s.getAll());
export const putClip = c => tx(['clips'], 'readwrite', s => s.put(c));
// 文字起こしの結果だけを書き足す。待つ間に消された録音は復活させない
export const setText = (id, text, by) => tx(['clips'], 'readwrite', s => { s.get(id).onsuccess = e => { const c = e.target.result; if (c) s.put({ ...c, text, by }); }; });
export const addClip = (c, wav) => tx(['clips', 'audio'], 'readwrite', (s, a) => { a.put(wav, c.id); return s.put(c); });
export const audioOf = id => tx(['audio'], 'readonly', s => s.get(id));
export const delClip = id => tx(['clips', 'audio'], 'readwrite', (s, a) => { a.delete(id); return s.delete(id); });
export const delNight = (id, clipIds) => tx(['nights', 'clips', 'audio'], 'readwrite', (n, c, a) => {
  clipIds.forEach(k => { c.delete(k); a.delete(k); }); return n.delete(id);
});
