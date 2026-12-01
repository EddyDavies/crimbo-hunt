// Shared API contract between the Worker and both frontends.
// All times are UTC epoch milliseconds. All routes are relative to `${API_BASE}/api`.

export type GameStatus = 'lobby' | 'running' | 'judging' | 'revealed';

export type ChallengeType = 'photo' | 'text' | 'confirm';
export type JudgingMethod = 'ai' | 'exact' | 'manual' | 'honour';

/** Full challenge as the host sends it to POST /games. */
export type Challenge = {
  id: string;
  title: string;
  description: string;
  type: ChallengeType;
  judging: JudgingMethod;
  /** Absolute trusted HTTPS URL; sent to the AI judge as the reference. */
  referenceImage?: string;
  /** Private: never returned by /state. */
  rubric?: string;
  /** Private: never returned by /state. */
  expectedAnswer?: string;
  maxPoints: number;
};

/** Challenge as returned by /state (private fields stripped). */
export type PublicChallenge = Omit<Challenge, 'rubric' | 'expectedAnswer'>;

export type SubmissionStatus = 'pending' | 'scored' | 'failed' | 'review';

export type PublicPlayer = { id: string; nickname: string };

export type MySubmission = { id: string; challengeId: string; status: SubmissionStatus };

export type ErrorResponse = { error: string };

// POST /games  (Authorization: Bearer <HOST_SETUP_SECRET>)
export type CreateGameRequest = {
  durationSeconds: number;
  challenges: Challenge[];
  /** Optional OpenRouter model id for this game's AI judging (defaults to the Worker's AI_MODEL). */
  aiModel?: string;
};
export type CreateGameResponse = { code: string; hostToken: string };

// POST /games/:code/join
export type JoinRequest = { nickname: string };
export type JoinResponse = { playerId: string; playerToken: string };

// GET /games/:code/state, and the response of start / end / extend / reveal
export type GameState = {
  code: string;
  status: GameStatus;
  serverNow: number;
  startAt: number | null;
  endAt: number | null;
  durationSeconds: number;
  players: PublicPlayer[];
  /** Empty for players while status is 'lobby'. */
  challenges: PublicChallenge[];
  /** Empty for the host. */
  mySubmissions: MySubmission[];
  /** 'host' or 'player', so a stored token can be checked on refresh. */
  role: 'host' | 'player';
};

/** Judging brief the AI writes once from a challenge's reference photo. */
export type ReferenceProfile = {
  subject: string;
  identifyingFeatures: string[];
  contextFeatures: string[];
  expectedVariation: string;
  lookalikes: string;
  /** How long the AI took to write the brief. */
  generationMs?: number;
};

// GET /games/:code/challenges  (host only): full challenges plus the AI brief once generated
export type HostChallenge = Challenge & { referenceProfile: ReferenceProfile | null };
export type HostChallengesResponse = { challenges: HostChallenge[] };

// PUT /references  (Authorization: Bearer <HOST_SETUP_SECRET>, body = raw image bytes, Content-Type image/*)
// Stores a reference photo in the backend; use the returned URL as Challenge.referenceImage.
// GET /references/:name is public so players can see the reference photo.
export type UploadReferenceResponse = { url: string };

// POST /games/:code/extend
export type ExtendRequest = { seconds: number };

// POST /games/:code/reveal
export type RevealRequest = {
  /** Reveal even though some submissions are pending, failed or in review. */
  force?: boolean;
};

// POST /games/:code/submissions  (multipart/form-data)
//   challengeId: string (required)
//   requestId:   string (required, unique per attempt, reused on network retry)
//   answer:      string (text challenges)
//   photo:       File   (photo challenges; JPEG/PNG/WebP/HEIC, max 1 MB)
//   confirm challenges need neither answer nor photo.
export type SubmitResponse = { id: string; status: SubmissionStatus };

// GET /games/:code/leaderboard  (host any time; players only after reveal)
export type LeaderboardRow = {
  playerId: string;
  nickname: string;
  score: number;
  /** Count of accepted submissions that scored above zero. */
  completed: number;
};
export type LeaderboardResponse = {
  rows: LeaderboardRow[];
  pendingCount: number;
  failedCount: number;
  reviewCount: number;
};

// GET /games/:code/submissions  (host only)
export type HostSubmission = {
  id: string;
  playerId: string;
  nickname: string;
  challengeId: string;
  status: SubmissionStatus;
  score: number | null;
  /** AI quality 0..80 before speed bonus, if judged. */
  quality: number | null;
  reason: string | null;
  answer: string | null;
  submittedAt: number;
  hasPhoto: boolean;
  /** True once the host has set the score by hand. */
  overridden: boolean;
  /** AI comparison against the reference photo, when there was one. */
  ai: {
    sameSubject: boolean | null;
    matchingFeatures: string[];
    conflictingFeatures: string[];
    model?: string;
    /** Time the AI took to judge this submission. */
    judgeMs?: number;
  } | null;
};
export type HostSubmissionsResponse = { submissions: HostSubmission[] };

// PATCH /games/:code/submissions/:id  (host only)
export type OverrideScoreRequest = { score: number; reason?: string };

// GET /games/:code/submissions/:id/photo  (host only) -> image bytes
