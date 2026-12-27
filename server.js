import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { GameError, act, addPlayer, botJudge, newGame, removePlayer, seatNamed, setConnected, view } from './game.js';

const PUBLIC = join(import.meta.dirname, 'public');
const MAX_BODY = 4096;
const MAX_ROOMS = 500;
const MAX_STREAMS = 3; // per player
const MAX_BUFFER = 65536; // unread bytes per stream
const CODE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', // the SSE URL carries the token
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// graceMs: a page refresh is not a disconnect. dropMs/joinMs: when an absent seat is freed.
export function createServer({ deck, graceMs = 3000, dropMs = 300_000, joinMs = 60_000, botMs = 1500, beatMs = 20_000, perMinute = 20 }) {
  // shortcut: rooms live in memory; a restart ends all games. Persist if that ever matters.
  const rooms = new Map();
  // shortcut: keyed on the socket address, so everyone behind one proxy shares it; limit at the proxy instead.
  const hits = new Map(); // ip -> creates and failed joins this minute
  const sweep = setInterval(() => hits.clear(), 60_000).unref();
  const count = (ip) => hits.set(ip, (hits.get(ip) ?? 0) + 1);
  const throttle = (ip) => { if (hits.get(ip) >= perMinute) throw new GameError('too many tries, wait a minute', 429); };

  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  // destroy(), never end(): a write after end() is an unhandled 'error' that kills the process.
  const write = (res, chunk) => res.writableLength > MAX_BUFFER ? res.destroy() : res.write(chunk);
  const send = (room, seat, res) =>
    write(res, `data: ${JSON.stringify({ room: room.code, ...view(room.game, seat.id) })}\n\n`);

  function changed(room) {
    for (const [token, seat] of room.seats) {
      if (room.game.players.some((p) => p.id === seat.id)) continue;
      clearTimeout(seat.timer);
      room.seats.delete(token);
      for (const res of seat.streams) res.destroy();
    }
    if (!room.seats.size) { // no humans left
      clearTimeout(room.botTimer);
      rooms.delete(room.code);
      return;
    }
    for (const seat of room.seats.values()) for (const res of seat.streams) send(room, seat, res);
    const g = room.game;
    if (g.phase === 'judge' && !room.botTimer && g.players.find((p) => p.id === g.czar)?.bot) {
      room.botTimer = setTimeout(() => {
        room.botTimer = null;
        if (botJudge(g)) changed(room);
      }, botMs);
    }
  }

  // Runs while a seat has no open stream: first mark it offline, later free it.
  function absent(room, seat, freeAfter) {
    clearTimeout(seat.timer);
    seat.timer = setTimeout(() => {
      seat.timer = setTimeout(() => { removePlayer(room.game, seat.id); changed(room); }, freeAfter);
      if (setConnected(room.game, seat.id, false)) changed(room);
    }, graceMs);
  }

  function sit(room, name) {
    let player = seatNamed(room.game, name);
    if (player && !player.bot && !player.connected) {
      // Same name as an away player: hand that seat back and revoke its old token. A connected seat is never taken.
      for (const [old, seat] of room.seats) {
        if (seat.id !== player.id) continue;
        clearTimeout(seat.timer);
        room.seats.delete(old);
      }
    } else player = addPlayer(room.game, name);
    const token = randomBytes(18).toString('base64url');
    const seat = { id: player.id, streams: new Set(), timer: null };
    room.seats.set(token, seat);
    absent(room, seat, joinMs);
    changed(room);
    return { room: room.code, token };
  }

  function findRoom(code) {
    const room = typeof code === 'string' ? rooms.get(code.toUpperCase()) : undefined;
    if (!room) throw new GameError('no such room', 404);
    return room;
  }

  function lookup(code, token) {
    const room = findRoom(code);
    const seat = room.seats.get(token);
    if (!seat) throw new GameError('bad token', 403);
    return { room, seat };
  }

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

  const post = {
    '/api/create'({ name }, ip) {
      throttle(ip);
      count(ip);
      if (rooms.size >= MAX_ROOMS) throw new GameError('server is full', 429);
      let code;
      do code = Array.from({ length: 5 }, () => CODE[randomInt(CODE.length)]).join('');
      while (rooms.has(code));
      const room = { code, game: newGame(deck), seats: new Map(), botTimer: null };
      const result = sit(room, name); // throws on a bad name before the room is stored
      rooms.set(code, room);
      return result;
    },
    '/api/join'({ room, name }, ip) {
      throttle(ip);
      try {
        return sit(findRoom(room), name);
      } catch (err) {
        count(ip);
        throw err;
      }
    },
    '/api/action'(data) {
      const { room, seat } = lookup(data.room, data.token);
      act(room.game, seat.id, data);
      changed(room);
      return { ok: true };
    },
  };

  function events(req, res, query) {
    const { room, seat } = lookup(query.get('room'), query.get('token'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    clearTimeout(seat.timer);
    seat.streams.add(res);
    if (seat.streams.size > MAX_STREAMS) {
      const [oldest] = seat.streams;
      seat.streams.delete(oldest);
      oldest.destroy();
    }
    const beat = setInterval(() => write(res, ':\n\n'), beatMs);
    res.on('close', () => {
      clearInterval(beat);
      seat.streams.delete(res);
      if (server.listening && !seat.streams.size && room.seats.has(query.get('token'))) absent(room, seat, dropMs);
    });
    if (setConnected(room.game, seat.id, true)) changed(room);
    else send(room, seat, res);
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
      if (req.method === 'POST' && Object.hasOwn(post, path)) return json(res, 200, post[path](await body(req), req.socket.remoteAddress));
      if (req.method === 'GET' && path === '/api/events') return events(req, res, new URLSearchParams(query.join('?')));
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
  server.requestTimeout = server.headersTimeout = 10_000; // receiving the request; SSE responses are unaffected

  server.on('close', () => {
    clearInterval(sweep);
    for (const room of rooms.values()) {
      clearTimeout(room.botTimer);
      for (const seat of room.seats.values()) clearTimeout(seat.timer);
    }
    rooms.clear();
  });
  // Ends SSE streams too; their close handlers run before 'close' clears the timers.
  server.stop = () => new Promise((done) => { server.close(done); server.closeAllConnections(); });
  server.rooms = rooms;
  return server;
}

if (import.meta.main) {
  // DECK=cards plays the official deck instead
  const name = process.env.DECK === 'cards' ? 'cards' : 'dark';
  const deck = JSON.parse(readFileSync(join(import.meta.dirname, 'data', `${name}.json`), 'utf8'));
  if (!deck.black?.length || !deck.white?.length) throw new Error(`data/${name}.json has no cards`);
  const port = Number(process.env.PORT || 3000);
  createServer({ deck }).listen(port, () => console.log(`Horrible Hands on http://localhost:${port}`));
}
