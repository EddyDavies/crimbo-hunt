import type { Env } from './env';
import { IMAGE_MIME, MAX_REFERENCE_BYTES } from './judge';
import { HttpError, bearer, errorResponse, json, normalizeCode, randomRoomCode, safeEqual } from './util';

export { GameRoom } from './room';
export { Relay } from './relay';

// Local dev servers on loopback or a private LAN (phones testing against a laptop).
const DEV_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d+)?$/;

function allowedOrigin(origin: string | null, env: Env): string | null {
  if (!origin) return null;
  const list = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (list.includes(origin) || DEV_ORIGIN.test(origin)) return origin;
  return null;
}

function withCors(res: Response, origin: string | null): Response {
  if (!origin) return res;
  const out = new Response(res.body, res);
  out.headers.set('Access-Control-Allow-Origin', origin);
  out.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
  out.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  out.headers.set('Access-Control-Max-Age', '600');
  out.headers.append('Vary', 'Origin');
  return out;
}

function requireSetupSecret(req: Request, env: Env) {
  const secret = bearer(req);
  if (!env.HOST_SETUP_SECRET) throw new HttpError(500, 'HOST_SETUP_SECRET is not configured');
  if (!secret || !safeEqual(secret, env.HOST_SETUP_SECRET)) throw new HttpError(401, 'Invalid setup secret');
}

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

/** PUT /api/references: host uploads a reference photo; returns its public URL. */
async function uploadReference(req: Request, env: Env): Promise<Response> {
  requireSetupSecret(req, env);
  const mime = (req.headers.get('Content-Type') ?? '').split(';')[0].trim();
  if (!IMAGE_MIME.includes(mime)) throw new HttpError(415, 'Reference must be JPEG, PNG, WebP or GIF');
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength === 0) throw new HttpError(400, 'Empty body');
  if (bytes.byteLength > MAX_REFERENCE_BYTES) throw new HttpError(413, 'Reference image is larger than 4 MB');
  const name = `${crypto.randomUUID()}.${EXT[mime]}`;
  await env.PHOTOS.put(`refs/${name}`, bytes, { httpMetadata: { contentType: mime } });
  return json({ url: `${new URL(req.url).origin}/api/references/${name}` });
}

/** GET /api/references/:name: public, so players can see what to look for. */
async function getReference(name: string, env: Env): Promise<Response> {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new HttpError(404, 'Not found');
  const obj = await env.PHOTOS.get(`refs/${name}`);
  if (!obj) throw new HttpError(404, 'Not found');
  return new Response(obj.body, {
    headers: {
      'Content-Type': obj.httpMetadata?.contentType ?? 'image/jpeg',
      'Cache-Control': 'public, max-age=86400, immutable',
    },
  });
}

/** GET /api/turn: short-lived Cloudflare TURN credentials so phones behind NAT can reach the host's browser. */
async function turnServers(env: Env): Promise<Response> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) throw new HttpError(500, 'TURN is not configured');
  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 }),
    },
  );
  if (!res.ok) throw new HttpError(502, `TURN credentials failed (${res.status})`);
  const data = (await res.json()) as { iceServers: { urls: string | string[]; username?: string; credential?: string }[] };
  // Browsers block port 53; those URLs only add timeouts.
  const iceServers = data.iceServers
    .map((s) => ({ ...s, urls: ([] as string[]).concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)) }))
    .filter((s) => s.urls.length);
  return json({ iceServers });
}

async function createGame(req: Request, env: Env): Promise<Response> {
  requireSetupSecret(req, env);
  const body = await req.text();
  if (body.length > 200_000) throw new HttpError(413, 'Body too large');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new HttpError(400, 'Body must be JSON');
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = randomRoomCode();
    const stub = env.GAMES.get(env.GAMES.idFromName(code));
    const res = await stub.fetch('https://room/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...parsed, code }),
    });
    if (res.status !== 409) return res; // 409 means the code collided; try another.
  }
  throw new HttpError(503, 'Could not allocate a room code, try again');
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const origin = allowedOrigin(req.headers.get('Origin'), env);
    if (req.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }), origin);
    try {
      const url = new URL(req.url);
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] !== 'api') {
        if (url.pathname === '/' || url.pathname === '/health') return withCors(json({ ok: true }), origin);
        throw new HttpError(404, 'Not found');
      }
      if (parts[1] === 'relay' && parts.length === 3) {
        const room = parts[2].toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 40);
        if (!room) throw new HttpError(404, 'Not found');
        return env.RELAY.get(env.RELAY.idFromName(room)).fetch(req);
      }
      if (parts[1] === 'turn' && parts.length === 2 && req.method === 'GET') {
        return withCors(await turnServers(env), origin);
      }
      if (parts[1] === 'references') {
        if (parts.length === 2 && req.method === 'PUT') return withCors(await uploadReference(req, env), origin);
        if (parts.length === 3 && req.method === 'GET') return withCors(await getReference(parts[2], env), origin);
        throw new HttpError(404, 'Not found');
      }
      if (parts[1] !== 'games') throw new HttpError(404, 'Not found');
      if (parts.length === 2) {
        if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
        return withCors(await createGame(req, env), origin);
      }
      const code = normalizeCode(decodeURIComponent(parts[2]));
      if (!code) throw new HttpError(404, 'Game not found');
      const rest = parts.slice(3).map(encodeURIComponent).join('/');
      const stub = env.GAMES.get(env.GAMES.idFromName(code));
      const res = await stub.fetch(new Request(`https://room/${rest}`, req));
      return withCors(res, origin);
    } catch (err) {
      return withCors(errorResponse(err), origin);
    }
  },
} satisfies ExportedHandler<Env>;
