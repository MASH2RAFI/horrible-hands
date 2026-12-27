import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { act, addPlayer, botJudge, newGame, removePlayer, setConnected, view } from './game.js';
import { createServer } from './server.js';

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

async function serve(t, opts) {
  const server = createServer({ deck, ...opts });
  await new Promise((done) => server.listen(0, done));
  t.after(() => server.stop());
  const base = `http://localhost:${server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(`${base}/api/${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, ...await res.json() };
  };
  const listen = async ({ room, token }) => {
    const abort = new AbortController();
    const res = await fetch(`${base}/api/events?room=${room}&token=${token}`, { signal: abort.signal });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    const until = async (ok) => {
      for (;;) {
        const end = buf.indexOf('\n\n');
        if (end < 0) {
          const { value, done } = await reader.read();
          assert.ok(!done, 'stream ended early');
          buf += value;
          continue;
        }
        const msg = buf.slice(0, end);
        buf = buf.slice(end + 2);
        if (msg.startsWith('data: ') && ok(JSON.parse(msg.slice(6)))) return JSON.parse(msg.slice(6));
      }
    };
    return { until, close: () => abort.abort() };
  };
  return { server, base, post, listen };
}

test('HTTP: input validation, static safety, headers', async (t) => {
  const { base, post, server } = await serve(t);
  for (const name of [undefined, 5, '', '   ', 'x'.repeat(21), 'a\nb']) {
    assert.equal((await post('create', { name })).status, 400, String(name));
  }
  assert.equal(server.rooms.size, 0);
  for (const body of ['nope', 'null', '[]']) assert.equal((await post('create', body)).status, 400);
  assert.equal((await post('create', { name: 'x'.repeat(10_000) })).status, 413);
  const me = await post('create', { name: 'ann' });
  assert.ok(me.token.length >= 20);
  assert.equal((await post('join', { room: 'ZZZZZZ', name: 'b' })).status, 404);
  assert.equal((await post('join', { room: ['x'], name: 'b' })).status, 404);
  assert.equal((await post('action', { ...me, token: 'bad', type: 'start' })).status, 403);
  assert.equal((await post('action', { room: me.room, type: 'start' })).status, 403);
  assert.equal((await post('action', { ...me, type: 'start' })).status, 400); // 1 seat
  assert.equal((await post('action', { ...me, type: '__proto__' })).status, 400);
  const bob = await post('join', { room: me.room.toLowerCase(), name: 'bob' });
  assert.equal((await post('action', { ...bob, type: 'addBot' })).status, 403);
  assert.equal((await post('__proto__', {})).status, 404);
  assert.equal((await fetch(`${base}/api/events?room=${me.room}&token=bad`)).status, 403);

  // raw requests: fetch would normalise the dots away
  const raw = (path) => new Promise((done) => http.get(base, { path }, (res) => { res.resume(); done(res); }));
  for (const path of ['/../server.js', '/%2e%2e%2fserver.js', '/..%2fdata%2fcards.json', '//server.js']) {
    assert.equal((await raw(path)).statusCode, 404, path);
  }
  assert.equal((await raw('/%zz')).statusCode, 400);
  assert.match((await raw('/nothing')).headers['content-security-policy'], /default-src 'self'/);
});

test('HTTP: a solo game over SSE, private hands, bot czar, leave deletes the room', async (t) => {
  const { post, listen, server } = await serve(t, { botMs: 10 });
  const me = await post('create', { name: 'ann' });
  const sse = await listen(me);
  for (let i = 0; i < 2; i++) await post('action', { ...me, type: 'addBot' });
  await post('action', { ...me, type: 'start' });
  let s = await sse.until((x) => x.phase === 'judge');
  assert.equal(s.room, me.room);
  assert.equal(s.hand.length, 10);
  assert.ok(!JSON.stringify(s).includes(me.token) && !('by' in s.submissions[0]));
  await post('action', { ...me, type: 'judge', index: 0 });
  await post('action', { ...me, type: 'next' });
  s = await sse.until((x) => x.phase === 'play');
  assert.notEqual(s.czar, s.you);
  await post('action', { ...me, type: 'submit', cards: [0] });
  await sse.until((x) => x.phase === 'result');
  assert.equal((await post('action', { ...me, type: 'leave' })).ok, true);
  assert.equal(server.rooms.size, 0);
});

test('HTTP: dropped stream hands on host, then frees the seat and room', async (t) => {
  const { post, listen, server } = await serve(t, { graceMs: 30, dropMs: 200, joinMs: 200 });
  const ann = await post('create', { name: 'ann' });
  const bob = await post('join', { room: ann.room, name: 'bob' });
  const a = await listen(ann);
  const b = await listen(bob);
  a.close();
  const s = await b.until((x) => x.host === x.you);
  assert.equal(s.players[0].connected, false);
  await b.until((x) => x.players.length === 1);
  b.close();
  while (server.rooms.size) await new Promise((done) => setTimeout(done, 20));
});

test('HTTP: evicted and stalled streams are destroyed, never crash the heartbeat', async (t) => {
  const { post, listen, server } = await serve(t, { beatMs: 5 });
  const me = await post('create', { name: 'ann' });
  const bob = await post('join', { room: me.room, name: 'bob' });
  const stream = ({ token }) => [...server.rooms.get(me.room).seats.get(token).streams][0];
  const wait = () => new Promise((done) => setTimeout(done, 40));
  for (const who of [me, bob]) await listen(who);
  const [a, b] = [stream(me), stream(bob)];
  a.socket.cork(); // a reader that stopped reading
  a.write('x'.repeat(70_000));
  await wait();
  assert.ok(a.destroyed, 'over the buffer cap');
  b.socket._write = b.socket._writev = () => {}; // writes that never complete (cork() would be undone by end())
  await post('action', { ...bob, type: 'leave' }); // end() here used to crash at the next heartbeat
  await wait();
  assert.ok(b.destroyed);
});

test('HTTP: per-IP limit on create and failed join, and server caps', async (t) => {
  const { post, server } = await serve(t, { perMinute: 3 });
  const me = await post('create', { name: 'ann' });
  assert.equal((await post('join', { room: me.room, name: 'bob' })).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await post('join', { room: 'ZZZZZ', name: 'x' })).status, 404);
  assert.equal((await post('join', { room: me.room, name: 'cat' })).status, 429);
  assert.equal((await post('create', { name: 'dan' })).status, 429);
  assert.deepEqual([server.maxConnections, server.requestTimeout], [1024, 10_000]);
});

test('HTTP: an away player reclaims their seat by name; a connected one cannot be taken', async (t) => {
  const { post, listen, server } = await serve(t, { graceMs: 20 });
  const ann = await post('create', { name: 'ann' });
  const bob = await post('join', { room: ann.room, name: 'bob' });
  const a = await listen(ann);
  const b = await listen(bob);
  assert.equal((await post('join', { room: ann.room, name: 'Bob' })).status, 400);
  b.close();
  await a.until((x) => x.players[1]?.connected === false);
  const again = await post('join', { room: ann.room, name: 'Bob' });
  assert.equal(again.status, 200);
  assert.equal((await post('action', { ...bob, type: 'leave' })).status, 403);
  assert.equal(server.rooms.get(ann.room).game.players.length, 2);
  a.close();
});
