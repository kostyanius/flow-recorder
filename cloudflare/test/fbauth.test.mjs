import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyFirebase, looksJwt, _resetKeys } from '../src/fbauth.js';

const b64u = (b) => Buffer.from(b).toString('base64url');
const NOW = Date.parse('2026-12-28T15:00:00Z');

async function setup() {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const sign = async (pay, head = { alg: 'RS256', kid: 'k1', typ: 'JWT' }) => {
    const h = b64u(JSON.stringify(head)), p = b64u(JSON.stringify(pay));
    const s = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(h + '.' + p));
    return h + '.' + p + '.' + b64u(new Uint8Array(s));
  };
  let calls = 0;
  const fetchFn = async () => { calls++; return { ok: true, json: async () => ({ keys: [jwk] }) }; };
  return { sign, fetchFn, calls: () => calls };
}
const good = (over = {}) => ({ aud: 'myterminal-82be5', iss: 'https://securetoken.google.com/myterminal-82be5', sub: 'u1',
  email: 'Me@Example.com', email_verified: true, iat: NOW / 1000 - 60, exp: NOW / 1000 + 3000, ...over });

test('a valid Firebase ID token passes, the keys are fetched once', async () => {
  _resetKeys();
  const { sign, fetchFn, calls } = await setup();
  const tok = await sign(good());
  assert.ok(looksJwt(tok)); assert.ok(!looksJwt('plain-shared-token'));
  assert.deepEqual(await verifyFirebase(tok, {}, fetchFn, NOW), { uid: 'u1', email: 'me@example.com' });
  await verifyFirebase(tok, {}, fetchFn, NOW);
  assert.equal(calls(), 1);
});

test('refused: expired, another project, a forged signature, an email not on the list', async () => {
  _resetKeys();
  const { sign, fetchFn } = await setup();
  await assert.rejects(verifyFirebase(await sign(good({ exp: NOW / 1000 - 1 })), {}, fetchFn, NOW), /expired/);
  await assert.rejects(verifyFirebase(await sign(good({ aud: 'other' })), {}, fetchFn, NOW), /another project/);
  const tok = await sign(good()), parts = tok.split('.');
  const forged = parts[0] + '.' + b64u(JSON.stringify(good({ sub: 'evil' }))) + '.' + parts[2];
  await assert.rejects(verifyFirebase(forged, {}, fetchFn, NOW), /bad signature/);
  await assert.rejects(verifyFirebase(tok, { ALLOW_EMAILS: 'friend@example.com' }, fetchFn, NOW), /not allowed/);
  assert.equal((await verifyFirebase(tok, { ALLOW_EMAILS: 'friend@example.com, me@example.com' }, fetchFn, NOW)).uid, 'u1');
});
