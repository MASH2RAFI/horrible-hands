# Horrible Hands

A self-hosted party card game for the browser with a retro-CRT card look. Fill in the blank, let the
judge pick the worst answer, and win by being horrible. **Adults only:** the humour is very dark.

- Multiplayer by invite link, 3 to 12 seats; bots fill empty ones, so you can play alone
- No npm dependencies, no build step, no external requests
- Works on phones and by keyboard; respects reduced motion
- Original ambient music and sound effects, synthesised in the browser, each with its own mute button

## Quick start

Needs [Node.js](https://nodejs.org) 26 or newer. From the project folder:

    node server.js            # http://localhost:3000
    PORT=8080 node server.js
    node --test

## Play

Enter a name, create a game and send the invite link. The host deals once there are 3 seats. Each round
everyone but the judge plays cards from a hand of ten; the judge picks a winner. First to 7 points wins.

Lost your tab? Join the same room with the same name to get your seat and score back. This works once
you show as "away", for up to 5 minutes. Anyone with the room code can claim an away seat by its name.

## Decks

| Deck | Cards | Run |
|---|---|---|
| Jet black (default), original: `data/dark.json` | 60 black, 184 white | `node server.js` |
| Official Cards Against Humanity: `data/cards.json` | 100 black, 500 white | `DECK=cards node server.js` |

To edit a deck, change its JSON file and restart. A blank is `_____`; `pick` is how many cards answer it.
The official deck was read from the print file by OCR; its white cards were only spot-checked.

## LAN and internet

- LAN: friends open `http://<your-ip>:3000` (allow the port in your firewall). Open that address
  yourself too, so the invite link you copy works for them.
- Internet: the server speaks plain HTTP. Put it behind a TLS proxy (for example
  `caddy reverse-proxy --from cards.example.com --to localhost:3000`); seat tokens travel in the URL of
  the event stream, so do not expose it without TLS, and keep query strings out of proxy logs.
- Behind a proxy every player shares the proxy's address, so the per-IP limit below becomes one limit for
  everyone. Raise `perMinute` in `createServer` and rate-limit at the proxy.

## Limits

- Games live in memory; restarting the server ends them.
- 500 rooms, 12 seats per room, 1024 connections in total (one client can use them all up).
- 20 room creations plus failed joins per IP per minute.
- A client that stops reading (64 KiB unread) is disconnected.

## Project layout

| Path | What it is |
|---|---|
| `server.js` | HTTP, live updates (Server-Sent Events) and limits |
| `game.js` | Rules |
| `public/` | The browser client |
| `data/` | Decks |
| `test.js`, `SPEC.md` | Tests and the API contract |

## Licence

Code and the jet-black deck: [MIT](LICENSE).

`data/cards.json` is card text from [Cards Against Humanity](https://www.cardsagainsthumanity.com), as printed
in their print-and-play file, licensed [CC BY-NC-SA 2.0](https://creativecommons.org/licenses/by-nc-sa/2.0/):
**non-commercial use only**, share alike.
Horrible Hands is not affiliated with or endorsed by Cards Against Humanity.
