// Firebase ID tokens (the app's Google sign-in) instead of one shared token built into the app: the worker checks
// Google's signature, the project, the times and who it is. A stolen ID token lives an hour; nothing to steal in the APK.
//   FB_PROJECT    the Firebase project (default: MyTerminal's)
//   ALLOW_EMAILS  comma separated, who may read (wrangler secret put ALLOW_EMAILS); empty: anyone signed in to the app
const JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const DEF_PROJECT = 'myterminal-82be5';
let cache = { at: 0, keys: null };

const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const jsonOf = (s) => JSON.parse(new TextDecoder().decode(b64u(s)));
export const looksJwt = (t) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(t || '');

async function keys(fetchFn, now) {
  if (cache.keys && now - cache.at < 3600e3) return cache.keys;
  const r = await fetchFn(JWKS);
  if (!r.ok) throw new Error('google keys: HTTP ' + r.status);
  cache = { at: now, keys: (await r.json()).keys || [] };
  return cache.keys;
}

// -> { uid, email } or throws with the reason
export async function verifyFirebase(tok, env = {}, fetchFn = fetch, now = Date.now()) {
  const [h, p, s] = String(tok).split('.');
  const head = jsonOf(h), pay = jsonOf(p);
  if (head.alg !== 'RS256' || !head.kid) throw new Error('not a Firebase token');
  const project = env.FB_PROJECT || DEF_PROJECT, sec = now / 1000;
  if (pay.aud !== project || pay.iss !== 'https://securetoken.google.com/' + project) throw new Error('another project');
  if (!(pay.exp > sec)) throw new Error('expired');
  if (!(pay.iat <= sec + 300) || !pay.sub) throw new Error('bad times / no user');
  let key = (await keys(fetchFn, now)).find((k) => k.kid === head.kid);
  if (!key) { cache.at = 0; key = (await keys(fetchFn, now)).find((k) => k.kid === head.kid); }   // Google rotated them
  if (!key) throw new Error('unknown key');
  const ck = await crypto.subtle.importKey('jwk', key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', ck, b64u(s), new TextEncoder().encode(h + '.' + p));
  if (!ok) throw new Error('bad signature');
  const allow = String(env.ALLOW_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  const email = String(pay.email || '').toLowerCase();
  if (allow.length && !(email && pay.email_verified !== false && allow.includes(email))) throw new Error('this account is not allowed');
  return { uid: pay.sub, email };
}
export function _resetKeys() { cache = { at: 0, keys: null }; }
