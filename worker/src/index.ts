import type { Env } from './env';
import { HttpError, bearer, errorResponse, json, normalizeCode, randomRoomCode, safeEqual } from './util';

export { GameRoom } from './room';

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
  out.headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  out.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  out.headers.set('Access-Control-Max-Age', '600');
  out.headers.append('Vary', 'Origin');
  return out;
}

async function createGame(req: Request, env: Env): Promise<Response> {
  const secret = bearer(req);
  if (!env.HOST_SETUP_SECRET) throw new HttpError(500, 'HOST_SETUP_SECRET is not configured');
  if (!secret || !safeEqual(secret, env.HOST_SETUP_SECRET)) throw new HttpError(401, 'Invalid setup secret');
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
