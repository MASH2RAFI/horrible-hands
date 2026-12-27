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

## Deploy on Vercel
1. Link the project and add **Upstash for Redis** from the Vercel Marketplace (it sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`).
2. Push, or run `vercel deploy`.

Without those variables rooms are kept in memory, which is right for local play and wrong on Vercel.

## LAN
Friends open `http://<your-ip>:3000` (allow the port in your firewall). Open that address yourself too, so the
invite link you copy works for them. To expose your own server to the internet, put it behind a TLS proxy.

## Limits
- The browser asks for updates every 1.5 seconds (8 in a hidden tab), so moves show with that delay.
- Each request uses database commands; long sessions count against your Redis plan's quota.
- A room is forgotten after an hour without activity. 12 seats per room.
- A player silent for 20 seconds shows as away; after 5 minutes the seat is freed. A browser that freezes
  background tabs can cause this.
- 20 room creations plus failed joins per IP per minute. There is no cap on the total number of rooms.

## Project layout

| Path | What it is |
|---|---|
| `server.js` | HTTP, live updates (polled by the browser) and limits |
| `game.js` | Rules |
| `store.js` | Room storage: Upstash Redis, or memory |
| `public/` | The browser client |
| `data/` | Decks |
| `test.js`, `SPEC.md` | Tests and the API contract |

## Licence

Code and the jet-black deck: [MIT](LICENSE).

`data/cards.json` is card text from [Cards Against Humanity](https://www.cardsagainsthumanity.com), as printed
in their print-and-play file, licensed [CC BY-NC-SA 2.0](https://creativecommons.org/licenses/by-nc-sa/2.0/):
**non-commercial use only**, share alike.
Horrible Hands is not affiliated with or endorsed by Cards Against Humanity.
