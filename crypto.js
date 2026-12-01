// AES-256-GCM using the built-in Web Crypto API.
const enc = new TextEncoder(), dec = new TextDecoder();

export const toB64 = bytes => {
  const a = new Uint8Array(bytes);
  let s = '';
  // Chunked: spreading a whole photo into one call would overflow the stack.
  for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const fromB64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
export const randomId = (n = 24) => toB64(crypto.getRandomValues(new Uint8Array(n)));
export const sha256Hex = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))]
  .map(b => b.toString(16).padStart(2, '0')).join('');

const importKey = key => crypto.subtle.importKey('raw', fromB64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
// Binds each message to its space, room and sender, so the server cannot move or relabel it.
const context = (space, channel, from) => enc.encode(JSON.stringify([space, channel, from]));

export async function encrypt(key, space, channel, from, content) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = enc.encode(JSON.stringify({ id: randomId(12), at: Date.now(), ...content }));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: context(space, channel, from) }, await importKey(key), payload);
  return { iv: toB64(iv), data: toB64(data) };
}

export async function decrypt(key, space, channel, from, { iv, data }) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(iv), additionalData: context(space, channel, from) }, await importKey(key), fromB64(data));
  return JSON.parse(dec.decode(plain));
}
