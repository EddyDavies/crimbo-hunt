# crimbo-hunt

Christmas photo scavenger hunt. The player and host pages are a Vite app (`frontend/`); the API is a Cloudflare Worker (`worker/`) with one Durable Object per game and photos in R2; shared types live in `shared/`. Plans are in `plans/`.

## Setup

Needs Node and pnpm (`corepack enable`).

```sh
pnpm install
cp worker/.dev.vars.example worker/.dev.vars   # then fill in real values (ask Eddy)
pnpm dev:worker                                 # wrangler dev on http://localhost:8787
pnpm --filter frontend dev                      # Vite dev server for the player and host pages
```

Frontend env settings are described in `frontend/env.example`. `pnpm --filter frontend zip` builds the static upload `christmas-hunt.zip`.

`worker/.dev.vars` is gitignored. With `AI_MODE=mock` no AI key is needed; set `AI_MODE=live` and `OPENROUTER_API_KEY` to judge photos for real.

## Checks

```sh
pnpm typecheck
pnpm --filter worker smoke      # runs scripts/smoke.ts against the local worker
```

## Deploy

`worker/wrangler.jsonc` pins the Cloudflare account, so a deploy can only land there; you need access to that account (`pnpm --filter worker exec wrangler login`).

```sh
pnpm --filter worker deploy
```

Production secrets are set once with `wrangler secret put HOST_SETUP_SECRET` and `wrangler secret put OPENROUTER_API_KEY` (already set on the live worker). Model and mode are `vars` in `wrangler.jsonc`.
