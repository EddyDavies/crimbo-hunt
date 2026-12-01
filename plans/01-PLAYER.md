# Developer 1 — Player experience

Read `PLAN.md` first; its shared contract is authoritative. You own `frontend/index.html` and `frontend/player/`. Build with Vite/TypeScript, mobile-first, hosted on Tiiny Host. Do not build the backend or host UI.

## Deliverable
A player can scan a QR link (`index.html?code=ABC123`), enter a nickname, wait, play, submit evidence and see final results. No account creation.

## Implement in order
1. Join screen: parse room code, nickname input, call join endpoint, persist room/player token in localStorage. Restore on refresh; handle expired sessions.
2. Lobby: display nickname, player count, waiting message. Poll state every 1–2s; transition when running. Use mocks first.
3. Game: shuffled task cards (stable per session), global countdown, completion indicators, skip/return freely. Render photo/text/confirm types. Use `serverNow` to estimate clock offset and `endAt` for remaining time. Resync on visibility change/reconnect; no per-second server request.
4. Photo capture: `<input type="file" accept="image/*" capture="environment">`; provide preview and retake before submission. Compress to JPEG ~200–500 KB (max dimension ~1200px). Handle permission denial, unsupported formats and gallery fallback. Do not claim gallery prevention.
5. Submit multipart evidence with unique requestId per attempt, reuse ID on network retry. Show uploading then accepted/pending; allow next task immediately without waiting for AI. Prevent duplicate taps. Keep unsent evidence available for retry; don't mark complete until accepted.
6. End state: lock submit UI at deadline, show judging progress, then poll for revealed leaderboard. Handle offline/error states gracefully. Backend is final authority on deadline.

## API calls
Use shared adapter for join, state, submit and leaderboard (see PLAN). Bearer token from join response. Mock lobby, running and judging/revealed states before backend arrives. Never embed host or OpenAI secrets.

## UX
Christmas palette (deep green, cranberry, warm gold), large touch targets, prominent countdown, accessible contrast. Clear photo consent notice. Avoid heavy animation and frameworks if they slow delivery.

## Time budget
- 0–15 min: contract, mocks and visual theme.
- 15–75 min: join, lobby, tasks, timer.
- 75–120 min: camera, uploads, retries, results.
- 120–150 min: connect real API.
- 150–180 min: test on iOS Safari and Android Chrome; refresh, late submit and offline/reconnect.

## Definition of done
- [ ] QR link works; nickname and identity survive refresh.
- [ ] Host start and deadline propagate; timer resyncs.
- [ ] All three submission types work; photo preview and compression work on real phone.
- [ ] Pending AI scoring does not block next task.
- [ ] Duplicate taps and retries are safe; errors are visible.
- [ ] Results appear only after host reveal.

Cut animations and fancy camera UI before any core functionality. Coordinate shared contract changes with owner 2; owner 3 owns deployment.
