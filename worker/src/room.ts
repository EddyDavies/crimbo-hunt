import { DurableObject } from 'cloudflare:workers';
import type {
  Challenge,
  CreateGameRequest,
  GameState,
  GameStatus,
  HostChallenge,
  HostSubmission,
  LeaderboardResponse,
  LeaderboardRow,
  MySubmission,
  PublicChallenge,
  ReferenceProfile,
  SubmissionStatus,
} from '../../shared/types';
import type { Env } from './env';
import { type JudgeConfig, fetchReferenceUrl, judge, profileReference, toDataUrl } from './judge';
import { HttpError, bearer, clamp, errorResponse, json, randomToken, sha256Hex } from './util';

const START_DELAY_MS = 3_000;
const MAX_PLAYERS = 200;
const MAX_PHOTO_BYTES = 1_048_576;
const PHOTO_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_AI_CONCURRENCY = 8;
const MAX_AI_ATTEMPTS = 3;
const AI_LEASE_MS = 90_000;
const ALARM_RETRY_MS = 15_000;

type StoredStatus = 'lobby' | 'running' | 'revealed';

type GameRow = {
  code: string;
  status: StoredStatus;
  duration_s: number;
  start_at: number | null;
  end_at: number | null;
  host_hash: string;
  challenges_json: string;
  ai_model: string | null;
};

type PlayerRow = { id: string; nickname: string };

type SubmissionRow = {
  id: string;
  player_id: string;
  challenge_id: string;
  request_id: string;
  answer: string | null;
  photo_key: string | null;
  photo_mime: string | null;
  submitted_at: number;
  deadline_at: number;
  status: SubmissionStatus;
  quality: number | null;
  score: number | null;
  reason: string | null;
  attempts: number;
  processing_until: number | null;
  overridden: number;
  ai_json: string | null;
};

type Caller = { role: 'host' } | { role: 'player'; player: PlayerRow };

/** Points out of maxPoints: quality 0..80 plus a speed bonus of up to 20 (PLAN.md "Scoring"). */
export function computeScore(opts: {
  valid: boolean;
  quality: number;
  submittedAt: number;
  startAt: number;
  deadlineAt: number;
  maxPoints: number;
}): number {
  if (!opts.valid) return 0;
  const quality = clamp(Math.round(opts.quality), 0, 80);
  let speed = 0;
  if (quality >= 40) {
    const span = Math.max(1, opts.deadlineAt - opts.startAt);
    speed = Math.round(20 * clamp(1 - (opts.submittedAt - opts.startAt) / span, 0, 1));
  }
  return Math.round(((quality + speed) * opts.maxPoints) / 100);
}

function normalizeAnswer(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    // Keep only letters and digits, so "90 N", "90°N" and "90n" all match.
    .replace(/[^a-z0-9]+/g, '');
}

function str(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be a string`);
  const s = v.trim();
  if (s.length < min || s.length > max) {
    throw new HttpError(400, `${field} must be ${min}-${max} characters`);
  }
  return s;
}

function optStr(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return str(v, field, 1, max);
}

function validateChallenges(raw: unknown): Challenge[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30) {
    throw new HttpError(400, 'challenges must be an array of 1-30 items');
  }
  const seen = new Set<string>();
  return raw.map((c: Record<string, unknown>, i) => {
    if (!c || typeof c !== 'object') throw new HttpError(400, `challenges[${i}] must be an object`);
    const id = str(c.id, `challenges[${i}].id`, 1, 40);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HttpError(400, `challenges[${i}].id has invalid characters`);
    if (seen.has(id)) throw new HttpError(400, `duplicate challenge id ${id}`);
    seen.add(id);
    const type = c.type as Challenge['type'];
    const judging = c.judging as Challenge['judging'];
    if (!['photo', 'text', 'confirm'].includes(type)) throw new HttpError(400, `${id}: bad type`);
    if (!['ai', 'exact', 'manual', 'honour'].includes(judging)) throw new HttpError(400, `${id}: bad judging`);
    if (judging === 'exact' && type !== 'text') throw new HttpError(400, `${id}: exact judging needs a text challenge`);
    if (judging === 'ai' && type === 'confirm') throw new HttpError(400, `${id}: ai judging needs photo or text`);
    const referenceImage = optStr(c.referenceImage, `${id}.referenceImage`, 500);
    if (referenceImage) {
      let u: URL;
      try {
        u = new URL(referenceImage);
      } catch {
        throw new HttpError(400, `${id}: referenceImage must be an absolute URL`);
      }
      const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      if (u.protocol !== 'https:' && !(loopback && u.protocol === 'http:')) {
        throw new HttpError(400, `${id}: referenceImage must be HTTPS`);
      }
    }
    const expectedAnswer = optStr(c.expectedAnswer, `${id}.expectedAnswer`, 200);
    if (judging === 'exact' && !expectedAnswer) throw new HttpError(400, `${id}: exact judging needs expectedAnswer`);
    const maxPoints = c.maxPoints ?? 100;
    if (!Number.isInteger(maxPoints) || (maxPoints as number) < 1 || (maxPoints as number) > 1000) {
      throw new HttpError(400, `${id}: maxPoints must be an integer 1-1000`);
    }
    return {
      id,
      title: str(c.title, `${id}.title`, 1, 80),
      description: str(c.description ?? '', `${id}.description`, 0, 500),
      type,
      judging,
      referenceImage,
      rubric: optStr(c.rubric, `${id}.rubric`, 1000),
      expectedAnswer,
      maxPoints: maxPoints as number,
    };
  });
}

function publicChallenge(c: Challenge): PublicChallenge {
  const { rubric: _r, expectedAnswer: _e, ...rest } = c;
  return rest;
}

export class GameRoom extends DurableObject<Env> {
  private sql: SqlStorage;
  private inFlight = 0;
  private challengeCache: Challenge[] | null = null;
  private profileInFlight = new Map<string, Promise<ReferenceProfile>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS game (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        code TEXT NOT NULL,
        status TEXT NOT NULL,
        duration_s INTEGER NOT NULL,
        start_at INTEGER,
        end_at INTEGER,
        host_hash TEXT NOT NULL,
        challenges_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY,
        nickname TEXT NOT NULL,
        nick_key TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        joined_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS submissions (
        id TEXT PRIMARY KEY,
        player_id TEXT NOT NULL,
        challenge_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        answer TEXT,
        photo_key TEXT,
        photo_mime TEXT,
        submitted_at INTEGER NOT NULL,
        deadline_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        quality INTEGER,
        score INTEGER,
        reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        processing_until INTEGER,
        overridden INTEGER NOT NULL DEFAULT 0,
        UNIQUE (player_id, challenge_id),
        UNIQUE (player_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS reference_profiles (
        challenge_id TEXT PRIMARY KEY,
        reference_url TEXT NOT NULL,
        profile_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    for (const ddl of ['ALTER TABLE submissions ADD COLUMN ai_json TEXT', 'ALTER TABLE game ADD COLUMN ai_model TEXT']) {
      try {
        this.sql.exec(ddl);
      } catch {
        // Column already exists.
      }
    }
  }

  // ---------- routing ----------

  async fetch(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);
      const parts = url.pathname.split('/').filter(Boolean);
      const m = req.method;
      if (parts[0] === 'init' && m === 'POST') return await this.init(req);
      const game = this.game();
      if (!game) throw new HttpError(404, 'Game not found');

      if (parts[0] === 'join' && m === 'POST') return await this.join(req, game);
      const caller = await this.auth(req, game);
      const hostOnly = () => {
        if (caller.role !== 'host') throw new HttpError(403, 'Host only');
      };

      if (parts[0] === 'state' && m === 'GET') return json(this.state(game, caller));
      if (parts[0] === 'start' && m === 'POST') return hostOnly(), json(this.start(game));
      if (parts[0] === 'end' && m === 'POST') return hostOnly(), json(this.end(game));
      if (parts[0] === 'extend' && m === 'POST') return hostOnly(), json(await this.extend(req, game));
      if (parts[0] === 'reveal' && m === 'POST') return hostOnly(), json(await this.reveal(req, game));
      if (parts[0] === 'challenges' && m === 'GET') return hostOnly(), json({ challenges: this.hostChallenges(game) });
      if (parts[0] === 'leaderboard' && m === 'GET') {
        if (caller.role !== 'host' && game.status !== 'revealed') {
          throw new HttpError(403, 'Results are not revealed yet');
        }
        return json(this.leaderboard());
      }
      if (parts[0] === 'submissions') {
        if (parts.length === 1 && m === 'POST') {
          if (caller.role !== 'player') throw new HttpError(403, 'Players only');
          return json(await this.submit(req, game, caller.player));
        }
        hostOnly();
        if (parts.length === 1 && m === 'GET') return json({ submissions: this.hostSubmissions() });
        if (parts.length === 2 && m === 'PATCH') return json(await this.override(req, game, parts[1]));
        if (parts.length === 3 && parts[2] === 'photo' && m === 'GET') return await this.photo(parts[1]);
      }
      throw new HttpError(404, 'Not found');
    } catch (err) {
      return errorResponse(err);
    }
  }

  // ---------- helpers ----------

  private game(): GameRow | null {
    return (this.sql.exec('SELECT * FROM game WHERE id = 1').toArray()[0] as GameRow | undefined) ?? null;
  }

  private challenges(game: GameRow): Challenge[] {
    this.challengeCache ??= JSON.parse(game.challenges_json) as Challenge[];
    return this.challengeCache;
  }

  private publicStatus(game: GameRow, now = Date.now()): GameStatus {
    if (game.status === 'running') return game.end_at !== null && now >= game.end_at ? 'judging' : 'running';
    return game.status;
  }

  private async auth(req: Request, game: GameRow): Promise<Caller> {
    const token = bearer(req);
    if (!token) throw new HttpError(401, 'Missing token');
    const hash = await sha256Hex(token);
    if (hash === game.host_hash) return { role: 'host' };
    const player = this.sql
      .exec('SELECT id, nickname FROM players WHERE token_hash = ?', hash)
      .toArray()[0] as PlayerRow | undefined;
    if (!player) throw new HttpError(401, 'Invalid token');
    return { role: 'player', player };
  }

  private async readJson(req: Request, maxBytes = 65_536): Promise<Record<string, unknown>> {
    const len = Number(req.headers.get('Content-Length') ?? 0);
    if (len > maxBytes) throw new HttpError(413, 'Body too large');
    const text = await req.text();
    if (text.length > maxBytes) throw new HttpError(413, 'Body too large');
    if (!text) return {};
    try {
      const v = JSON.parse(text);
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
      return v;
    } catch {
      throw new HttpError(400, 'Body must be a JSON object');
    }
  }

  // ---------- lifecycle ----------

  private async init(req: Request): Promise<Response> {
    const body = (await this.readJson(req, 200_000)) as Partial<CreateGameRequest> & { code?: string };
    if (this.game()) throw new HttpError(409, 'Room code already in use');
    const duration = body.durationSeconds;
    if (!Number.isInteger(duration) || (duration as number) < 60 || (duration as number) > 7200) {
      throw new HttpError(400, 'durationSeconds must be an integer 60-7200');
    }
    const challenges = validateChallenges(body.challenges);
    const aiModel = optStr(body.aiModel, 'aiModel', 100) ?? null;
    if (aiModel && !/^[A-Za-z0-9._\/:~-]+$/.test(aiModel)) throw new HttpError(400, 'aiModel has invalid characters');
    const hostToken = randomToken();
    const hostHash = await sha256Hex(hostToken);
    if (this.game()) throw new HttpError(409, 'Room code already in use');
    this.sql.exec(
      `INSERT INTO game (id, code, status, duration_s, host_hash, challenges_json, created_at, ai_model)
       VALUES (1, ?, 'lobby', ?, ?, ?, ?, ?)`,
      String(body.code),
      duration,
      hostHash,
      JSON.stringify(challenges),
      Date.now(),
      aiModel,
    );
    return json({ code: body.code, hostToken });
  }

  private async join(req: Request, game: GameRow): Promise<Response> {
    const body = await this.readJson(req, 2_048);
    if (game.status !== 'lobby') throw new HttpError(409, 'Game has already started');
    const raw = typeof body.nickname === 'string' ? body.nickname : '';
    const nickname = raw.replace(/[\p{C}]/gu, '').replace(/\s+/g, ' ').trim();
    if (nickname.length < 1 || nickname.length > 24) throw new HttpError(400, 'Nickname must be 1-24 characters');
    const token = randomToken();
    const hash = await sha256Hex(token);
    // Re-read after the await: the game may have started meanwhile.
    const fresh = this.game()!;
    if (fresh.status !== 'lobby') throw new HttpError(409, 'Game has already started');
    const count = this.sql.exec('SELECT COUNT(*) AS n FROM players').one().n as number;
    if (count >= MAX_PLAYERS) throw new HttpError(409, 'Room is full');
    const nickKey = nickname.toLowerCase();
    if (this.sql.exec('SELECT 1 FROM players WHERE nick_key = ?', nickKey).toArray().length) {
      throw new HttpError(409, 'That nickname is taken');
    }
    const playerId = crypto.randomUUID();
    this.sql.exec(
      'INSERT INTO players (id, nickname, nick_key, token_hash, joined_at) VALUES (?, ?, ?, ?, ?)',
      playerId,
      nickname,
      nickKey,
      hash,
      Date.now(),
    );
    return json({ playerId, playerToken: token });
  }

  private state(game: GameRow, caller: Caller): GameState {
    const now = Date.now();
    const status = this.publicStatus(game, now);
    const players = this.sql
      .exec('SELECT id, nickname FROM players ORDER BY joined_at')
      .toArray() as PlayerRow[];
    const showChallenges = caller.role === 'host' || status !== 'lobby';
    const mySubmissions: MySubmission[] =
      caller.role === 'player'
        ? (this.sql
            .exec(
              'SELECT id, challenge_id AS challengeId, status FROM submissions WHERE player_id = ?',
              caller.player.id,
            )
            .toArray() as MySubmission[])
        : [];
    return {
      code: game.code,
      status,
      serverNow: now,
      startAt: game.start_at,
      endAt: game.end_at,
      durationSeconds: game.duration_s,
      players: players.map((p) => ({ id: p.id, nickname: p.nickname })),
      challenges: showChallenges ? this.challenges(game).map(publicChallenge) : [],
      mySubmissions,
      role: caller.role,
    };
  }

  private start(game: GameRow): GameState {
    if (game.status !== 'lobby') throw new HttpError(409, 'Game has already started');
    const startAt = Date.now() + START_DELAY_MS;
    const endAt = startAt + game.duration_s * 1000;
    this.sql.exec("UPDATE game SET status = 'running', start_at = ?, end_at = ? WHERE id = 1", startAt, endAt);
    // Write the AI judging briefs now so the first submissions don't wait for them.
    for (const c of this.challenges(game)) {
      if (c.judging === 'ai' && c.referenceImage) {
        this.getProfile(c).catch((err) => console.error('profile prewarm failed', c.id, err));
      }
    }
    return this.state(this.game()!, { role: 'host' });
  }

  private end(game: GameRow): GameState {
    if (game.status !== 'running') throw new HttpError(409, 'Game is not running');
    const now = Date.now();
    if (game.end_at !== null && game.end_at > now) {
      this.sql.exec('UPDATE game SET end_at = ? WHERE id = 1', now);
    }
    return this.state(this.game()!, { role: 'host' });
  }

  private async extend(req: Request, game: GameRow): Promise<GameState> {
    const body = await this.readJson(req, 1_024);
    const seconds = body.seconds;
    if (!Number.isInteger(seconds) || (seconds as number) < 10 || (seconds as number) > 3600) {
      throw new HttpError(400, 'seconds must be an integer 10-3600');
    }
    const fresh = this.game()!;
    if (fresh.status !== 'running') throw new HttpError(409, 'Game is not running');
    const base = Math.max(fresh.end_at ?? 0, Date.now());
    this.sql.exec('UPDATE game SET end_at = ? WHERE id = 1', base + (seconds as number) * 1000);
    return this.state(this.game()!, { role: 'host' });
  }

  private async reveal(req: Request, game: GameRow): Promise<GameState> {
    const body = await this.readJson(req, 1_024);
    const fresh = this.game()!;
    if (fresh.status === 'revealed') return this.state(fresh, { role: 'host' });
    if (this.publicStatus(fresh) !== 'judging') throw new HttpError(409, 'End the game before revealing');
    const unresolved = this.sql
      .exec("SELECT COUNT(*) AS n FROM submissions WHERE status IN ('pending', 'failed', 'review')")
      .one().n as number;
    if (unresolved > 0 && body.force !== true) {
      throw new HttpError(
        409,
        `${unresolved} submission(s) are pending, failed or awaiting review. Score them or reveal with force: true`,
      );
    }
    // Freeze: anything still pending stops judging and scores zero.
    this.sql.exec(
      "UPDATE submissions SET status = 'failed', reason = COALESCE(reason, 'Unresolved at reveal'), processing_until = NULL WHERE status = 'pending'",
    );
    this.sql.exec("UPDATE game SET status = 'revealed' WHERE id = 1");
    return this.state(this.game()!, { role: 'host' });
  }

  // ---------- submissions ----------

  private async submit(req: Request, game: GameRow, player: PlayerRow) {
    const acceptedAt = Date.now();
    if (game.status !== 'running' || game.start_at === null || game.end_at === null) {
      throw new HttpError(409, 'Game is not running');
    }
    if (acceptedAt < game.start_at) throw new HttpError(409, 'Game has not started yet');
    if (acceptedAt >= game.end_at) throw new HttpError(409, 'Time is up');
    const deadlineAt = game.end_at;
    const startAt = game.start_at;

    const len = Number(req.headers.get('Content-Length') ?? 0);
    if (len > MAX_PHOTO_BYTES + 64_000) throw new HttpError(413, 'Upload too large (max 1 MB photo)');
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new HttpError(400, 'Expected multipart/form-data');
    }
    const challengeId = str(form.get('challengeId'), 'challengeId', 1, 40);
    const requestId = str(form.get('requestId'), 'requestId', 8, 100);
    const challenge = this.challenges(game).find((c) => c.id === challengeId);
    if (!challenge) throw new HttpError(404, 'Unknown challenge');

    const existing = () => {
      const byRequest = this.sql
        .exec('SELECT id, status FROM submissions WHERE player_id = ? AND request_id = ?', player.id, requestId)
        .toArray()[0] as { id: string; status: SubmissionStatus } | undefined;
      if (byRequest) return byRequest;
      if (
        this.sql
          .exec('SELECT 1 FROM submissions WHERE player_id = ? AND challenge_id = ?', player.id, challengeId)
          .toArray().length
      ) {
        throw new HttpError(409, 'You already submitted this challenge');
      }
      return null;
    };
    const dup = existing();
    if (dup) return dup;

    let answer: string | null = null;
    let photoKey: string | null = null;
    let photoMime: string | null = null;
    if (challenge.type === 'text') {
      answer = str(form.get('answer'), 'answer', 1, 500);
    } else if (challenge.type === 'photo') {
      const photo = form.get('photo');
      if (!(photo instanceof File)) throw new HttpError(400, 'photo file is required');
      if (photo.size > MAX_PHOTO_BYTES) throw new HttpError(413, 'Photo too large (max 1 MB)');
      if (photo.size === 0) throw new HttpError(400, 'Photo is empty');
      if (!PHOTO_MIME.has(photo.type)) throw new HttpError(415, 'Photo must be JPEG, PNG, WebP or GIF');
      photoMime = photo.type;
      photoKey = `${game.code}/${player.id}/${challengeId}/${requestId}`;
      // Idempotent: a retry with the same requestId writes the same key.
      await this.env.PHOTOS.put(photoKey, await photo.arrayBuffer(), {
        httpMetadata: { contentType: photo.type },
      });
    }

    // Re-check after the upload await: a concurrent request may have landed first.
    let again: { id: string; status: SubmissionStatus } | null;
    try {
      again = existing();
    } catch (err) {
      if (photoKey) await this.env.PHOTOS.delete(photoKey).catch(() => {});
      throw err;
    }
    if (again) return again;
    const current = this.game()!;
    if (current.status !== 'running') {
      if (photoKey) await this.env.PHOTOS.delete(photoKey).catch(() => {});
      throw new HttpError(409, 'Game is not running');
    }

    let status: SubmissionStatus = 'pending';
    let quality: number | null = null;
    let score: number | null = null;
    let reason: string | null = null;
    const scoreFor = (valid: boolean, q: number) =>
      computeScore({ valid, quality: q, submittedAt: acceptedAt, startAt, deadlineAt, maxPoints: challenge.maxPoints });
    if (challenge.judging === 'honour') {
      status = 'scored';
      quality = 80;
      score = scoreFor(true, 80);
      reason = 'Honour system';
    } else if (challenge.judging === 'exact') {
      const options = (challenge.expectedAnswer ?? '').split('|').map(normalizeAnswer).filter(Boolean);
      const correct = options.includes(normalizeAnswer(answer ?? ''));
      status = 'scored';
      quality = correct ? 80 : 0;
      score = scoreFor(correct, quality);
      reason = correct ? 'Correct answer' : 'Incorrect answer';
    } else if (challenge.judging === 'manual') {
      status = 'review';
    }

    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO submissions
        (id, player_id, challenge_id, request_id, answer, photo_key, photo_mime, submitted_at, deadline_at, status, quality, score, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      player.id,
      challengeId,
      requestId,
      answer,
      photoKey,
      photoMime,
      acceptedAt,
      deadlineAt,
      status,
      quality,
      score,
      reason,
    );
    if (status === 'pending') {
      this.pump();
      await this.ensureAlarm();
    }
    return { id, status };
  }

  private hostSubmissions(): HostSubmission[] {
    const rows = this.sql
      .exec(
        `SELECT s.*, p.nickname FROM submissions s JOIN players p ON p.id = s.player_id ORDER BY s.submitted_at`,
      )
      .toArray() as (SubmissionRow & { nickname: string })[];
    return rows.map(toHostSubmission);
  }

  private async override(req: Request, game: GameRow, id: string): Promise<HostSubmission> {
    const body = await this.readJson(req, 2_048);
    const fresh = this.game()!;
    if (fresh.status === 'revealed') throw new HttpError(409, 'Scores are final after reveal');
    const row = this.sql
      .exec('SELECT s.*, p.nickname FROM submissions s JOIN players p ON p.id = s.player_id WHERE s.id = ?', id)
      .toArray()[0] as (SubmissionRow & { nickname: string }) | undefined;
    if (!row) throw new HttpError(404, 'Submission not found');
    const challenge = this.challenges(fresh).find((c) => c.id === row.challenge_id);
    const max = challenge?.maxPoints ?? 100;
    const score = body.score;
    if (!Number.isInteger(score) || (score as number) < 0 || (score as number) > max) {
      throw new HttpError(400, `score must be an integer 0-${max}`);
    }
    const reason = optStr(body.reason, 'reason', 300) ?? 'Scored by host';
    this.sql.exec(
      "UPDATE submissions SET status = 'scored', score = ?, reason = ?, overridden = 1, processing_until = NULL WHERE id = ?",
      score,
      reason,
      id,
    );
    const updated = this.sql
      .exec('SELECT s.*, p.nickname FROM submissions s JOIN players p ON p.id = s.player_id WHERE s.id = ?', id)
      .toArray()[0] as SubmissionRow & { nickname: string };
    return toHostSubmission(updated);
  }

  private async photo(id: string): Promise<Response> {
    const row = this.sql.exec('SELECT photo_key, photo_mime FROM submissions WHERE id = ?', id).toArray()[0] as
      | { photo_key: string | null; photo_mime: string | null }
      | undefined;
    if (!row?.photo_key) throw new HttpError(404, 'No photo');
    const obj = await this.env.PHOTOS.get(row.photo_key);
    if (!obj) throw new HttpError(404, 'Photo missing from storage');
    return new Response(obj.body, {
      headers: {
        'Content-Type': row.photo_mime ?? 'application/octet-stream',
        'Cache-Control': 'private, no-store',
      },
    });
  }

  private leaderboard(): LeaderboardResponse {
    const rows = this.sql
      .exec(
        `SELECT p.id AS playerId, p.nickname,
           COALESCE(SUM(CASE WHEN s.status = 'scored' THEN s.score END), 0) AS score,
           COUNT(CASE WHEN s.status = 'scored' AND s.score > 0 THEN 1 END) AS completed,
           MAX(CASE WHEN s.status = 'scored' AND s.score > 0 THEN s.submitted_at END) AS lastValidAt
         FROM players p LEFT JOIN submissions s ON s.player_id = p.id
         GROUP BY p.id
         ORDER BY score DESC, completed DESC, (lastValidAt IS NULL), lastValidAt ASC, p.joined_at ASC`,
      )
      .toArray() as (LeaderboardRow & { lastValidAt: number | null })[];
    const counts = this.sql
      .exec(
        `SELECT
           COUNT(CASE WHEN status = 'pending' THEN 1 END) AS pending,
           COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed,
           COUNT(CASE WHEN status = 'review' THEN 1 END) AS review
         FROM submissions`,
      )
      .one() as { pending: number; failed: number; review: number };
    return {
      rows: rows.map(({ playerId, nickname, score, completed }) => ({ playerId, nickname, score, completed })),
      pendingCount: counts.pending,
      failedCount: counts.failed,
      reviewCount: counts.review,
    };
  }

  // ---------- AI judging ----------

  /** Starts AI jobs up to the concurrency limit. Returns the promises it started. */
  private pump(): Promise<void>[] {
    const started: Promise<void>[] = [];
    const now = Date.now();
    // Jobs that used every attempt and whose lease has lapsed go to the host.
    this.sql.exec(
      `UPDATE submissions SET status = 'failed', processing_until = NULL,
         reason = COALESCE(reason, 'AI judging failed')
       WHERE status = 'pending' AND attempts >= ? AND (processing_until IS NULL OR processing_until < ?)`,
      MAX_AI_ATTEMPTS,
      now,
    );
    while (this.inFlight < MAX_AI_CONCURRENCY) {
      const job = this.sql
        .exec(
          `SELECT id FROM submissions
           WHERE status = 'pending' AND attempts < ? AND (processing_until IS NULL OR processing_until < ?)
           ORDER BY submitted_at LIMIT 1`,
          MAX_AI_ATTEMPTS,
          now,
        )
        .toArray()[0] as { id: string } | undefined;
      if (!job) break;
      this.sql.exec(
        'UPDATE submissions SET attempts = attempts + 1, processing_until = ? WHERE id = ?',
        now + AI_LEASE_MS,
        job.id,
      );
      this.inFlight++;
      const p = this.runJob(job.id)
        .catch((err) => console.error('judge job crashed', job.id, err))
        .finally(() => {
          this.inFlight--;
          this.pump();
        });
      started.push(p);
    }
    return started;
  }

  private async runJob(id: string): Promise<void> {
    const row = this.sql.exec('SELECT * FROM submissions WHERE id = ?', id).toArray()[0] as SubmissionRow | undefined;
    const game = this.game();
    if (!row || !game || row.status !== 'pending') return;
    const challenge = this.challenges(game).find((c) => c.id === row.challenge_id);
    if (!challenge || game.start_at === null) return;
    try {
      let photo: { bytes: Uint8Array; mime: string } | null = null;
      if (row.photo_key) {
        const obj = await this.env.PHOTOS.get(row.photo_key);
        if (!obj) throw new Error('Photo missing from storage');
        photo = { bytes: new Uint8Array(await obj.arrayBuffer()), mime: row.photo_mime ?? 'image/jpeg' };
      }
      const profile = challenge.referenceImage ? await this.getProfile(challenge) : null;
      const cfg = this.judgeConfig();
      const t0 = Date.now();
      const verdict = await judge({ challenge, profile, answer: row.answer, photo }, cfg);
      const judgeMs = Date.now() - t0;
      const score = computeScore({
        valid: verdict.valid,
        quality: verdict.quality,
        submittedAt: row.submitted_at,
        startAt: game.start_at,
        deadlineAt: row.deadline_at,
        maxPoints: challenge.maxPoints,
      });
      // Only a still-pending, non-overridden submission may be scored (idempotent).
      this.sql.exec(
        `UPDATE submissions SET status = 'scored', quality = ?, score = ?, reason = ?, ai_json = ?, processing_until = NULL
         WHERE id = ? AND status = 'pending' AND overridden = 0`,
        verdict.valid ? verdict.quality : 0,
        score,
        (verdict.valid ? '' : 'Invalid: ') + verdict.reason,
        JSON.stringify({
          sameSubject: verdict.sameSubject,
          matchingFeatures: verdict.matchingFeatures,
          conflictingFeatures: verdict.conflictingFeatures,
          model: cfg.model,
          judgeMs,
        }),
        id,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('judge failed', id, message);
      const fresh = this.sql.exec('SELECT attempts FROM submissions WHERE id = ?', id).one() as { attempts: number };
      const exhausted = fresh.attempts >= MAX_AI_ATTEMPTS;
      this.sql.exec(
        `UPDATE submissions SET status = ?, reason = ?, processing_until = ?
         WHERE id = ? AND status = 'pending' AND overridden = 0`,
        exhausted ? 'failed' : 'pending',
        `AI judging failed: ${message.slice(0, 200)}`,
        exhausted ? null : Date.now() + 5_000 * fresh.attempts,
        id,
      );
      if (!exhausted) await this.ensureAlarm();
    }
  }

  private judgeConfig(): JudgeConfig {
    return {
      apiKey: this.env.OPENROUTER_API_KEY,
      model: this.game()?.ai_model || this.env.AI_MODEL || 'google/gemini-3.5-flash-lite',
      mode: this.env.AI_MODE || 'live',
      loadReference: (url) => this.loadReference(url),
    };
  }

  /** Reference photos uploaded to this backend are read straight from R2; others are fetched. */
  private async loadReference(url: string): Promise<string> {
    const m = /\/api\/references\/([A-Za-z0-9._-]+)$/.exec(new URL(url).pathname);
    if (m) {
      const obj = await this.env.PHOTOS.get(`refs/${m[1]}`);
      if (obj) {
        const mime = obj.httpMetadata?.contentType ?? 'image/jpeg';
        return toDataUrl(new Uint8Array(await obj.arrayBuffer()), mime);
      }
    }
    return fetchReferenceUrl(url);
  }

  /** The AI judging brief for a challenge's reference photo, generated once and stored. */
  private getProfile(challenge: Challenge): Promise<ReferenceProfile> {
    const row = this.sql
      .exec('SELECT reference_url, profile_json FROM reference_profiles WHERE challenge_id = ?', challenge.id)
      .toArray()[0] as { reference_url: string; profile_json: string } | undefined;
    if (row && row.reference_url === challenge.referenceImage) {
      return Promise.resolve(JSON.parse(row.profile_json) as ReferenceProfile);
    }
    const existing = this.profileInFlight.get(challenge.id);
    if (existing) return existing;
    const t0 = Date.now();
    const p = profileReference(challenge, this.judgeConfig())
      .then((generated) => {
        const profile = { ...generated, generationMs: Date.now() - t0 };
        this.sql.exec(
          'INSERT OR REPLACE INTO reference_profiles (challenge_id, reference_url, profile_json, created_at) VALUES (?, ?, ?, ?)',
          challenge.id,
          challenge.referenceImage ?? '',
          JSON.stringify(profile),
          Date.now(),
        );
        return profile;
      })
      .finally(() => this.profileInFlight.delete(challenge.id));
    this.profileInFlight.set(challenge.id, p);
    return p;
  }

  private hostChallenges(game: GameRow): HostChallenge[] {
    const profiles = new Map(
      (this.sql.exec('SELECT challenge_id, profile_json FROM reference_profiles').toArray() as {
        challenge_id: string;
        profile_json: string;
      }[]).map((r) => [r.challenge_id, JSON.parse(r.profile_json) as ReferenceProfile]),
    );
    return this.challenges(game).map((c) => ({ ...c, referenceProfile: profiles.get(c.id) ?? null }));
  }

  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_MS);
    }
  }

  async alarm(): Promise<void> {
    await Promise.allSettled(this.pump());
    const pending = this.sql.exec("SELECT COUNT(*) AS n FROM submissions WHERE status = 'pending'").one()
      .n as number;
    if (pending > 0) await this.ctx.storage.setAlarm(Date.now() + ALARM_RETRY_MS);
  }
}

function toHostSubmission(r: SubmissionRow & { nickname: string }): HostSubmission {
  return {
    id: r.id,
    playerId: r.player_id,
    nickname: r.nickname,
    challengeId: r.challenge_id,
    status: r.status,
    score: r.score,
    quality: r.quality,
    reason: r.reason,
    answer: r.answer,
    submittedAt: r.submitted_at,
    hasPhoto: r.photo_key !== null,
    overridden: r.overridden === 1,
    ai: r.ai_json ? JSON.parse(r.ai_json) : null,
  };
}
