import type { GameRoom } from './room';

export interface Env {
  GAMES: DurableObjectNamespace<GameRoom>;
  PHOTOS: R2Bucket;
  /** WebSocket relay rooms for the single-file PeerJS game. */
  RELAY: DurableObjectNamespace<import('./relay').Relay>;
  /** Secret: bearer token needed to create a room. */
  HOST_SETUP_SECRET: string;
  /** Secret: OpenRouter API key for AI judging. */
  OPENROUTER_API_KEY?: string;
  /** OpenRouter vision model id used by the judge. */
  AI_MODEL?: string;
  /** 'live' (default) or 'fake' for local development without a key. */
  AI_MODE?: string;
  /** Comma separated exact origins allowed by CORS (the Tiiny Host site). */
  ALLOWED_ORIGINS?: string;
  /** Secrets: Cloudflare Realtime TURN key, used by GET /api/turn. */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}
