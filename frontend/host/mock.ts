// In-browser stand-in for the Worker so the host UI can be built and demoed
// before the backend is deployed. Persists to localStorage so refresh works.
// Fake players join in the lobby and submit evidence while the game runs.
import type { Api } from '../../shared/api';
import { ApiError } from '../../shared/api';
import type {
  Challenge,
  CreateGameRequest,
  GameState,
  GameStatus,
  HostSubmission,
  LeaderboardRow,
  PublicPlayer,
} from '../../shared/types';

type MockGame = {
  code: string;
  hostToken: string;
  status: GameStatus;
  durationSeconds: number;
  startAt: number | null;
  endAt: number | null;
  challenges: Challenge[];
  players: PublicPlayer[];
  submissions: HostSubmission[];
  lastTick: number;
};

const KEY = 'crimbo.mock.games';
const NAMES = [
  'Jingle Jo', 'Tinsel Tom', 'Mince Pie Max', 'Sprout Sam', 'Holly', 'Ivy', 'Noel',
  'Cracker Kat', 'Bauble Ben', 'Elfie', 'Gingerbread Gus', 'Frosty Fi', 'Comet', 'Cupid',
  'Prancer Priya', 'Snowy Sol', 'Yule Yan', 'Tinsel Tia', 'Robin', 'Carol',
];
const reasonFor = (q: number) =>
  q === 0 ? 'Does not meet the challenge.' : q >= 70 ? 'Strong, clear and festive.' : q >= 55 ? 'Good attempt; key detail a little unclear.' : 'Partly meets the challenge.';

const load = (): Record<string, MockGame> => JSON.parse(localStorage.getItem(KEY) ?? '{}');
const save = (g: Record<string, MockGame>) => localStorage.setItem(KEY, JSON.stringify(g));
const rid = () => Math.random().toString(36).slice(2, 10);

function getGame(code: string, token: string): MockGame {
  const g = load()[code.toUpperCase()];
  if (!g) throw new ApiError(404, 'Game not found');
  if (token !== g.hostToken) throw new ApiError(401, 'Invalid host token');
  return g;
}

function put(g: MockGame) {
  const all = load();
  all[g.code] = g;
  save(all);
}

function speed(g: MockGame, at: number) {
  if (!g.startAt || !g.endAt) return 0;
  const f = 1 - (at - g.startAt) / (g.endAt - g.startAt);
  return Math.round(20 * Math.min(1, Math.max(0, f)));
}

/** Advance the simulation: players trickle in, submissions arrive and get judged. */
function tick(g: MockGame) {
  const now = Date.now();
  const steps = Math.min(10, Math.floor((now - g.lastTick) / 1000));
  if (steps <= 0) return;
  g.lastTick = now;
  for (let i = 0; i < steps; i++) {
    if (g.status === 'lobby' && g.players.length < 14 && Math.random() < 0.5) {
      const name = NAMES[g.players.length % NAMES.length];
      g.players.push({ id: rid(), nickname: name });
    }
    if (g.status === 'running' && g.endAt && now >= g.endAt) g.status = 'judging';
    if (g.status === 'running' && g.startAt && now >= g.startAt && g.players.length && Math.random() < 0.7) {
      const p = g.players[Math.floor(Math.random() * g.players.length)];
      const c = g.challenges[Math.floor(Math.random() * g.challenges.length)];
      const dup = g.submissions.some((s) => s.playerId === p.id && s.challengeId === c.id);
      if (!dup)
        g.submissions.push({
          id: rid(), playerId: p.id, nickname: p.nickname, challengeId: c.id,
          status: 'pending', score: null, quality: null, reason: null,
          answer: c.type === 'text' ? (Math.random() < 0.7 ? (c.expectedAnswer ?? 'yes').split('|')[0] : 'no idea') : null,
          submittedAt: now, hasPhoto: c.type === 'photo', overridden: false, ai: null,
        });
    }
    for (const s of g.submissions) {
      if (s.status !== 'pending' || now - s.submittedAt < 2500 || Math.random() < 0.4) continue;
      const c = g.challenges.find((x) => x.id === s.challengeId)!;
      if (c.judging === 'manual') { s.status = 'review'; continue; }
      if (c.judging === 'exact') {
        const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
        const ok = (c.expectedAnswer ?? '').split('|').map(norm).includes(norm(s.answer ?? ''));
        s.quality = ok ? 80 : 0;
      } else if (Math.random() < 0.08) { s.status = 'failed'; s.reason = 'AI judge timed out'; continue; }
      else s.quality = Math.random() < 0.15 ? 0 : 40 + Math.floor(Math.random() * 41);
      s.score = s.quality! + (s.quality! >= 40 ? speed(g, s.submittedAt) : 0);
      s.reason = c.judging === 'exact' ? (s.quality ? 'Correct answer' : 'Wrong answer') : reasonFor(s.quality!);
      s.status = 'scored';
    }
  }
}

function state(g: MockGame): GameState {
  return {
    code: g.code, status: g.status, serverNow: Date.now(), startAt: g.startAt, endAt: g.endAt,
    durationSeconds: g.durationSeconds, players: g.players,
    challenges: g.challenges.map(({ rubric: _r, expectedAnswer: _e, ...c }) => c),
    mySubmissions: [], role: 'host',
  };
}

function withGame<T>(code: string, token: string, fn: (g: MockGame) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        const g = getGame(code, token);
        tick(g);
        const out = fn(g);
        put(g);
        resolve(out);
      } catch (e) { reject(e); }
    }, 120);
  });
}

function photoSvg(s: HostSubmission) {
  const hue = [...s.id].reduce((a, ch) => a + ch.charCodeAt(0), 0) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="450"><rect width="600" height="450" fill="hsl(${hue} 45% 30%)"/><text x="300" y="215" font-size="34" fill="#fff" text-anchor="middle" font-family="sans-serif">${s.nickname}</text><text x="300" y="260" font-size="22" fill="#fde68a" text-anchor="middle" font-family="sans-serif">${s.challengeId} (mock photo)</text></svg>`;
}

export function createMockApi(): Api {
  const unsupported = () => Promise.reject(new ApiError(400, 'Players are not simulated by the host mock'));
  return {
    createGame: async (secret: string, req: CreateGameRequest) => {
      if (!secret) throw new ApiError(401, 'Setup secret required');
      const code = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');
      const g: MockGame = {
        code, hostToken: 'mock-' + rid(), status: 'lobby', durationSeconds: req.durationSeconds,
        startAt: null, endAt: null, challenges: req.challenges, players: [], submissions: [], lastTick: Date.now(),
      };
      put(g);
      return { code, hostToken: g.hostToken };
    },
    uploadReference: unsupported,
    hostChallenges: unsupported,
    join: unsupported,
    submit: unsupported,
    state: (code, token) => withGame(code, token, state),
    start: (code, token) => withGame(code, token, (g) => {
      if (g.status !== 'lobby') throw new ApiError(409, 'Game already started');
      g.startAt = Date.now() + 3000;
      g.endAt = g.startAt + g.durationSeconds * 1000;
      g.status = 'running';
      return state(g);
    }),
    end: (code, token) => withGame(code, token, (g) => {
      if (g.status === 'running') { g.status = 'judging'; g.endAt = Math.min(g.endAt ?? Date.now(), Date.now()); }
      return state(g);
    }),
    extend: (code, token, seconds) => withGame(code, token, (g) => {
      if (g.status !== 'running' || !g.endAt) throw new ApiError(409, 'Game is not running');
      g.endAt += seconds * 1000;
      return state(g);
    }),
    reveal: (code, token, force = false) => withGame(code, token, (g) => {
      if (g.status !== 'judging') throw new ApiError(409, 'Game must be ended before reveal');
      const open = g.submissions.filter((s) => s.status !== 'scored').length;
      if (open && !force) throw new ApiError(409, `${open} submissions still pending, failed or in review`);
      g.status = 'revealed';
      return state(g);
    }),
    leaderboard: (code, token) => withGame(code, token, (g) => {
      const rows: (LeaderboardRow & { last: number })[] = g.players.map((p) => {
        const mine = g.submissions.filter((s) => s.playerId === p.id && s.status === 'scored' && (s.score ?? 0) > 0);
        return {
          playerId: p.id, nickname: p.nickname,
          score: mine.reduce((a, s) => a + (s.score ?? 0), 0),
          completed: mine.length,
          last: Math.max(0, ...mine.map((s) => s.submittedAt)),
        };
      });
      rows.sort((a, b) => b.score - a.score || b.completed - a.completed || a.last - b.last);
      const count = (st: string) => g.submissions.filter((s) => s.status === st).length;
      return {
        rows: rows.map(({ last: _l, ...r }) => r),
        pendingCount: count('pending'), failedCount: count('failed'), reviewCount: count('review'),
      };
    }),
    submissions: (code, token) => withGame(code, token, (g) => ({ submissions: [...g.submissions] })),
    overrideScore: (code, token, id, req) => withGame(code, token, (g) => {
      const s = g.submissions.find((x) => x.id === id);
      if (!s) throw new ApiError(404, 'Submission not found');
      s.score = Math.max(0, Math.round(req.score));
      s.status = 'scored';
      s.overridden = true;
      if (req.reason) s.reason = req.reason;
      return { ...s };
    }),
    photoUrl: (code, token, id) => withGame(code, token, (g) => {
      const s = g.submissions.find((x) => x.id === id);
      if (!s?.hasPhoto) throw new ApiError(404, 'No photo');
      return URL.createObjectURL(new Blob([photoSvg(s)], { type: 'image/svg+xml' }));
    }),
  };
}
