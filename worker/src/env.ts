import type { GameRoom } from './room';

export interface Env {
  GAMES: DurableObjectNamespace<GameRoom>;
  PHOTOS: R2Bucket;
  /** Secret: bearer token needed to create a room. */
  HOST_SETUP_SECRET: string;
  /** Secret: OpenAI API key for AI judging. */
  OPENAI_API_KEY?: string;
  /** Vision model used by the judge. */
  OPENAI_MODEL?: string;
  /** 'openai' (default) or 'fake' for local development without a key. */
  AI_MODE?: string;
  /** Comma separated exact origins allowed by CORS (the Tiiny Host site). */
  ALLOWED_ORIGINS?: string;
}
