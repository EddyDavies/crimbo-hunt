// Thin fetch client for the contract in ./types.ts. Both frontends can use it
// directly or wrap it with their own mock adapter.
import type {
  CreateGameRequest,
  CreateGameResponse,
  GameState,
  HostChallengesResponse,
  HostSubmission,
  HostSubmissionsResponse,
  JoinResponse,
  LeaderboardResponse,
  OverrideScoreRequest,
  SubmitResponse,
  UploadReferenceResponse,
} from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createApi(baseUrl: string) {
  const root = baseUrl.replace(/\/+$/, '') + '/api';

  async function call<T>(
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined && !(body instanceof Blob)) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (body instanceof Blob) {
      payload = body;
      headers['Content-Type'] = body.type;
    }
    const res = await fetch(root + path, { method, headers, body: payload });
    if (!res.ok) {
      let msg = res.statusText;
      try {
        msg = ((await res.json()) as { error?: string }).error ?? msg;
      } catch {}
      throw new ApiError(res.status, msg);
    }
    return (await res.json()) as T;
  }

  const g = (code: string) => `/games/${encodeURIComponent(code.toUpperCase())}`;

  return {
    createGame: (setupSecret: string, req: CreateGameRequest) =>
      call<CreateGameResponse>('POST', '/games', setupSecret, req),
    /** Upload a reference photo (setup secret); use the returned url as Challenge.referenceImage. */
    uploadReference: (setupSecret: string, image: Blob) =>
      call<UploadReferenceResponse>('PUT', '/references', setupSecret, image),
    /** Host only: full challenges including the AI-written judging brief for each reference photo. */
    hostChallenges: (code: string, hostToken: string) =>
      call<HostChallengesResponse>('GET', `${g(code)}/challenges`, hostToken),
    join: (code: string, nickname: string) =>
      call<JoinResponse>('POST', `${g(code)}/join`, null, { nickname }),
    state: (code: string, token: string) => call<GameState>('GET', `${g(code)}/state`, token),
    start: (code: string, hostToken: string) =>
      call<GameState>('POST', `${g(code)}/start`, hostToken),
    end: (code: string, hostToken: string) => call<GameState>('POST', `${g(code)}/end`, hostToken),
    extend: (code: string, hostToken: string, seconds: number) =>
      call<GameState>('POST', `${g(code)}/extend`, hostToken, { seconds }),
    reveal: (code: string, hostToken: string, force = false) =>
      call<GameState>('POST', `${g(code)}/reveal`, hostToken, { force }),
    submit: (
      code: string,
      playerToken: string,
      input: { challengeId: string; requestId: string; answer?: string; photo?: Blob },
    ) => {
      const form = new FormData();
      form.set('challengeId', input.challengeId);
      form.set('requestId', input.requestId);
      if (input.answer !== undefined) form.set('answer', input.answer);
      if (input.photo) form.set('photo', input.photo, 'photo.jpg');
      return call<SubmitResponse>('POST', `${g(code)}/submissions`, playerToken, form);
    },
    leaderboard: (code: string, token: string) =>
      call<LeaderboardResponse>('GET', `${g(code)}/leaderboard`, token),
    submissions: (code: string, hostToken: string) =>
      call<HostSubmissionsResponse>('GET', `${g(code)}/submissions`, hostToken),
    overrideScore: (code: string, hostToken: string, id: string, req: OverrideScoreRequest) =>
      call<HostSubmission>('PATCH', `${g(code)}/submissions/${encodeURIComponent(id)}`, hostToken, req),
    /** Returns an object URL; revoke it when done. */
    photoUrl: async (code: string, hostToken: string, id: string) => {
      const res = await fetch(`${root}${g(code)}/submissions/${encodeURIComponent(id)}/photo`, {
        headers: { Authorization: `Bearer ${hostToken}` },
      });
      if (!res.ok) throw new ApiError(res.status, res.statusText);
      return URL.createObjectURL(await res.blob());
    },
  };
}

export type Api = ReturnType<typeof createApi>;
