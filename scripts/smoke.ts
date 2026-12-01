// End-to-end smoke test of the API contract. Run against `wrangler dev` with
// AI_MODE=fake and HOST_SETUP_SECRET=dev-secret:  node scripts/smoke.ts [baseUrl]
const BASE = (process.argv[2] ?? 'http://127.0.0.1:8787') + '/api';
const SECRET = process.env.HOST_SETUP_SECRET ?? 'dev-secret';

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + JSON.stringify(detail)}`);
  if (!ok) failures++;
}

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, { method, headers: h, body: payload });
  const type = res.headers.get('Content-Type') ?? '';
  const data = type.includes('json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, data: data as any, headers: res.headers };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rid = () => crypto.randomUUID();

const challenges = [
  { id: 'trivia', title: 'Reindeer trivia', description: 'Name Rudolph', type: 'text', judging: 'exact', expectedAnswer: 'rudolph|rudolf', maxPoints: 100 },
  { id: 'rudolph', title: 'Find Rudolph', description: 'Photograph it', type: 'photo', judging: 'ai', referenceImage: 'https://example.com/r.jpg', rubric: 'secret rubric', maxPoints: 100 },
  { id: 'dance', title: 'Christmas dance', description: 'Final pose', type: 'photo', judging: 'manual', maxPoints: 100 },
  { id: 'hat', title: 'Wear a hat', description: 'Honestly', type: 'confirm', judging: 'honour', maxPoints: 50 },
];

// 1x1 JPEG
const JPEG = Uint8Array.from(atob('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=='), (c) => c.charCodeAt(0));
function photoForm(challengeId: string, requestId: string) {
  const f = new FormData();
  f.set('challengeId', challengeId);
  f.set('requestId', requestId);
  f.set('photo', new Blob([JPEG], { type: 'image/jpeg' }), 'p.jpg');
  return f;
}
function textForm(challengeId: string, requestId: string, answer?: string) {
  const f = new FormData();
  f.set('challengeId', challengeId);
  f.set('requestId', requestId);
  if (answer !== undefined) f.set('answer', answer);
  return f;
}

// --- create
let r = await call('POST', '/games', 'wrong', { durationSeconds: 120, challenges });
check('create with wrong secret is 401', r.status === 401, r);
r = await call('POST', '/games', SECRET, { durationSeconds: 120, challenges: [{ id: 'x', type: 'photo', judging: 'exact', title: 't' }] });
check('invalid challenge config is 400', r.status === 400, r);
r = await call('POST', '/games', SECRET, { durationSeconds: 120, challenges });
check('create game', r.status === 200 && r.data.code && r.data.hostToken, r);
const { code, hostToken } = r.data;
const g = `/games/${code}`;
const other = (await call('POST', '/games', SECRET, { durationSeconds: 120, challenges })).data;

// --- CORS
const pre = await fetch(BASE + g + '/state', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'GET' } });
check('CORS preflight for dev origin', pre.status === 204 && pre.headers.get('Access-Control-Allow-Origin') === 'http://localhost:5173');
const evil = await fetch(BASE + g + '/state', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
check('CORS refuses unknown origin', evil.headers.get('Access-Control-Allow-Origin') === null);

// --- join
r = await call('POST', `${g}/join`, undefined, { nickname: '  Holly  ' });
check('join player A', r.status === 200, r);
const a = r.data;
r = await call('POST', `${g}/join`, undefined, { nickname: 'holly' });
check('duplicate nickname is 409', r.status === 409, r);
r = await call('POST', `${g}/join`, undefined, { nickname: 'Ivy' });
const b = r.data;
r = await call('POST', `/games/${code.toLowerCase()}/join`, undefined, { nickname: 'Noel' });
check('lowercase room code works', r.status === 200, r);

// --- lobby state
r = await call('GET', `${g}/state`, a.playerToken);
check('player lobby state', r.data.status === 'lobby' && r.data.players.length === 3 && r.data.challenges.length === 0 && r.data.role === 'player', r.data);
r = await call('GET', `${g}/state`, hostToken);
check('host sees challenges without private fields', r.data.challenges.length === 4 && !('rubric' in r.data.challenges[1]) && !('expectedAnswer' in r.data.challenges[0]), r.data.challenges);
r = await call('GET', `${g}/state`, other.hostToken);
check('other room host token rejected', r.status === 401, r);
r = await call('POST', `${g}/start`, a.playerToken);
check('player cannot start', r.status === 403, r);
r = await call('GET', `${g}/leaderboard`, a.playerToken);
check('player leaderboard hidden before reveal', r.status === 403, r);
r = await call('POST', `${g}/submissions`, a.playerToken, textForm('trivia', rid(), 'rudolph'));
check('submit in lobby rejected', r.status === 409, r);

// --- start
r = await call('POST', `${g}/start`, hostToken);
check('host starts', r.status === 200 && r.data.status === 'running' && r.data.endAt - r.data.startAt === 120_000, r.data);
r = await call('POST', `${g}/submissions`, a.playerToken, textForm('trivia', rid(), 'rudolph'));
check('submit before startAt (3s delay) rejected', r.status === 409, r);
r = await call('POST', `${g}/join`, undefined, { nickname: 'Late' });
check('join after start rejected', r.status === 409, r);
await sleep(3_200);

// --- submissions
r = await call('POST', `${g}/submissions`, a.playerToken, textForm('trivia', rid(), '  Rudolf! '));
check('exact answer scored', r.data.status === 'scored', r);
r = await call('POST', `${g}/submissions`, b.playerToken, textForm('trivia', rid(), 'blitzen'));
check('wrong exact answer scored (zero)', r.data.status === 'scored', r);

const req1 = rid();
const [p1, p2] = await Promise.all([
  call('POST', `${g}/submissions`, a.playerToken, photoForm('rudolph', req1)),
  call('POST', `${g}/submissions`, a.playerToken, photoForm('rudolph', req1)),
]);
check('concurrent duplicate requestId returns same submission', p1.status === 200 && p2.status === 200 && p1.data.id === p2.data.id, [p1, p2]);
r = await call('POST', `${g}/submissions`, a.playerToken, photoForm('rudolph', req1));
check('retry with same requestId is idempotent', r.data.id === p1.data.id, r);
r = await call('POST', `${g}/submissions`, a.playerToken, photoForm('rudolph', rid()));
check('second attempt on same challenge is 409', r.status === 409, r);
r = await call('POST', `${g}/submissions`, b.playerToken, photoForm('dance', rid()));
check('manual challenge goes to review', r.data.status === 'review', r);
const danceId = r.data.id;
r = await call('POST', `${g}/submissions`, b.playerToken, textForm('hat', rid()));
check('honour confirm scored', r.data.status === 'scored', r);
const f = new FormData();
f.set('challengeId', 'rudolph');
f.set('requestId', rid());
f.set('photo', new Blob(['not an image'], { type: 'text/plain' }), 'x.txt');
r = await call('POST', `${g}/submissions`, b.playerToken, f);
check('non-image upload rejected', r.status === 415, r);
r = await call('POST', `${g}/submissions`, b.playerToken, photoForm('nope', rid()));
check('unknown challenge 404', r.status === 404, r);

r = await call('GET', `${g}/state`, a.playerToken);
check('player state lists own submissions', r.data.mySubmissions.length === 2, r.data.mySubmissions);

await sleep(1_500);
r = await call('GET', `${g}/submissions`, hostToken);
const ai = r.data.submissions.find((s: any) => s.challengeId === 'rudolph');
check('fake AI judged photo without blocking', ai?.status === 'scored' && ai.quality === 60 && ai.score > 60, ai);
const photo = await call('GET', `${g}/submissions/${ai.id}/photo`, hostToken);
check('host can fetch photo', photo.status === 200 && photo.data.byteLength === JPEG.length, photo.status);
r = await call('GET', `${g}/submissions/${ai.id}/photo`, a.playerToken);
check('player cannot fetch photo', r.status === 403, r);

// --- end, late submission, reveal
r = await call('POST', `${g}/end`, hostToken);
check('host ends early, status judging', r.data.status === 'judging', r.data);
r = await call('POST', `${g}/submissions`, a.playerToken, textForm('hat', rid()));
check('late submission rejected', r.status === 409, r);
r = await call('POST', `${g}/reveal`, hostToken, {});
check('reveal blocked while review outstanding', r.status === 409, r);
r = await call('GET', `${g}/leaderboard`, hostToken);
check('host leaderboard preview reports review count', r.data.reviewCount === 1, r.data);
r = await call('PATCH', `${g}/submissions/${danceId}`, hostToken, { score: 90 });
check('host overrides manual score', r.data.status === 'scored' && r.data.score === 90 && r.data.overridden, r.data);
r = await call('POST', `${g}/reveal`, hostToken, {});
check('reveal succeeds', r.data.status === 'revealed', r);
r = await call('PATCH', `${g}/submissions/${danceId}`, hostToken, { score: 10 });
check('scores frozen after reveal', r.status === 409, r);
r = await call('GET', `${g}/leaderboard`, a.playerToken);
const rows = r.data.rows;
check('player sees leaderboard after reveal', r.status === 200 && rows.length === 3, r.data);
check('ranking: Holly 180, Ivy 140, Noel 0', rows.map((x: any) => x.nickname + x.score).join() === 'Holly180,Ivy140,Noel0', rows);
console.log(rows);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
