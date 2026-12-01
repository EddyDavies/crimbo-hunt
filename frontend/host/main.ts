import QRCode from 'qrcode';
import { ApiError, createApi, type Api } from '../../shared/api';
import type {
  Challenge,
  GameState,
  HostSubmission,
  LeaderboardResponse,
} from '../../shared/types';
import challengePack from '../../shared/challenges.json';
import { createMockApi } from './mock';

// ---------- config ----------
const params = new URLSearchParams(location.search);
const API_BASE: string | undefined = import.meta.env.VITE_API_BASE;
const useMock = params.has('mock') || !API_BASE;
const api: Api = useMock ? createMockApi() : createApi(API_BASE!);
const SESSION_KEY = useMock ? 'crimbo.host.mock' : 'crimbo.host';

type Session = { code: string; hostToken: string };
const loadSession = (): Session | null => JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
const saveSession = (s: Session | null) =>
  s ? localStorage.setItem(SESSION_KEY, JSON.stringify(s)) : localStorage.removeItem(SESSION_KEY);

/** Player page URL that the QR code points at. Never contains the host token. */
function playerUrl(code: string) {
  const base = import.meta.env.VITE_PLAYER_URL || new URL('index.html', location.href).href;
  const u = new URL(base);
  u.searchParams.set('code', code);
  return u.href;
}

/** Challenge JSON uses paths relative to the site; the AI judge needs absolute HTTPS URLs. */
/** Reference images that failed to load in the setup preview are left out, so the AI judges on the rubric alone. */
const missingRefs = new Set<string>();
function resolveChallenges(list: PackChallenge[]): Challenge[] {
  return list.map(({ acceptedAnswers, match: _m, ...c }) => {
    const out: Challenge = { ...c };
    // The Worker reads alternatives from expectedAnswer separated by |.
    if (acceptedAnswers?.length) out.expectedAnswer = acceptedAnswers.join('|');
    if (c.referenceImage) {
      if (missingRefs.has(c.id)) delete out.referenceImage;
      else out.referenceImage = new URL(c.referenceImage, location.href).href;
    }
    return out;
  });
}

/** Pack file format: { durationSeconds, challenges } (photo tasks first), or a bare array. */
type PackChallenge = Challenge & { acceptedAnswers?: string[]; match?: string };
const pack = challengePack as unknown as { durationSeconds?: number; challenges: PackChallenge[] } | PackChallenge[];
const packChallenges: PackChallenge[] = Array.isArray(pack) ? pack : pack.challenges;
const packMinutes = Array.isArray(pack) || !pack.durationSeconds ? 10 : pack.durationSeconds / 60;

// ---------- helpers ----------
const app = document.getElementById('app')!;
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => app.querySelector<T>(sel);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function showError(msg: string | null) {
  const el = $('#error');
  if (!el) return;
  el.hidden = !msg;
  el.textContent = msg ?? '';
}

/** Two-tap confirm for destructive buttons (no blocking browser dialogs). */
function armConfirm(btn: HTMLButtonElement, label: string, action: () => void) {
  let armed = false;
  let timer = 0;
  const original = btn.textContent;
  btn.addEventListener('click', () => {
    if (armed) {
      clearTimeout(timer);
      armed = false;
      btn.textContent = original;
      action();
      return;
    }
    armed = true;
    btn.textContent = label;
    timer = window.setTimeout(() => {
      armed = false;
      btn.textContent = original;
    }, 5000);
  });
}

// ---------- setup screen ----------
function renderSetup() {
  stopPolling();
  const challenges = packChallenges;
  app.innerHTML = `
    <h1><span class="brand">Crimbo Hunt</span> · Host</h1>
    ${useMock ? `<p class="warn">Mock mode: no backend. ${API_BASE ? '' : 'Set VITE_API_BASE to use the real API.'}</p>` : ''}
    <div class="grid2">
      <div class="card">
        <h2>New game</h2>
        <label for="duration">Duration (minutes)</label>
        <input id="duration" type="number" min="1" max="120" step="0.5" value="${packMinutes}" />
        <label for="secret">Setup secret</label>
        <input id="secret" type="password" autocomplete="off" placeholder="${useMock ? 'anything works in mock mode' : 'HOST_SETUP_SECRET'}" />
        <p class="muted">Kept only in this tab's session storage, never in the build.</p>
        <div id="error" class="error" hidden></div>
        <button id="create" class="big">Create game</button>
      </div>
      <div class="card">
        <div class="row spread"><h2>Challenges</h2><span class="muted" id="pick-count"></span></div>
        <ul class="challenge-list">
          ${challenges
            .map(
              (c) => `<li>
                <input type="checkbox" data-id="${esc(c.id)}" checked />
                ${c.referenceImage ? `<img src="${esc(c.referenceImage)}" alt="" data-ref="${esc(c.id)}" />` : ''}
                <div><b>${esc(c.title)}</b> <span class="pill">${c.type} · ${c.judging}</span>
                <div class="muted">${esc(c.description)}</div>
                <div class="warn" data-missing="${esc(c.id)}" hidden>Reference image missing: add frontend/public/${esc(c.referenceImage ?? '')}</div></div>
              </li>`,
            )
            .join('')}
        </ul>
      </div>
    </div>`;

  const secret = $<HTMLInputElement>('#secret')!;
  secret.value = sessionStorage.getItem('crimbo.secret') ?? '';
  const updateCount = () => {
    const n = app.querySelectorAll<HTMLInputElement>('.challenge-list input:checked').length;
    $('#pick-count')!.textContent = `${n} of ${challenges.length} selected`;
  };
  updateCount();
  app.querySelectorAll('.challenge-list input').forEach((el) => el.addEventListener('change', updateCount));
  app.querySelectorAll<HTMLImageElement>('img[data-ref]').forEach((img) =>
    img.addEventListener('error', () => {
      img.hidden = true;
      missingRefs.add(img.dataset.ref!);
      $(`[data-missing="${img.dataset.ref}"]`)!.hidden = false;
    }),
  );

  $<HTMLButtonElement>('#create')!.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    const minutes = Number($<HTMLInputElement>('#duration')!.value);
    const picked = new Set(
      [...app.querySelectorAll<HTMLInputElement>('.challenge-list input:checked')].map((i) => i.dataset.id!),
    );
    if (!secret.value) return showError('Enter the setup secret.');
    if (!(minutes >= 1 && minutes <= 120)) return showError('Duration must be 1 to 120 minutes.');
    if (!picked.size) return showError('Pick at least one challenge.');
    btn.disabled = true;
    showError(null);
    try {
      sessionStorage.setItem('crimbo.secret', secret.value);
      const res = await api.createGame(secret.value, {
        durationSeconds: Math.round(minutes * 60),
        challenges: resolveChallenges(challenges.filter((c) => picked.has(c.id))),
      });
      saveSession({ code: res.code, hostToken: res.hostToken });
      startGameView();
    } catch (e) {
      showError(`Could not create game: ${errMsg(e)}`);
      btn.disabled = false;
    }
  });
}

// ---------- game view ----------
let session: Session | null = null;
let state: GameState | null = null;
let clockOffset = 0; // serverNow - Date.now()
let pollTimer = 0;
let tickTimer = 0;
let renderedStatus: string | null = null;
let busy = false;
let reviewFilter: 'attention' | 'all' = 'attention';
let lastSubsSig = '';
let challengeTitles = new Map<string, string>();

const serverNow = () => Date.now() + clockOffset;

function stopPolling() {
  for (const u of photoUrls.values()) URL.revokeObjectURL(u);
  photoUrls.clear();
  clearTimeout(pollTimer);
  clearInterval(tickTimer);
  renderedStatus = null;
}

function startGameView() {
  session = loadSession();
  if (!session) return renderSetup();
  stopPolling();
  tickTimer = window.setInterval(updateCountdown, 250);
  poll();
}

async function poll() {
  clearTimeout(pollTimer);
  if (!session) return;
  try {
    const s = await api.state(session.code, session.hostToken);
    applyState(s);
    if (s.status === 'running' || s.status === 'judging' || s.status === 'revealed') await refreshResults();
    showError(null);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 404)) {
      saveSession(null);
      renderSetup();
      showError(`Saved game is no longer valid (${e.message}). Create a new one.`);
      return;
    }
    showError(`Connection problem: ${errMsg(e)}. Retrying…`);
  }
  const status = state?.status ?? 'lobby';
  const delay = status === 'lobby' ? 1500 : status === 'running' ? 3000 : status === 'judging' ? 3000 : 10000;
  pollTimer = window.setTimeout(poll, delay);
}

function applyState(s: GameState) {
  state = s;
  clockOffset = s.serverNow - Date.now();
  challengeTitles = new Map(s.challenges.map((c) => [c.id, c.title]));
  if (renderedStatus !== s.status) {
    renderedStatus = s.status;
    lastSubsSig = '';
    renderShell();
  }
  updateDynamic();
}

/** Call an action that returns fresh state, with button lockout. */
async function act(fn: () => Promise<GameState>) {
  if (busy) return;
  busy = true;
  app.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((b) => (b.disabled = true));
  try {
    applyState(await fn());
    if (state && state.status !== 'lobby') await refreshResults();
    showError(null);
  } catch (e) {
    showError(errMsg(e));
  } finally {
    busy = false;
    app.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((b) => (b.disabled = false));
  }
}

function header() {
  return `<div class="row spread">
    <h1><span class="brand">Crimbo Hunt</span></h1>
    <div class="row"><span class="pill">Room ${esc(session!.code)}</span><span class="pill">${state!.status}</span>
    ${useMock ? '<span class="pill pending">mock</span>' : ''}
    <button class="secondary" id="leave">New game</button></div>
  </div><div id="error" class="error" hidden></div>`;
}

function renderShell() {
  const s = state!;
  if (s.status === 'lobby') {
    app.innerHTML = `${header()}
      <div class="grid2">
        <div class="card" style="text-align:center">
          <div class="qr-wrap"><canvas id="qr"></canvas></div>
          <p class="muted">Scan to join, or go to</p>
          <p class="url" id="join-url"></p>
          <div class="code">${esc(s.code)}</div>
        </div>
        <div class="card">
          <div class="row spread"><h2><span id="player-count">0</span> players in the lobby</h2>
            <button class="big" data-action id="start">Start game</button></div>
          <p class="muted">${s.challenges.length} challenges · ${Math.round(s.durationSeconds / 60)} minute${Math.round(s.durationSeconds / 60) === 1 ? '' : 's'}. Players see challenges when you start, photo tasks first.</p>
          <div class="players" id="players"></div>
        </div>
      </div>`;
    const url = playerUrl(s.code);
    $('#join-url')!.textContent = url;
    QRCode.toCanvas($<HTMLCanvasElement>('#qr')!, url, { width: 720, margin: 1, errorCorrectionLevel: 'M' });
    $('#start')!.addEventListener('click', () => act(() => api.start(session!.code, session!.hostToken)));
  } else if (s.status === 'running') {
    app.innerHTML = `${header()}
      <div class="grid2">
        <div class="card" style="text-align:center">
          <div class="countdown" id="countdown">--:--</div>
          <p class="muted" id="countdown-note"></p>
          <div class="row" style="justify-content:center">
            <button class="secondary" data-action data-extend="60">+1 min</button>
            <button class="secondary" data-action data-extend="120">+2 min</button>
            <button class="danger" data-action id="end">End game</button>
          </div>
          <div class="qr-wrap" style="margin-top:20px"><canvas id="qr"></canvas></div>
          <p class="muted">Late joiners: room <b>${esc(s.code)}</b></p>
        </div>
        <div class="card">
          <h2>Progress</h2>
          <div class="stats" id="stats"></div>
          <h3 style="margin-top:20px">Live standings (host only)</h3>
          <div class="ranking" id="ranking"></div>
        </div>
      </div>`;
    QRCode.toCanvas($<HTMLCanvasElement>('#qr')!, playerUrl(s.code), { width: 320, margin: 1 });
    app.querySelectorAll<HTMLButtonElement>('[data-extend]').forEach((b) =>
      b.addEventListener('click', () =>
        act(() => api.extend(session!.code, session!.hostToken, Number(b.dataset.extend))),
      ),
    );
    armConfirm($<HTMLButtonElement>('#end')!, 'Tap again to end', () =>
      act(() => api.end(session!.code, session!.hostToken)),
    );
  } else if (s.status === 'judging') {
    app.innerHTML = `${header()}
      <div class="card">
        <div class="row spread">
          <h2>Judging</h2>
          <div class="row"><button class="big" data-action id="reveal">Reveal winners</button></div>
        </div>
        <div class="stats" id="stats"></div>
        <p class="muted" id="reveal-note"></p>
      </div>
      <div class="grid2" style="margin-top:24px">
        <div class="card"><h2>Preview ranking</h2><div class="ranking" id="ranking" style="columns:1"></div></div>
        <div class="card">
          <div class="row spread"><h2>Submissions</h2>
            <div class="row">
              <button class="secondary${reviewFilter === 'attention' ? ' active' : ''}" id="f-attention" aria-pressed="${reviewFilter === 'attention'}">Needs attention</button>
              <button class="secondary${reviewFilter === 'all' ? ' active' : ''}" id="f-all" aria-pressed="${reviewFilter === 'all'}">All</button>
            </div></div>
          <div id="subs"></div>
        </div>
      </div>`;
    const setFilter = (f: typeof reviewFilter) => {
      reviewFilter = f;
      lastSubsSig = '';
      for (const [id, v] of [['#f-attention', 'attention'], ['#f-all', 'all']] as const) {
        $(id)!.classList.toggle('active', f === v);
        $(id)!.setAttribute('aria-pressed', String(f === v));
      }
      renderSubs();
    };
    $('#f-attention')!.addEventListener('click', () => setFilter('attention'));
    $('#f-all')!.addEventListener('click', () => setFilter('all'));
    $('#reveal')!.addEventListener('click', () => {
      const open = lastBoard ? lastBoard.pendingCount + lastBoard.failedCount + lastBoard.reviewCount : 0;
      if (open === 0) return act(() => api.reveal(session!.code, session!.hostToken));
      const btn = $<HTMLButtonElement>('#reveal')!;
      if (btn.dataset.armed) {
        delete btn.dataset.armed;
        return act(() => api.reveal(session!.code, session!.hostToken, true));
      }
      btn.dataset.armed = '1';
      btn.textContent = `Reveal anyway (${open} unscored count as 0)`;
      setTimeout(() => { delete btn.dataset.armed; btn.textContent = 'Reveal winners'; }, 4000);
    });
  } else {
    app.innerHTML = `${header()}
      <h1 style="text-align:center;margin-top:12px">🎄 And the winners are… 🎄</h1>
      <div class="podium" id="podium"></div>
      <div class="card"><h2>Full ranking</h2><div class="ranking" id="ranking"></div></div>`;
    snow();
  }
  armConfirm($<HTMLButtonElement>('#leave')!, 'Tap again: forget this game', () => {
    saveSession(null);
    renderSetup();
  });
}

function updateDynamic() {
  const s = state!;
  if (s.status === 'lobby') {
    $('#player-count')!.textContent = String(s.players.length);
    const box = $('#players')!;
    const have = new Set([...box.children].map((c) => (c as HTMLElement).dataset.id));
    for (const p of s.players) {
      if (have.has(p.id)) continue;
      const span = document.createElement('span');
      span.dataset.id = p.id;
      span.textContent = p.nickname;
      box.appendChild(span);
    }
  }
  updateCountdown();
}

function updateCountdown() {
  const el = $('#countdown');
  if (!el || !state?.endAt || !state.startAt) return;
  const now = serverNow();
  const note = $('#countdown-note')!;
  if (now < state.startAt) {
    el.textContent = `Starting in ${Math.ceil((state.startAt - now) / 1000)}`;
    note.textContent = '';
    return;
  }
  const left = Math.max(0, state.endAt - now);
  const m = Math.floor(left / 60000);
  const sec = Math.floor((left % 60000) / 1000);
  el.textContent = `${m}:${String(sec).padStart(2, '0')}`;
  el.classList.toggle('low', left < 60000);
  note.textContent = left === 0 ? 'Time is up. Waiting for the server to close the game…' : `${state.players.length} players hunting`;
}

// ---------- results, review, reveal ----------
let lastBoard: LeaderboardResponse | null = null;
let lastSubs: HostSubmission[] = [];

async function refreshResults() {
  if (!session || !state) return;
  const wantSubs = state.status !== 'revealed';
  const [board, subs] = await Promise.all([
    api.leaderboard(session.code, session.hostToken),
    wantSubs ? api.submissions(session.code, session.hostToken) : Promise.resolve(null),
  ]);
  lastBoard = board;
  if (subs) lastSubs = subs.submissions;
  renderStats();
  renderRanking();
  if (state.status === 'judging') renderSubs();
  if (state.status === 'revealed') renderPodium();
}

function renderStats() {
  const el = $('#stats');
  if (!el || !lastBoard) return;
  const total = lastSubs.length;
  const scored = lastSubs.filter((s) => s.status === 'scored').length;
  el.innerHTML = [
    ['Players', state!.players.length],
    ['Submissions', total],
    ['Scored', scored],
    ['Pending AI', lastBoard.pendingCount],
    ['Needs review', lastBoard.reviewCount],
    ['Failed', lastBoard.failedCount],
  ]
    .map(([k, v]) => `<div class="stat"><span class="muted">${k}</span><b>${v}</b></div>`)
    .join('');
  const note = $('#reveal-note');
  if (note) {
    const open = lastBoard.pendingCount + lastBoard.failedCount + lastBoard.reviewCount;
    note.textContent = open
      ? `${open} submissions are not scored yet. Score failed and review items below, or reveal anyway.`
      : 'Everything is scored. Ready to reveal.';
  }
}

function renderRanking() {
  const el = $('#ranking');
  if (!el || !lastBoard) return;
  const rows = state!.status === 'revealed' ? lastBoard.rows.slice(3) : lastBoard.rows;
  const offset = state!.status === 'revealed' ? 3 : 0;
  el.innerHTML = rows.length
    ? rows
        .map(
          (r, i) =>
            `<div><span class="pos">${i + 1 + offset}.</span><span>${esc(r.nickname)}</span><span class="muted">${r.completed} done</span><span class="pts">${r.score}</span></div>`,
        )
        .join('')
    : '<p class="muted">No scores yet.</p>';
}

function renderPodium() {
  const el = $('#podium');
  if (!el || !lastBoard) return;
  const [a, b, c] = lastBoard.rows;
  const place = (r: typeof a | undefined, cls: string, medal: string) =>
    r
      ? `<div class="place ${cls}"><div class="medal">${medal}</div><div class="name">${esc(r.nickname)}</div><div class="score">${r.score} pts</div><div class="muted">${r.completed} challenges</div></div>`
      : `<div></div>`;
  el.innerHTML = place(b, 'p2', '🥈') + place(a, 'p1', '🥇') + place(c, 'p3', '🥉');
}

function renderSubs() {
  const el = $('#subs');
  if (!el) return;
  // Don't clobber a score the host is typing.
  if (el.contains(document.activeElement)) return;
  const list = lastSubs
    .filter((s) => reviewFilter === 'all' || s.status !== 'scored')
    .sort((a, b) => a.submittedAt - b.submittedAt);
  const sig = reviewFilter + JSON.stringify(list.map((s) => [s.id, s.status, s.score]));
  if (sig === lastSubsSig) return;
  lastSubsSig = sig;
  if (!list.length) {
    el.innerHTML = `<p class="muted">${reviewFilter === 'attention' ? 'Nothing needs attention.' : 'No submissions.'}</p>`;
    return;
  }
  el.innerHTML = `<table><thead><tr><th>Player / challenge</th><th>Evidence</th><th>Status</th><th>Score</th></tr></thead><tbody>
    ${list
      .map(
        (s) => `<tr data-id="${esc(s.id)}">
        <td><b>${esc(s.nickname)}</b><br/><span class="muted">${esc(challengeTitles.get(s.challengeId) ?? s.challengeId)}</span></td>
        <td>${s.hasPhoto ? `<button class="secondary" data-photo="${esc(s.id)}">Load photo</button>` : ''}
            ${s.answer != null ? `<div>“${esc(s.answer)}”</div>` : ''}
            ${s.reason ? `<div class="muted">${esc(s.reason)}</div>` : ''}</td>
        <td><span class="pill ${s.status}">${s.status}${s.overridden ? ' · set by host' : ''}</span></td>
        <td><div class="row"><input type="number" min="0" max="100" value="${s.score ?? ''}" placeholder="0–100" />
            <button class="secondary" data-save="${esc(s.id)}">Save</button></div></td>
      </tr>`,
      )
      .join('')}</tbody></table>`;
  el.querySelectorAll<HTMLButtonElement>('[data-photo]').forEach((b) => {
    if (photoUrls.has(b.dataset.photo!)) loadPhoto(b);
    else b.addEventListener('click', () => loadPhoto(b));
  });
  el.querySelectorAll<HTMLButtonElement>('[data-save]').forEach((b) =>
    b.addEventListener('click', async () => {
      const input = b.parentElement!.querySelector<HTMLInputElement>('input')!;
      const score = Number(input.value);
      if (input.value === '' || !(score >= 0 && score <= 100)) return showError('Score must be 0 to 100.');
      b.disabled = true;
      try {
        await api.overrideScore(session!.code, session!.hostToken, b.dataset.save!, { score });
        input.blur();
        lastSubsSig = '';
        await refreshResults();
        showError(null);
      } catch (e) {
        showError(`Could not save score: ${errMsg(e)}`);
        b.disabled = false;
      }
    }),
  );
}

const photoUrls = new Map<string, string>();
async function loadPhoto(btn: HTMLButtonElement) {
  const id = btn.dataset.photo!;
  btn.disabled = true;
  try {
    const url = photoUrls.get(id) ?? (await api.photoUrl(session!.code, session!.hostToken, id));
    photoUrls.set(id, url);
    const img = document.createElement('img');
    img.className = 'thumb';
    img.src = url;
    img.alt = 'Submitted photo';
    img.addEventListener('click', () => {
      const lb = document.createElement('div');
      lb.className = 'lightbox';
      lb.innerHTML = `<img src="${url}" alt="Submitted photo" />`;
      lb.addEventListener('click', () => lb.remove());
      document.body.appendChild(lb);
    });
    btn.replaceWith(img);
  } catch (e) {
    showError(`Could not load photo: ${errMsg(e)}`);
    btn.disabled = false;
  }
}

function snow() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = document.createElement('div');
  box.className = 'snow';
  box.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 60; i++) {
    const f = document.createElement('i');
    f.textContent = i % 3 ? '❄' : '✦';
    f.style.left = `${Math.random() * 100}vw`;
    f.style.fontSize = `${10 + Math.random() * 24}px`;
    f.style.animationDuration = `${4 + Math.random() * 6}s`;
    f.style.animationDelay = `${Math.random() * 3}s`;
    box.appendChild(f);
  }
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 12000);
}

// ---------- boot ----------
loadSession() ? startGameView() : renderSetup();
