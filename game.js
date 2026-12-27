// Pure rules: no I/O, no timers.
import { randomInt } from 'node:crypto';

const MAX_SEATS = 12;
const TARGET = 7;
const HAND = 10;

export class GameError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const need = (ok, message, status) => { if (!ok) throw new GameError(message, status); };

const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

export const newGame = (deck) => ({
  deck, whites: [], blacks: [], players: [], nextId: 1, phase: 'lobby', host: null,
  czar: null, round: 0, black: null, submissions: [], winner: null, notice: null,
});

const find = (g, id) => g.players.find((p) => p.id === id);

export const seatNamed = (g, name) => typeof name === 'string'
  ? g.players.find((p) => p.name.toLowerCase() === name.trim().toLowerCase()) : undefined;

export function addPlayer(g, name, bot = false) {
  need(g.players.length < MAX_SEATS, 'room is full');
  if (!bot) {
    need(typeof name === 'string', 'name required');
    name = name.trim();
    need(name.length >= 1 && name.length <= 20 && !/\p{C}/u.test(name), 'name must be 1-20 characters');
    need(!seatNamed(g, name), 'that name is taken');
  }
  const p = { id: g.nextId++, name, bot, score: 0, connected: true, hand: [] };
  g.players.push(p);
  g.host ??= bot ? null : p.id;
  if (g.phase !== 'lobby') deal(g, p);
  if (g.phase === 'play' && bot) { botSubmit(g, p); checkPlay(g); }
  return p;
}

export function removePlayer(g, id) {
  g.players = g.players.filter((p) => p.id !== id);
  // In judge/result the submission stays, so the indices the czar sees never shift.
  if (g.phase === 'play') g.submissions = g.submissions.filter((s) => s.by !== id);
  settle(g);
}

export function setConnected(g, id, connected) {
  const p = find(g, id);
  if (!p || p.connected === connected) return false;
  p.connected = connected;
  settle(g);
  return true;
}

// Called after any membership change so that no round can stall.
function settle(g) {
  const host = find(g, g.host);
  if (!host?.connected) {
    const humans = g.players.filter((p) => !p.bot);
    g.host = (humans.find((p) => p.connected) ?? host ?? humans[0])?.id ?? null;
  }
  if (g.phase !== 'play' && g.phase !== 'judge') return;
  if (!find(g, g.czar)?.connected) { g.round--; startRound(g); }
  else if (g.phase === 'play') checkPlay(g);
}

function deal(g, p) {
  while (p.hand.length < HAND) {
    if (!g.whites.length) {
      const held = new Set([...g.players.flatMap((q) => q.hand), ...g.submissions.flatMap((s) => s.cards)]);
      const free = g.deck.white.filter((c) => !held.has(c));
      g.whites = shuffle(free.length ? free : [...g.deck.white]);
    }
    p.hand.push(g.whites.pop());
  }
}

// Unjudged cards go back to their owners.
function reclaim(g) {
  if (g.phase === 'play' || g.phase === 'judge') {
    for (const s of g.submissions) find(g, s.by)?.hand.push(...s.cards);
  }
  g.submissions = [];
  g.winner = null;
}

function toLobby(g) {
  reclaim(g);
  const notice = 'Back to the lobby: not enough players to finish the round.';
  Object.assign(g, { phase: 'lobby', czar: null, black: null, notice });
}

function startRound(g) {
  reclaim(g);
  const solo = g.players.filter((p) => !p.bot && p.connected).length < 2;
  const eligible = g.players.filter((p) => p.connected && (solo || !p.bot));
  // ids grow in seat order, so this survives the old czar having left.
  const czar = eligible.find((p) => p.id > (g.czar ?? 0)) ?? eligible[0];
  if (!czar) return toLobby(g);
  if (!g.blacks.length) g.blacks = shuffle([...g.deck.black]);
  Object.assign(g, { phase: 'play', czar: czar.id, black: g.blacks.pop(), round: g.round + 1, notice: null });
  for (const p of g.players) deal(g, p);
  for (const p of g.players) if (p.bot && p !== czar) botSubmit(g, p);
  checkPlay(g);
}

const submitted = (g, id) => g.submissions.some((s) => s.by === id);

function botSubmit(g, p) {
  const cards = Array.from({ length: g.black.pick }, () => p.hand.splice(randomInt(p.hand.length), 1)[0]);
  g.submissions.push({ by: p.id, name: p.name, cards });
}

function checkPlay(g) {
  if (g.players.some((p) => p.id !== g.czar && p.connected && !submitted(g, p.id))) return;
  if (!g.submissions.length) return toLobby(g);
  shuffle(g.submissions);
  g.phase = 'judge';
}

function judge(g, index) {
  need(Number.isInteger(index) && index >= 0 && index < g.submissions.length, 'bad index');
  const { by, name } = g.submissions[index];
  const winner = find(g, by); // may have left, so the name travels with the submission
  g.winner = { playerId: by, name, index };
  if (winner) winner.score++;
  g.phase = winner?.score >= TARGET ? 'over' : 'result';
}

export function botJudge(g) {
  if (g.phase !== 'judge' || !find(g, g.czar)?.bot) return false;
  judge(g, randomInt(g.submissions.length));
  return true;
}

export function act(g, id, a) {
  const p = find(g, id);
  need(p, 'not in this room', 403);
  switch (a.type) {
    case 'start':
      need(id === g.host, 'host only', 403);
      need(g.phase === 'lobby' || g.phase === 'over', 'game already running');
      need(g.players.length >= 3, 'need at least 3 players');
      Object.assign(g, { czar: null, round: 0, whites: [], blacks: [] });
      for (const q of g.players) { q.score = 0; q.hand = []; }
      return startRound(g);
    case 'addBot': {
      need(id === g.host, 'host only', 403);
      let n = 1;
      while (g.players.some((q) => q.name === `Bot ${n}`)) n++;
      return void addPlayer(g, `Bot ${n}`, true);
    }
    case 'submit': {
      need(g.phase === 'play', 'not accepting cards now');
      need(id !== g.czar, 'the czar does not submit');
      need(!submitted(g, id), 'already submitted');
      const c = a.cards;
      need(Array.isArray(c) && c.length === g.black.pick && new Set(c).size === c.length
        && c.every((i) => Number.isInteger(i) && i >= 0 && i < p.hand.length), `pick ${g.black.pick} different cards`);
      g.submissions.push({ by: id, name: p.name, cards: c.map((i) => p.hand[i]) });
      p.hand = p.hand.filter((_, i) => !c.includes(i));
      return checkPlay(g);
    }
    case 'judge':
      need(g.phase === 'judge', 'nothing to judge');
      need(id === g.czar, 'czar only', 403);
      return judge(g, a.index);
    case 'next':
      need(g.phase === 'result', 'round not finished');
      return startRound(g);
    case 'leave':
      return removePlayer(g, id);
    default:
      throw new GameError('unknown action');
  }
}

export function view(g, id) {
  const reveal = g.phase === 'judge' || g.phase === 'result' || g.phase === 'over';
  return {
    phase: g.phase, you: id, host: g.host, czar: g.czar, round: g.round, target: TARGET,
    black: g.black,
    hand: find(g, id)?.hand ?? [],
    players: g.players.map((p) => ({
      id: p.id, name: p.name, score: p.score, bot: p.bot,
      submitted: submitted(g, p.id), connected: p.connected,
    })),
    submissions: reveal ? g.submissions.map((s) => s.cards) : null,
    winner: g.winner,
    notice: g.notice,
  };
}
