// Live AI judge test: one "find this exact thing" challenge, one player per evidence photo,
// optionally repeated per model to compare accuracy and speed.
//   HOST_SETUP_SECRET=... node scripts/judge-test.ts <apiBase> <referenceUrl|reference.jpg> [--models a,b] <label=photo.jpg> ...
// A local reference file is uploaded with PUT /api/references first.
// Costs one brief plus one judgement per photo, per model.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const args = process.argv.slice(2);
let models: (string | undefined)[] = [undefined];
const mi = args.indexOf('--models');
if (mi >= 0) {
  models = args[mi + 1].split(',').filter(Boolean);
  args.splice(mi, 2);
}
const [base, referenceArg, ...cases] = args;
const SECRET = process.env.HOST_SETUP_SECRET;
if (!base || !referenceArg || !cases.length || !SECRET) {
  console.error('usage: HOST_SETUP_SECRET=... node scripts/judge-test.ts <apiBase> <reference> [--models a,b] <label=photo.jpg> ...');
  process.exit(2);
}
const api = base.replace(/\/+$/, '') + '/api';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
if (!/^https?:\/\//.test(referenceArg)) {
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
  id: 'target',
  title: 'Find the Christmas tree',
  description: 'Find this exact Christmas tree and take a photo of it.',
  type: 'photo',
  judging: 'ai',
  referenceImage,
  maxPoints: 100,
};

const evidence = cases.map((c) => {
  const [label, file] = c.includes('=') ? c.split('=') : [basename(c), c];
  return { label, bytes: readFileSync(file) };
});

async function runModel(model: string | undefined) {
  const { code, hostToken } = await call('POST', '/games', SECRET!, {
    durationSeconds: 300,
    challenges: [challenge],
    ...(model ? { aiModel: model } : {}),
  });
  const g = `/games/${code}`;
  const players = [];
  for (const e of evidence) {
    const { playerToken } = await call('POST', `${g}/join`, 'none', { nickname: e.label.slice(0, 24) });
    players.push({ ...e, token: playerToken });
  }
  await call('POST', `${g}/start`, hostToken);
  // Wait for the brief (written at start) so judgement timings exclude it.
  const briefStart = Date.now();
  let profile: any = null;
  while (!profile && Date.now() - briefStart < 90_000) {
    await sleep(300);
    profile = (await call('GET', `${g}/challenges`, hostToken)).challenges[0].referenceProfile;
  }
  await sleep(Math.max(0, 3_200 - (Date.now() - briefStart)));

  const sentAt = new Map<string, number>();
  await Promise.all(
    players.map(async (p) => {
      const form = new FormData();
      form.set('challengeId', 'target');
      form.set('requestId', crypto.randomUUID());
      form.set('photo', new Blob([p.bytes], { type: 'image/jpeg' }), 'photo.jpg');
      sentAt.set(p.label, Date.now());
      await call('POST', `${g}/submissions`, p.token, form);
    }),
  );
  const doneAt = new Map<string, number>();
  let subs: any[] = [];
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    subs = (await call('GET', `${g}/submissions`, hostToken)).submissions;
    for (const s of subs) if (s.status !== 'pending' && !doneAt.has(s.nickname)) doneAt.set(s.nickname, Date.now());
    if (subs.every((s) => s.status !== 'pending')) break;
    await sleep(250);
  }
  await call('POST', `${g}/end`, hostToken).catch(() => {});
  return { model: model ?? '(Worker default)', code, profile, subs, sentAt, doneAt };
}

const results = await Promise.all(models.map(runModel));
for (const r of results) {
  console.log(`\n=== ${r.model}  (room ${r.code})`);
  console.log(`brief written in ${r.profile?.generationMs ?? '?'} ms:`, JSON.stringify(r.profile, null, 2));
  for (const s of r.subs) {
    const wall = (r.doneAt.get(s.nickname) ?? NaN) - (r.sentAt.get(s.nickname) ?? NaN);
    const verdict = s.status === 'scored' ? (s.ai?.sameSubject ? 'SAME' : 'DIFFERENT') : s.status.toUpperCase();
    console.log(
      `${s.nickname.padEnd(16)} ${verdict.padEnd(9)} q=${String(s.quality).padEnd(3)} judge=${String(s.ai?.judgeMs ?? '?').padStart(5)}ms wall=${String(wall).padStart(5)}ms  ${s.reason}`,
    );
    if (s.ai?.conflictingFeatures?.length) console.log(`${' '.repeat(18)}conflicts: ${s.ai.conflictingFeatures.join('; ')}`);
  }
}
