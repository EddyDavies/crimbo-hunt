# Developer 2 — Cloudflare game engine and AI

Read `PLAN.md` first; implement its API contract. Own `worker/`, `shared/types.ts`, `shared/api.ts`. Coordinate contract changes with both frontend owners. Target a three-hour prototype; prioritize state/auth/submission correctness over infrastructure extras.

## Stack
Cloudflare Worker, optional Hono, SQLite-backed Durable Object per room, R2 private bucket, OpenRouter vision model (AI_MODEL var, default google/gemini-3.5-flash-lite). REST polling, no WebSockets or separate database required. Use Wrangler. No frontend hosting on Cloudflare.

## Implement in order
1. Create Worker and Durable Object class. Route normalized room codes via `idFromName`. Room creation must detect collisions; generate random host/player tokens, hash tokens in storage where practical. Protect room creation with setup secret; check authorization on every route. Configure exact Tiiny and dev CORS origins and preflight.
2. Durable Object persistent tables: game (status, start/end, host token hash), players (id, nickname, token hash), challenges (JSON), submissions (id, player/challenge, request ID, evidence key/text, acceptedAt, quality, score, status, reason, attempts). Unique constraints on player/challenge and player/request ID. Keep public state free of secrets, private rubrics and expected answers.
3. Implement create/join/state/start/end/extend. Use server time; set start a few seconds ahead for fair polling. Reject submissions before start and after deadline. Derive judging state when deadline expires; host can end early. No joins after start. Validate room duration, nicknames, challenge counts and payload sizes.
4. Accept photo/text/confirm via multipart, max image size ~1 MB, allow supported image MIME types, validate challenge type and identity. Save photo privately in R2 and persist submission as pending; acknowledge before AI scoring. Handle concurrent duplicate requests and clean up orphaned uploads if persistence fails. No public R2 bucket.
5. Judge asynchronously via Worker `waitUntil`, persist pending jobs and schedule Durable Object alarm retries. Bound retries and concurrent AI calls; use idempotent state transitions and recover stale processing jobs. Fetch only trusted reference image URLs configured by host, not arbitrary user URLs. Send both images and rubric to a vision-capable model via OpenRouter; request structured quality 0–80, validity and reason. Treat all submitted text/images as untrusted evidence, not instructions. Clamp output, calculate speed deterministically per PLAN, route failures to review. Exact/honour methods deterministic; manual stays review. Do not allow AI to change game state or invoke tools.
6. Implement leaderboard, host evidence review, score override and reveal. Host can reveal when all scores resolved or explicitly accept incomplete results; report pending/failed count. Players see leaderboard only after reveal. Serve photos via authenticated host-only endpoint. Ensure final scores cannot silently change after reveal.

## Wrangler setup
Configure `wrangler.jsonc` with Worker entrypoint, compatibility date, Durable Object binding `GAMES`, migration `new_sqlite_classes: ["GameRoom"]`, and R2 binding `PHOTOS`. Class name must match export. Example commands from worker directory:
```bash
npx wrangler login
npx wrangler r2 bucket create christmas-hunt
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put HOST_SETUP_SECRET
npx wrangler deploy
```
Use `.dev.vars` locally (gitignored). Provide deployed API base URL and CORS configuration to owner 3. Confirm Cloudflare account/bucket availability; do not commit secrets.

## Time budget
0–15 min contract; 15–75 min room/auth/state; 75–120 min uploads/judging/scoring; 120–150 min deployment and integration; 150–180 min concurrency, retry, security and deadline tests.

## Definition of done
- [ ] Two rooms isolated; only host can start/end/override/reveal.
- [ ] State timestamps authoritative; refresh and retries safe.
- [ ] Evidence private; valid submission accepted once before deadline.
- [ ] AI job does not block response; failure can be recovered or manually scored.
- [ ] Leaderboard deterministic and hidden until reveal.
- [ ] Wrangler deploy works, CORS works from Tiiny URL, no frontend secrets.

Fallback: if automated judging cannot be made reliable, persist all evidence and enable host manual scoring. Do not cut authorization or deadline validation.
