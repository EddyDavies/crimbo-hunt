# Christmas Hunt — Central Hackathon Plan

## Goal
Build a mobile multiplayer Christmas scavenger hunt in a three-hour hackathon with three developers. Players scan a QR code, enter a nickname, wait for the host to start, complete challenges in any order, submit evidence and see a final leaderboard. Target 30–50 players, 10 minutes, 12 challenges. These are configurable defaults, not hard requirements.

## Architecture
- Tiiny Host hosts all player and host HTML, CSS, JavaScript and reference images. Confirm external backend services are permitted by the hackathon rules.
- Vite + TypeScript, two entry pages (`index.html`, `host.html`), relative asset paths (`base: './'`).
- Cloudflare Worker (Hono optional), one SQLite-backed Durable Object per room, R2 for private photo storage, OpenRouter vision model (default google/gemini-3.5-flash-lite) for judging. No Supabase, D1 or external auth provider.
- REST polling: 1–2 seconds in lobby, 3–5 seconds during play; local countdown from authoritative server timestamps. WebSockets optional.
- Player and host bearer tokens issued by backend, stored locally; host creation protected by a setup secret. Never ship secrets in frontend.
- AI judging is nonblocking: persist evidence and pending status, acknowledge immediately, then judge using Worker `waitUntil` and retry pending/failed jobs on a Durable Object alarm. Idempotent score writes. Queue is optional. Do not hold a database transaction across network calls.

## Ownership
| Owner | Scope | Brief |
|---|---|---|
| 1 | Player UI, mobile camera and submissions | `01-PLAYER.md` |
| 2 | Worker, room state, storage, AI, API contract | `02-BACKEND.md` |
| 3 | Host UI, challenges, projector results, Tiiny deployment | `03-HOST.md` |

## Repo layout
```text
frontend/index.html
frontend/host.html
frontend/player/          # Owner 1
frontend/host/            # Owner 3
frontend/public/images/   # Owner 3
frontend/vite.config.ts   # Owner 3
worker/src/               # Owner 2
worker/wrangler.jsonc     # Owner 2
shared/types.ts           # Owner 2; agree together
shared/api.ts             # Owner 2; agree together
shared/challenges.json    # Owner 3
package.json              # agree upfront
```
Use branches `player`, `backend`, `host`. Merge the shared contract first. Frontends use local mock adapters until the backend is available. Do not edit another owner's files without coordinating.

## Shared contract (freeze in first 15 minutes)
All API routes below are relative to `/api`. JSON responses; errors `{error: string}`. Times are UTC epoch milliseconds. Tokens use `Authorization: Bearer <token>`. Room code is an uppercase short code; challenge/player/submission IDs are strings. State and leaderboard endpoints return no private evidence. Host-only routes require host token. CORS permits the actual Tiiny Host origin and local development origin, including OPTIONS.

| Method / route | Request | Response |
|---|---|---|
| POST /games | `{durationSeconds, challenges}`; setup secret bearer | `{code, hostToken}` |
| POST /games/:code/join | `{nickname}` | `{playerId, playerToken}` |
| GET /games/:code/state | player or host token | `{status, serverNow, startAt, endAt, players, challenges, mySubmissions}` |
| POST /games/:code/start | host token | state |
| POST /games/:code/end | host token | state |
| POST /games/:code/extend | `{seconds}` host token | state |
| POST /games/:code/submissions | multipart `challengeId`, `answer` or `photo`, `requestId` | `{id, status}` |
| GET /games/:code/leaderboard | player or host token | `{rows, pendingCount, failedCount}` |
| GET /games/:code/submissions | host token | `{submissions}` |
| PATCH /games/:code/submissions/:id | `{score}` host token | updated submission |
| POST /games/:code/reveal | host token | state |
| GET /games/:code/submissions/:id/photo | host token | private image bytes |

```ts
type GameStatus = 'lobby' | 'running' | 'judging' | 'revealed';
type Challenge = {
  id: string; title: string; description: string;
  type: 'photo' | 'text' | 'confirm';
  judging: 'ai' | 'exact' | 'manual' | 'honour';
  referenceImage?: string; // absolute trusted HTTPS URL
  rubric?: string; expectedAnswer?: string; maxPoints: number;
};
type SubmissionStatus = 'pending' | 'scored' | 'failed' | 'review';
```
State includes `players: {id,nickname}[]`, public challenges (strip expectedAnswer and private rubric), `mySubmissions: {id,challengeId,status}[]` (host may receive empty array), nullable `startAt/endAt`. Hide challenges until running for players. Leaderboard rows `{playerId,nickname,score,completed}`; player access only after reveal. Host submission records include playerId, challengeId, status, score (nullable), reason, submittedAt, and hasPhoto. Host can preview leaderboard before reveal. Define shared types for these fields before coding.

## Scoring
Default 100 points per task: 80 quality + up to 20 speed. AI returns quality 0–80 and reason; backend clamps and computes speed `round(20 * clamp(1 - (submittedAt-startAt)/(endAt-startAt), 0, 1))` using the deadline at acceptance. No speed bonus if quality <40; invalid evidence receives zero. Exact/honour scoring uses deterministic rules; manual tasks require host review. Rank by total score, then completed valid tasks, then earliest last valid submission. Use one accepted submission per player/challenge and request IDs for retries. Reject late submissions server-side. Host can override final score. For non-100-point challenges, scale proportionally or enforce 100 points for MVP.

## Timeline
| Time | Owner 1 | Owner 2 | Owner 3 |
|---|---|---|---|
| 0–15 min | Freeze contract, mock data, theme | Set up Worker and contract | Repo, Tiiny URL, content plan |
| 15–75 min | Join/lobby/task UI | Room state and auth | Host dashboard/QR |
| 75–120 min | Camera, uploads, timer | R2, AI, scoring | Challenges, leaderboard |
| 120–150 min | Integrate | Deploy API and fix | Build/upload frontend |
| 150–180 min | Phone tests | Load/error tests | Run practice game |

## P0 acceptance test
Host creates room and shows QR; two actual phones join; host starts; both see same deadline; players submit photos/text; duplicate retry does not double-score; refresh preserves identity; late submissions rejected; AI failure is visible and recoverable; host reveals correctly ranked results. Test iOS Safari and Android Chrome, real venue network if possible, and 30 concurrent submissions if time permits. Use a short start delay (e.g. 3 seconds) to absorb polling latency.

## Deployment
Owner 2: `npx wrangler login`, create R2 bucket, configure bindings/migration, `npx wrangler secret put OPENROUTER_API_KEY`, `npx wrangler secret put HOST_SETUP_SECRET`, `npx wrangler deploy` from worker directory. Owner 3: set frontend public API base URL, build both Vite pages, ZIP contents of dist (not parent directory), upload to Tiiny Host. Confirm actual origin with backend owner. Tiiny API automation optional, subject to account access; manual ZIP upload is baseline. Do not deploy frontend to Cloudflare.

## Cut list and risk
Cut live player leaderboard, video, WebSockets, challenge editor, music, 3D and elaborate animation first. If AI is unreliable, retain pending submissions and use host scoring. If camera capture hint fails, allow gallery upload. Do not claim camera-only enforcement. Get consent for photos of people, avoid sensitive attributes, disclose AI processing, keep R2 private and delete evidence after event. The schedule is a target, not a guarantee; no live deployment or hackathon-rule verification has been performed in this plan.
