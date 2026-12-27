import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { GameError, act, addPlayer, botJudge, newGame, removePlayer, seatNamed, setConnected, view } from './game.js';
import { memoryStore, redisStore } from './store.js';
// imported, not read from disk, so Vercel bundles them
import dark from './data/dark.json' with { type: 'json' };
import official from './data/cards.json' with { type: 'json' };

const PUBLIC = join(import.meta.dirname, 'public');
const MAX_BODY = 4096;
const ROOM_TTL = 3600; // seconds without a write before a room is forgotten
const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
};
// vercel.json repeats these for the files Vercel serves itself.
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', // the state URL carries the token
  'Cross-Origin-Resource-Policy': 'same-origin',
};
// Vercel sets x-real-ip itself; anywhere else a client could forge it.
const clientIp = (req) => (process.env.VERCEL && req.headers['x-real-ip']) || req.socket.remoteAddress;

// There are no timers: a function may be frozen between requests, so time passes when someone polls.
// awayMs: silent this long counts as disconnected. dropMs/joinMs: when an absent seat is freed.
export function createServer({ deck, store = memoryStore(), awayMs = 20_000, dropMs = 300_000, joinMs = 60_000, botMs = 1500, seenMs = 8000, perMinute = 20 }) {
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  // Applies what became due since the last request. Returns true if the room changed.
  function tick(room, now) {
    const g = room.game;
    let changed = false;
    for (const [token, seat] of Object.entries(room.seats)) {
      const idle = now - seat.seen;
      if (!g.players.some((p) => p.id === seat.id)) delete room.seats[token];
      else if (idle > (seat.fresh ? joinMs : dropMs)) { removePlayer(g, seat.id); delete room.seats[token]; }
      else if (idle <= awayMs || !setConnected(g, seat.id, false)) continue;
      changed = true;
    }
    if (g.phase === 'judge' && g.players.find((p) => p.id === g.czar)?.bot) {
      if (!room.judgeAt) { room.judgeAt = now + botMs; changed = true; }
      else if (now >= room.judgeAt) { botJudge(g); room.judgeAt = 0; changed = true; }
    } else if (room.judgeAt) { room.judgeAt = 0; changed = true; }
    return changed;
  }

  // Read, change, write back only if nobody else wrote in between; otherwise start over.
  // change() returns [result, dirty]. A room with no humans left is deleted.
  // token: the caller's seat counts as present before anything is judged overdue.
  async function update(code, change, token) {
    if (typeof code !== 'string' || !/^[A-Z0-9]{5}$/i.test(code)) throw new GameError('no such room', 404);
    const key = `room:${code.toUpperCase()}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      const old = await store.get(key);
      if (old === null) throw new GameError('no such room', 404);
      const room = JSON.parse(old);
      room.game.deck = deck;
      const now = Date.now();
      let ticked = false;
      const me = typeof token === 'string' && Object.hasOwn(room.seats, token) ? room.seats[token] : null;
      if (me) {
        if (me.fresh || now - me.seen > seenMs) { Object.assign(me, { seen: now, fresh: false }); ticked = true; }
        ticked = setConnected(room.game, me.id, true) || ticked;
      }
      ticked = tick(room, now) || ticked;
      const [result, dirty] = change(room, now);
      const settled = dirty && tick(room, now); // the move may have made a bot the czar, or emptied a seat
      if (!ticked && !dirty && !settled) return result();
      delete room.game.deck;
      const next = Object.keys(room.seats).length ? JSON.stringify(room) : null;
      room.game.deck = deck;
      if (await store.swap(key, old, next, ROOM_TTL)) return result();
      await new Promise((done) => setTimeout(done, Math.random() * 30 * (attempt + 1)));
    }
    throw new GameError('the room is busy, try again', 503);
  }

  function sit(room, name, now) {
    let player = seatNamed(room.game, name);
    if (player && !player.bot && !player.connected) {
      // Same name as an away player: hand that seat back and revoke its old token. A connected seat is never taken.
      for (const [old, seat] of Object.entries(room.seats)) if (seat.id === player.id) delete room.seats[old];
      setConnected(room.game, player.id, true);
    } else player = addPlayer(room.game, name);
    const token = randomBytes(18).toString('base64url');
    room.seats[token] = { id: player.id, seen: now, fresh: true };
    return { room: room.code, token };
  }

  const seatOf = (room, token) => {
    if (typeof token !== 'string' || !Object.hasOwn(room.seats, token)) throw new GameError('bad token', 403);
    return room.seats[token];
  };

  const throttle = async (ip) => {
    if (Number(await store.get(`hits:${ip}`)) >= perMinute) throw new GameError('too many tries, wait a minute', 429);
  };

  const post = {
    async '/api/create'({ name }, ip) {
      await throttle(ip);
      await store.incr(`hits:${ip}`, 60);
      for (;;) {
        const code = Array.from({ length: 5 }, () => CODE[randomInt(CODE.length)]).join('');
        const room = { code, game: newGame(deck), seats: {}, judgeAt: 0 };
        const result = sit(room, name, Date.now()); // throws on a bad name before anything is stored
        delete room.game.deck;
        if (await store.swap(`room:${code}`, null, JSON.stringify(room), ROOM_TTL)) return result;
      }
    },
    async '/api/join'({ room: code, name }, ip) {
      await throttle(ip);
      try {
        return await update(code, (room, now) => {
          const result = sit(room, name, now);
          return [() => result, true];
        });
      } catch (err) {
        if (err instanceof GameError) await store.incr(`hits:${ip}`, 60);
        throw err;
      }
    },
    '/api/action': (data) => update(data.room, (room) => {
      act(room.game, seatOf(room, data.token).id, data);
      return [() => ({ ok: true }), true];
    }, data.token),
  };

  // The browser polls this. It writes only when something is due, to spare database commands.
  const state = (query) => update(query.get('room'), (room) => {
    const { id } = seatOf(room, query.get('token'));
    return [() => ({ room: room.code, ...view(room.game, id) }), false];
  }, query.get('token'));

  async function body(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk); // drain the rest so the client can read the 413
    }
    if (size > MAX_BODY) throw new GameError('body too large', 413);
    let data;
    try { data = JSON.parse(Buffer.concat(chunks)); } catch { throw new GameError('invalid JSON'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new GameError('expected a JSON object');
    return data;
  }

  async function serveFile(res, path) {
    const file = resolve(PUBLIC, '.' + (path === '/' ? '/index.html' : decodeURIComponent(path)));
    if (!file.startsWith(PUBLIC + sep)) return json(res, 404, { error: 'not found' });
    let data;
    try { data = await readFile(file); } catch { return json(res, 404, { error: 'not found' }); }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  }

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    try {
      // Not new URL(req.url, base): "//x" would be read as a host.
      const [path, ...query] = req.url.split('?');
      if (req.method === 'POST' && Object.hasOwn(post, path)) return json(res, 200, await post[path](await body(req), clientIp(req)));
      if (req.method === 'GET' && path === '/api/state') return json(res, 200, await state(new URLSearchParams(query.join('?'))));
      if (req.method === 'GET' && !path.startsWith('/api/')) return await serveFile(res, path);
      json(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof GameError) return json(res, err.status, { error: err.message });
      if (err instanceof URIError) return json(res, 400, { error: 'bad path' });
      if (req.destroyed && !req.complete) return; // client aborted mid-body
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: 'server error' });
      else res.destroy();
    }
  });

  server.maxConnections = 1024;
  server.requestTimeout = server.headersTimeout = 10_000;
  server.stop = () => new Promise((done) => { server.close(done); server.closeAllConnections(); });
  return server;
}

const { KV_REST_API_URL: url, KV_REST_API_TOKEN: token, DECK } = process.env;
// DECK=cards plays the official deck instead
const server = createServer({ deck: DECK === 'cards' ? official : dark, store: url ? redisStore(url, token) : memoryStore() });
export default server; // Vercel serves this

if (import.meta.main) {
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`Horrible Hands on http://localhost:${port}`));
}
