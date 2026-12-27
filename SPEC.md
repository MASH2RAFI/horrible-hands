# Horrible Hands: build contract

A web party game playing the Cards Against Humanity deck (CC BY-NC-SA), with an original
retro-CRT card-roguelike look *inspired by* Balatro. No Balatro assets, names, jokers, fonts or music.
The site is not called Cards Against Humanity (trademark); it credits the deck in the footer.

## Stack (fixed)
- Node 26, **zero npm dependencies**, ESM. `node server.js` (PORT env, default 3000).
- Live updates: the browser polls. Actions: POST JSON. No build step, no framework.
- Frontend: `public/index.html`, `public/style.css`, `public/app.js`. No external requests (no CDN, no web fonts).

## Files and owners
- backend: `game.js` (pure rules, no I/O), `server.js`, `test.js` (`node --test`)
- frontend: `public/*`
- cards: `data/cards.json` (the source of truth, checked by hand against the print file) = `{"black":[{"text":"... _____ ...","pick":1}],"white":["..."]}`
  Black text may contain `_____` blanks; a question with no blank is valid.

## HTTP API
All POST bodies JSON; errors are `{"error":"message"}` with 4xx.
- `POST /api/create` `{name}` -> `{room, token}`
- `POST /api/join` `{room, name}` -> `{room, token}`
- `GET  /api/state?room=R&token=T` -> the full state for that player (polled)
- `POST /api/action` `{room, token, type, ...}` -> `{ok:true}`
  - `start` (host, >=3 seats counting bots), `addBot` (host, lobby or any time), `submit {cards:[handIndex,...]}` (in read order),
    `judge {index}` (czar only, index into state.submissions), `next` (any player, in `result` phase), `leave`

## State returned by `/api/state` (per player)
```
{ room, phase: "lobby"|"play"|"judge"|"result"|"over",
  you: playerId, host: playerId, czar: playerId|null, round: n, target: 7,
  black: {text, pick}|null,
  hand: ["white text", ...],               // only yours, 10 cards
  players: [{id, name, score, bot, submitted, connected}],
  submissions: [[ "card", ... ], ...]|null // shuffled, anonymous; only in judge/result/over
  winner: {playerId, name, index}|null      // result/over
  notice: string|null }                     // why the game fell back to the lobby
```

## Rules
- 10-card hands, rotating czar, first to 7 points -> `over`; host `start` again resets.
- Bots submit random cards at once. Czar rotates among humans. With fewer than two connected humans,
  bots take the czar seat too (solo mode); a bot czar picks at random after ~1.5s.
- A player leaving / disconnecting must never stall a round (czar gone -> next czar, round restarts;
  submitter gone -> don't wait for them). Host leaving passes host on. Empty rooms are deleted.
- Names are unique per room (case-insensitive). Joining with an away player's name reclaims that seat and
  revokes its old token; a connected player's seat cannot be claimed.
- Never send other players' hands, tokens, or submission authorship before `result`.

## Security floor
Validate all input (names <= 20 chars, body size cap, types, indices), unguessable tokens (crypto),
cap players (<= 12 seats),
cap connections and request time, limit create/failed join per IP, no path traversal in static serving, render all names/cards with
textContent (never innerHTML), sensible security headers/CSP.

Storage: `store.js`. A room is one Redis key, written with compare-and-swap; no timers, so due events apply on the next request.
