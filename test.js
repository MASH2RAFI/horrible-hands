import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { act, addPlayer, botJudge, newGame, removePlayer, setConnected, view } from './game.js';
import { createServer } from './server.js';
import { memoryStore } from './store.js';

const deck = {
  black: [{ text: 'A _____', pick: 1 }],
  white: Array.from({ length: 200 }, (_, i) => `card ${i}`),
};
const pick2 = { ...deck, black: [{ text: '_____ and _____', pick: 2 }] };

function table(n, bots = 0, d = deck) {
  const g = newGame(d);
  for (let i = 0; i < n; i++) addPlayer(g, `p${i}`);
  for (let i = 0; i < bots; i++) act(g, g.host, { type: 'addBot' });
  return g;
}
const start = (g) => act(g, g.host, { type: 'start' });
const submit = (g, id) => act(g, id, { type: 'submit', cards: [...Array(g.black.pick).keys()] });
const playOut = (g) => {
  for (const p of g.players) if (g.phase === 'play' && p.id !== g.czar && !p.bot) submit(g, p.id);
};

test('pick 2 keeps read order; bad submissions rejected', () => {
  const g = table(3, 0, pick2);
  start(g);
  const [, a, b] = g.players;
  const want = [a.hand[4], a.hand[1]];
  for (const cards of [[1], [1, 1], [0, 10], [0, -1], [0, 1.5], ['0', 1], 'no', undefined]) {
    assert.throws(() => act(g, a.id, { type: 'submit', cards }), /different cards/);
  }
  assert.throws(() => submit(g, g.czar), /czar/);
  act(g, a.id, { type: 'submit', cards: [4, 1] });
  assert.equal(a.hand.length, 8);
  assert.throws(() => submit(g, a.id), /already/);
  assert.equal(view(g, b.id).submissions, null);
  submit(g, b.id);
  assert.equal(g.phase, 'judge');
  assert.ok(view(g, b.id).submissions.some((s) => s.join() === want.join()));
  assert.throws(() => act(g, a.id, { type: 'judge', index: 0 }), /czar only/);
  for (const index of [-1, 2, 0.5, '0']) assert.throws(() => act(g, g.czar, { type: 'judge', index }), /bad index/);
  act(g, g.czar, { type: 'judge', index: 0 });
  assert.equal(g.phase, 'result');
  act(g, a.id, { type: 'next' });
  assert.ok(g.players.every((p) => p.hand.length === 10));
});

test('czar rotates among humans, skipping bots; 7 points ends; start resets', () => {
  const g = table(3, 1);
  start(g);
  const czars = [];
  while (g.phase !== 'over') {
    if (g.phase === 'result') act(g, g.host, { type: 'next' });
    czars.push(g.czar);
    playOut(g);
    act(g, g.czar, { type: 'judge', index: 0 });
  }
  assert.deepEqual(czars.slice(0, 4), [1, 2, 3, 1]);
  assert.equal(Math.max(...g.players.map((p) => p.score)), 7);
  start(g);
  assert.ok(g.round === 1 && g.players.every((p) => p.score === 0 && p.hand.length >= 9));
});

test('solo: bots take the czar seat and judge', () => {
  const g = table(1, 2);
  start(g);
  const me = g.players[0].id;
  assert.equal(g.czar, me);
  assert.equal(g.phase, 'judge'); // bots submitted at once
  assert.equal(botJudge(g), false);
  act(g, me, { type: 'judge', index: 1 });
  act(g, me, { type: 'next' });
  assert.ok(g.players.find((p) => p.id === g.czar).bot);
  submit(g, me);
  assert.equal(g.phase, 'judge');
  assert.equal(botJudge(g), true);
});

test('submitter leaving or disconnecting is not waited for', () => {
  for (const gone of [removePlayer, (g, id) => setConnected(g, id, false)]) {
    const g = table(4);
    start(g);
    submit(g, 2);
    submit(g, 3);
    gone(g, 4);
    assert.equal(g.phase, 'judge');
    assert.equal(g.submissions.length, 2);
  }
});

test('czar gone: next czar, round restarts, cards returned', () => {
  for (const gone of [removePlayer, (g, id) => setConnected(g, id, false)]) {
    for (const submits of [1, 3]) { // during play and during judge
      const g = table(4);
      start(g);
      for (const id of [2, 3, 4].slice(0, submits)) submit(g, id);
      gone(g, 1);
      assert.deepEqual([g.phase, g.czar, g.round, g.submissions.length], ['play', 2, 1, 0]);
      assert.ok(g.players.filter((p) => p.connected).every((p) => p.hand.length === 10));
    }
  }
});

test('host is handed on; nobody left to submit falls back to lobby', () => {
  const g = table(3);
  setConnected(g, 1, false);
  assert.equal(g.host, 2);
  setConnected(g, 1, true);
  assert.equal(g.host, 2);
  removePlayer(g, 2);
  assert.equal(g.host, 1);
  addPlayer(g, 'x');
  start(g);
  act(g, 3, { type: 'leave' });
  act(g, 4, { type: 'leave' });
  assert.equal(g.phase, 'lobby');
});

test('departed winner and seat limit', () => {
  const g = table(3);
  start(g);
  playOut(g);
  removePlayer(g, 2);
  removePlayer(g, 3);
  act(g, 1, { type: 'judge', index: 0 });
  assert.equal(g.phase, 'result');
  const full = table(1, 11);
  assert.throws(() => addPlayer(full, 'late'), /full/);
});

test('one connected human: bots take turns judging', () => {
  const g = table(2, 1);
  setConnected(g, 2, false);
  start(g);
  const czars = [];
  for (let i = 0; i < 4; i++) {
    czars.push(g.czar);
    playOut(g);
    if (!botJudge(g)) act(g, g.czar, { type: 'judge', index: 0 });
    act(g, 1, { type: 'next' });
  }
  assert.deepEqual(czars, [1, 3, 1, 3]);
});

test('duplicate names rejected; departed winner keeps a name; lobby says why', () => {
  const g = table(3);
  assert.throws(() => addPlayer(g, ' P1 '), /taken/);
  start(g);
  playOut(g);
  removePlayer(g, 2);
  act(g, 1, { type: 'judge', index: g.submissions.findIndex((s) => s.by === 2) });
  assert.equal(view(g, 1).winner.name, 'p1');
  removePlayer(g, 3);
  act(g, 1, { type: 'next' });
  assert.deepEqual([g.phase, /not enough/.test(view(g, 1).notice)], ['lobby', true]);
});

test('card data: counts, and blanks agree with pick', () => {
  const { black, white } = JSON.parse(readFileSync(new URL('./data/cards.json', import.meta.url), 'utf8'));
  assert.deepEqual([black.length, white.length, new Set(white).size], [100, 500, 500]);
  for (const c of black) {
    const blanks = c.text.split('_____').length - 1;
    assert.ok(blanks ? blanks === c.pick : c.pick === 1, c.text);
  }
  assert.equal(black.filter((c) => c.pick === 3).length, 1);
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function serve(t, opts) {
  const store = memoryStore();
  const server = createServer({ deck, store, ...opts });
  await new Promise((done) => server.listen(0, done));
  t.after(() => server.stop());
  const base = `http://localhost:${server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(`${base}/api/${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  const poll = async ({ room, token }) => {
    const res = await fetch(`${base}/api/state?room=${room}&token=${token}`);
    return { status: res.status, ...await res.json() };
  };
  return { base, post, poll, store };
}

test('HTTP: input validation, static safety, headers', async (t) => {
  const { base, post, poll, store } = await serve(t);
  for (const name of [undefined, 5, '', '   ', 'x'.repeat(21), 'a\nb']) {
    assert.equal((await post('create', { name })).status, 400, String(name));
  }
  assert.equal([...store.data.keys()].filter((k) => k.startsWith('room:')).length, 0);
  for (const body of ['nope', 'null', '[]']) assert.equal((await post('create', body)).status, 400);
  assert.equal((await post('create', { name: 'x'.repeat(10_000) })).status, 413);
  const me = await post('create', { name: 'ann' });
  assert.ok(me.token.length >= 20);
  assert.equal((await post('join', { room: 'ZZZZZ', name: 'b' })).status, 404);
  assert.equal((await post('join', { room: ['x'], name: 'b' })).status, 404);
  for (const token of ['bad', '__proto__', 'constructor', undefined]) {
    assert.equal((await post('action', { room: me.room, token, type: 'start' })).status, 403, token);
  }
  assert.equal((await post('action', { ...me, type: 'start' })).status, 400); // 1 seat
  assert.equal((await post('action', { ...me, type: '__proto__' })).status, 400);
  const bob = await post('join', { room: me.room.toLowerCase(), name: 'bob' });
  assert.equal((await post('action', { ...bob, type: 'addBot' })).status, 403);
  assert.equal((await post('__proto__', {})).status, 404);
  assert.equal((await poll({ ...me, token: 'bad' })).status, 403);

  // raw requests: fetch would normalise the dots away
  const raw = (path) => new Promise((done) => http.get(base, { path }, (res) => { res.resume(); done(res); }));
  for (const path of ['/../server.js', '/%2e%2e%2fserver.js', '/..%2fdata%2fcards.json', '//server.js']) {
    assert.equal((await raw(path)).statusCode, 404, path);
  }
  assert.equal((await raw('/%zz')).statusCode, 400);
  assert.match((await raw('/nothing')).headers['content-security-policy'], /default-src 'self'/);
});

test('HTTP: a solo game by polling, private hands, bot czar, leave deletes the room', async (t) => {
  const { post, poll, store } = await serve(t, { botMs: 10 });
  const me = await post('create', { name: 'ann' });
  for (let i = 0; i < 2; i++) await post('action', { ...me, type: 'addBot' });
  await post('action', { ...me, type: 'start' });
  let s = await poll(me);
  assert.equal(s.phase, 'judge');
  assert.equal(s.room, me.room);
  assert.equal(s.hand.length, 10);
  assert.ok(!JSON.stringify(s).includes(me.token) && !('by' in s.submissions[0]));
  await post('action', { ...me, type: 'judge', index: 0 });
  await post('action', { ...me, type: 'next' });
  s = await poll(me);
  assert.notEqual(s.czar, s.you);
  await post('action', { ...me, type: 'submit', cards: [0] });
  await sleep(20);
  assert.equal((await poll(me)).phase, 'result');
  assert.equal((await post('action', { ...me, type: 'leave' })).ok, true);
  assert.equal(await store.get(`room:${me.room}`), null);
});

test('HTTP: simultaneous joins do not overwrite each other', async (t) => {
  const { post, poll } = await serve(t);
  const me = await post('create', { name: 'ann' });
  const joined = await Promise.all(Array.from({ length: 8 }, (_, i) => post('join', { room: me.room, name: `p${i}` })));
  assert.deepEqual(joined.map((j) => j.status), Array(8).fill(200));
  assert.equal((await poll(me)).players.length, 9);
});

test('HTTP: a silent player is marked away, hands on host, then loses the seat', async (t) => {
  const { post, poll } = await serve(t, { awayMs: 40, dropMs: 150, joinMs: 150, seenMs: 0 });
  const ann = await post('create', { name: 'ann' });
  const bob = await post('join', { room: ann.room, name: 'bob' });
  await poll(ann);
  await sleep(60);
  let s = await poll(bob);
  assert.equal(s.host, s.you);
  assert.equal(s.players[0].connected, false);
  for (let i = 0; i < 6 && s.players.length > 1; i++) { await sleep(30); s = await poll(bob); }
  assert.equal(s.players.length, 1);
  assert.equal((await poll(ann)).status, 403);
});

test('HTTP: an away player reclaims their seat by name; a connected one cannot be taken', async (t) => {
  const { post, poll } = await serve(t, { awayMs: 40, seenMs: 0 });
  const ann = await post('create', { name: 'ann' });
  const bob = await post('join', { room: ann.room, name: 'bob' });
  await poll(bob);
  assert.equal((await post('join', { room: ann.room, name: 'Bob' })).status, 400);
  await sleep(60);
  await poll(ann);
  const again = await post('join', { room: ann.room, name: 'Bob' });
  assert.equal(again.status, 200);
  assert.equal((await post('action', { ...bob, type: 'leave' })).status, 403);
  assert.equal((await poll(ann)).players.length, 2);
});

test('HTTP: per-IP limit on create and failed join, and server caps', async (t) => {
  const { post } = await serve(t, { perMinute: 3 });
  const me = await post('create', { name: 'ann' });
  assert.equal((await post('join', { room: me.room, name: 'bob' })).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await post('join', { room: 'ZZZZZ', name: 'x' })).status, 404);
  assert.equal((await post('join', { room: me.room, name: 'cat' })).status, 429);
  assert.equal((await post('create', { name: 'dan' })).status, 429);
});
