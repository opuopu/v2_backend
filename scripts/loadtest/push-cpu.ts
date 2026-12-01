// How much CPU one Web Push costs (payload encryption and VAPID signing), without the network.
import webpush from 'web-push';
import { createECDH, randomBytes } from 'crypto';
const v = webpush.generateVAPIDKeys();
const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
const sub = { endpoint: 'https://push.example.test/abc', keys: { p256dh: ecdh.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
const payload = JSON.stringify({ title: 'Load test', body: 'x'.repeat(100), url: '/my-work' });
const N = 2000;
let t = performance.now();
for (let i = 0; i < N; i++) webpush.generateRequestDetails(sub, payload, { vapidDetails: { subject: 'mailto:a@b.test', publicKey: v.publicKey, privateKey: v.privateKey }, TTL: 60 });
const full = (performance.now() - t) / N;
t = performance.now();
for (let i = 0; i < N; i++) webpush.encrypt(sub.keys.p256dh, sub.keys.auth, payload, 'aes128gcm');
const enc = (performance.now() - t) / N;
t = performance.now();
for (let i = 0; i < N; i++) webpush.getVapidHeaders('https://push.example.test', 'mailto:a@b.test', v.publicKey, v.privateKey, 'aes128gcm');
const vap = (performance.now() - t) / N;
console.log(`per push: full ${full.toFixed(3)} ms, encrypt ${enc.toFixed(3)} ms, vapid ${vap.toFixed(3)} ms`);
