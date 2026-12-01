# Developer 3 — Host experience, challenges and Tiiny Host

Read `PLAN.md` first. Own `frontend/host.html`, `frontend/host/`, `frontend/public/images/`, `frontend/vite.config.ts`, `shared/challenges.json` and frontend deployment. Coordinate shared types with owner 2 and theme with owner 1.

## Deliverable
Projector-friendly host dashboard that creates a room, displays QR code, shows lobby, controls timer, reviews submissions and reveals winners. Prepare actual Christmas tasks and deploy all user-facing pages to Tiiny Host.

## Implement in order
1. Host creation screen: duration, setup secret input (never hardcode), load challenge JSON, call create endpoint. Save returned host token locally for refresh; never include token in QR URL. Display room code and QR pointing to actual Tiiny player page `index.html?code=...`. Use a QR library, not a decorative placeholder.
2. Lobby: poll state, show player nicknames and count, Start button. During play show authoritative countdown and progress, End/Extend controls. Confirm destructive end action.
3. Results: host-only preview leaderboard, pending/failed counts, review photos via authenticated fetch and object URLs, score override, Reveal button. Players see results only after reveal. Projector layout with big top-three and full ranking. Optional confetti and photo slideshow only with consent.
4. Challenge content: create 8–12 tasks, prepare reference images from actual venue, use trusted absolute HTTPS reference URLs for AI, confirm each can be completed safely in time. No sensitive personal characteristics, no nonconsensual photos, no dangerous running.
5. Deploy Vite multi-page build (`base: './'`, configure both HTML entry points). Set public API URL provided by owner 2. ZIP contents of dist and upload manually to Tiiny Host. Verify public URL and notify owner 2 to allow origin via CORS. API deployment automation optional if Tiiny account supports it.

## Suggested challenge pack
| Challenge | Evidence | Judge |
|---|---|---|
| Find Rudolph | Exact decoration reference photo | AI visual match |
| Christmas detective | Find object from cropped reference | AI visual match |
| Elf on the shelf | Recreate reference pose | AI pose similarity |
| Festive twins | Two consenting people wearing matching colours | AI visible colours |
| DIY snowman | Three non-festive objects arranged as snowman | AI creativity |
| The Grinch | Festive expression selfie | AI rubric |
| Worst present | Screenshot of funny online gift | AI relevance/creativity |
| Christmas dance | Recreate a festive dance; final pose photo or host check | Manual/AI pose only |
| Santa's shopping list | Three specified objects in one photo | AI object presence |
| Reindeer trivia | Text answer to specific question | Exact |
| Secret snowflake | Find hidden printed code and enter it | Exact |
| Christmas tree | Build a mini tree from nearby objects | AI creativity |

Use schema in PLAN.md. Example:
```json
{"id":"rudolph","title":"Find Rudolph","description":"Find and photograph this exact decoration.","type":"photo","judging":"ai","referenceImage":"https://YOUR-TIINY-SITE/images/rudolph.jpg","rubric":"Assess object identity and distinctive details, then angle and composition. Wrong object is invalid.","maxPoints":100}
```
Replace placeholder reference URLs with real deployed assets before creating game. Store private answer keys/rubrics server-side after room creation; for a hackathon static config is inspectable, so avoid high-stakes trivia or use server-only answers if feasible.

## Deployment commands
```bash
npm run build
cd frontend/dist
zip -r ../../christmas-hunt.zip .
```
Adjust build script to agreed monorepo config. Upload ZIP to Tiiny Host; test both pages via public HTTPS URL. Confirm external backend is permitted by hackathon rules. Keep photos private in R2; announce consent and retention policy, delete event evidence afterwards.

## Time budget
0–15 min shared contract and theme; 15–75 min host/lobby/QR; 75–120 min content and leaderboard; 120–150 min deployment and integration; 150–180 min run complete practice game on real phones.

## Definition of done
- [ ] Host creates room and QR scans on two phones.
- [ ] Start/end/extend controls work and lobby updates.
- [ ] Actual challenge images load and rubrics are clear.
- [ ] Host can review/override scores and reveal final ranking.
- [ ] Both frontend pages hosted on Tiiny Host, API on Cloudflare.
- [ ] Run full practice game and confirm fallback manual scoring.

Cut elaborate animations, slide show and live player leaderboard first. Keep the final reveal and functioning QR.
