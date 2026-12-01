// Live AI judge test: one "find this exact tree" challenge, one player per evidence photo.
//   HOST_SETUP_SECRET=... node scripts/judge-test.ts <apiBase> <referenceUrl|reference.jpg> <label=photo.jpg> ...
// A local reference file is uploaded with PUT /api/references first.
// Prints each verdict (valid / quality / score / reason). Costs one model call per photo.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const [base, referenceArg, ...cases] = process.argv.slice(2);
const SECRET = process.env.HOST_SETUP_SECRET;
if (!base || !referenceArg || !cases.length || !SECRET) {
  console.error('usage: HOST_SETUP_SECRET=... node scripts/judge-test.ts <apiBase> <referenceUrl> <label=photo.jpg> ...');
  process.exit(2);
}
const api = base.replace(/\/+$/, '') + '/api';

async function call(method: string, path: string, token: string, body?: unknown) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(api + path, { method, headers, body: payload });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} ${res.status}: ${data.error}`);
  return data;
}

let referenceImage = referenceArg;
if (!/^https:\/\//.test(referenceArg)) {
  const res = await fetch(`${api}/references`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'image/jpeg' },
    body: readFileSync(referenceArg),
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`upload reference ${res.status}: ${data.error}`);
  referenceImage = data.url;
  console.log(`reference uploaded: ${referenceImage}`);
}

const challenge = {
  id: 'tree',
  title: 'Find the Christmas tree',
  description: 'Find this exact Christmas tree and take a photo of it.',
  type: 'photo',
  judging: 'ai',
  referenceImage,
  maxPoints: 100,
};

const { code, hostToken } = await call('POST', '/games', SECRET, { durationSeconds: 300, challenges: [challenge] });
const g = `/games/${code}`;
const players: { label: string; file: string; token: string }[] = [];
for (const c of cases) {
  const [label, file] = c.includes('=') ? c.split('=') : [basename(c), c];
  const { playerToken } = await call('POST', `${g}/join`, 'none', { nickname: label.slice(0, 24) });
  players.push({ label, file, token: playerToken });
}
await call('POST', `${g}/start`, hostToken);
await new Promise((r) => setTimeout(r, 3_500));

for (const p of players) {
  const form = new FormData();
  form.set('challengeId', 'tree');
  form.set('requestId', crypto.randomUUID());
  form.set('photo', new Blob([readFileSync(p.file)], { type: 'image/jpeg' }), 'photo.jpg');
  const r = await call('POST', `${g}/submissions`, p.token, form);
  console.log(`submitted ${p.label}: ${r.status}`);
}

const deadline = Date.now() + 120_000;
let subs: any[] = [];
while (Date.now() < deadline) {
  subs = (await call('GET', `${g}/submissions`, hostToken)).submissions;
  if (subs.every((s) => s.status !== 'pending')) break;
  await new Promise((r) => setTimeout(r, 2_000));
}
console.log(`\nroom ${code}`);
const { challenges } = await call('GET', `${g}/challenges`, hostToken);
console.log('\nAI judging brief:', JSON.stringify(challenges[0].referenceProfile, null, 2));
console.log('');
for (const s of subs) {
  console.log(`${s.nickname.padEnd(14)} ${s.status.padEnd(8)} quality=${String(s.quality).padEnd(4)} score=${String(s.score).padEnd(4)} same=${s.ai?.sameSubject} ${s.reason}`);
  if (s.ai) console.log(`   matched: ${s.ai.matchingFeatures.join('; ')}\n   conflicts: ${s.ai.conflictingFeatures.join('; ') || 'none'}`);
}
await call('POST', `${g}/end`, hostToken).catch(() => {});
