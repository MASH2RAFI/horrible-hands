'use strict';

const $ = id => document.getElementById(id);
const still = matchMedia('(prefers-reduced-motion: reduce)');
const KEY = 'hh-session';

let session = null;   // {room, token}
let source = null;    // the running poll loop
let timer;
let state = null;
let picks = [];       // selected hand indices, in read order
let judgePick = null;
let handKey = '';
let tableKey = '';
let scores = {};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/* ---------- sound ---------- */

let audio = null;
let muted = localStorage.getItem('hh-muted') === '1';

function blip(...notes) {
  if (muted || !audio) return;
  notes.forEach((freq, i) => {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const at = audio.currentTime + i * 0.08;
    osc.type = 'square';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.04, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.09);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + 0.1);
  });
}

// Browsers only allow audio after a user gesture.
addEventListener('pointerdown', unlockAudio);
addEventListener('keydown', unlockAudio);
function unlockAudio() {
  audio ||= new AudioContext();
  if (audio.state === 'suspended') audio.resume();
  startMusic();
}

/* ---------- music ---------- */
// An original slow, dark northern ambience, synthesised here: no audio files.
const CHORDS = [[73.4, 110, 146.8, 174.6], [73.4, 103.8, 146.8, 207.7], [58.3, 87.3, 116.5, 174.6], [73.4, 77.8, 110, 155.6]];
const HARP = [146.8, 155.6, 207.7, 220, 233.1]; // flat sixth and tritone keep it uneasy
let musicOff = localStorage.getItem('hh-music-off') === '1';
let music = null; // { out, timer }

function tone(freq, at, attack, length, level, type, out) {
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(level, at + attack);
  gain.gain.linearRampToValueAtTime(0, at + length);
  osc.connect(gain).connect(out);
  osc.start(at);
  osc.stop(at + length);
}

function startMusic() {
  if (musicOff || music) return;
  const out = audio.createBiquadFilter();
  out.type = 'lowpass';
  out.frequency.value = 700;
  const volume = audio.createGain();
  const echo = audio.createDelay(1);
  const feedback = audio.createGain();
  echo.delayTime.value = 0.6;
  feedback.gain.value = 0.55;
  out.connect(volume).connect(audio.destination);
  volume.connect(echo).connect(feedback).connect(echo);
  echo.connect(audio.destination);
  let bar = 0;
  const play = () => {
    const now = audio.currentTime + 0.05;
    tone(36.7, now, 4, 13, 0.06, 'sine', out); // drone
    tone(37.2, now, 4, 13, 0.05, 'sine', out); // beats against it
    for (let beat = 0; beat < 12; beat += 3) { // a distant drum, like a slow heartbeat
      tone(55, now + beat, 0.01, 0.9, 0.11, 'sine', out);
      tone(49, now + beat + 0.4, 0.01, 0.7, 0.07, 'sine', out);
    }
    if (bar % 2) { // a cracked funeral bell
      for (const f of [146.8, 207.7, 349.2]) tone(f, now + 6, 0.01, 6, 0.022, 'sine', out);
    }
    for (const f of CHORDS[bar++ % CHORDS.length]) {
      for (const detune of [1, 1.004]) tone(f * detune, now, 4, 13, 0.018, 'triangle', out);
    }
    for (let beat = 1; beat < 12; beat++) {
      if (Math.random() < 0.18) tone(HARP[Math.floor(Math.random() * HARP.length)], now + beat, 0.02, 4, 0.03, 'sine', out);
    }
  };
  play();
  music = { volume, timer: setInterval(play, 12000) };
}

function stopMusic() {
  if (!music) return;
  clearInterval(music.timer);
  music.volume.disconnect(); // cuts the notes already scheduled
  music = null;
}

function showMusic() {
  $('music').textContent = musicOff ? 'Music off' : 'Music on';
  $('music').setAttribute('aria-pressed', String(musicOff));
}
$('music').onclick = () => {
  musicOff = !musicOff;
  localStorage.setItem('hh-music-off', musicOff ? '1' : '0');
  showMusic();
  unlockAudio();
  if (musicOff) stopMusic();
};
showMusic();

function showMute() {
  $('mute').textContent = muted ? 'Sound off' : 'Sound on';
  $('mute').setAttribute('aria-pressed', String(muted));
}
$('mute').onclick = () => {
  muted = !muted;
  localStorage.setItem('hh-muted', muted ? '1' : '0');
  showMute();
  blip(440, 660);
};
showMute();

/* ---------- network ---------- */

let errorTimer;
function showError(message) {
  $('error').textContent = message;
  $('error').hidden = false;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => { $('error').hidden = true; }, 5000);
  blip(220, 160);
}

async function post(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let busy = false;
async function act(type, extra) {
  if (busy || !session) return;
  busy = true;
  try {
    await post('/api/action', { ...session, type, ...extra });
    source?.poll();
  } catch (e) {
    showError(e.message);
  } finally {
    busy = false;
  }
}

// Polls for state. A serverless host cannot be relied on to hold a stream open.
function connect() {
  const mine = source = {};
  const url = `/api/state?${new URLSearchParams({ room: session.room, token: session.token })}`;
  let last = '';
  mine.poll = async () => {
    clearTimeout(timer);
    try {
      const res = await fetch(url);
      if (source !== mine) return;
      if (res.status === 403 || res.status === 404) {
        goHome();
        showError('That game has ended or your seat expired. Join again.');
        return;
      }
      if (!res.ok) throw new Error();
      const text = await res.text();
      if (source !== mine) return;
      $('net').hidden = true;
      if (text !== last) render(JSON.parse(last = text));
    } catch {
      if (source !== mine) return;
      $('net').hidden = false;
    }
    clearTimeout(timer);
    timer = setTimeout(mine.poll, document.hidden ? 8000 : 1500);
  };
  mine.poll();
}

// Catch up at once when the tab comes back.
addEventListener('visibilitychange', () => { if (!document.hidden) source?.poll(); });

function enter(next) {
  session = next;
  sessionStorage.setItem(KEY, JSON.stringify(session));
  history.replaceState(null, '', `?room=${encodeURIComponent(session.room)}`);
  $('link').value = `${location.origin}${location.pathname}?room=${encodeURIComponent(session.room)}`;
  $('home').hidden = true;
  $('game').hidden = false;
  $('leave').hidden = false;
  $('status').textContent = 'Connecting…';
  connect();
}

function goHome() {
  clearTimeout(timer);
  source = session = state = null;
  handKey = tableKey = ''; // the next render resets the selections
  scores = {};
  sessionStorage.removeItem(KEY);
  history.replaceState(null, '', location.pathname);
  for (const id of ['game', 'hud', 'leave', 'net']) $(id).hidden = true;
  $('home').hidden = false;
  $('hand').replaceChildren();
  $('table').replaceChildren();
  $('players').replaceChildren();
  for (const id of ['lobby', 'hand-zone', 'start', 'bot', 'judge', 'next']) $(id).hidden = true;
  $('code').value = '';
  primary('create');
  $('name').focus();
}

/* ---------- home ---------- */

function primary(which) {
  $('create').classList.toggle('gold', which === 'create');
  $('join').classList.toggle('gold', which === 'join');
}

// Enter in a field means "join" when a code is typed, otherwise "create".
$('entry').onkeydown = event => {
  if (event.key !== 'Enter' || event.target.tagName !== 'INPUT') return;
  event.preventDefault();
  $('entry').requestSubmit($($('code').value.trim() ? 'join' : 'create'));
};

$('entry').onsubmit = async event => {
  event.preventDefault();
  const name = $('name').value.trim();
  const room = $('code').value.trim().toUpperCase();
  const mode = event.submitter.value;
  if (mode === 'join' && !room) { $('code').focus(); return showError('Type the room code to join, or create a new game.'); }
  if (!name) { $('name').focus(); return showError('Type a name first.'); }
  localStorage.setItem('hh-name', name);
  $('join').disabled = $('create').disabled = true;
  let failed = false;
  try {
    const data = await post(`/api/${mode}`, mode === 'join' ? { room, name } : { name });
    enter({ room: data.room, token: data.token });
    blip(330, 440, 660);
  } catch (e) {
    failed = true;
    showError(e.message);
  } finally {
    $('join').disabled = $('create').disabled = false;
    if (failed) event.submitter.focus(); // disabling it dropped keyboard focus
  }
};

/* ---------- game rendering ---------- */

// Black card text with blanks drawn, or filled with the given answers.
function prompt(black, answers) {
  const p = el('p');
  const parts = black.text.split(/_+/);
  const answer = i => el('span', 'fill', answers[i].replace(/\.(?=[®™]?$)/, ''));
  parts.forEach((part, i) => {
    p.append(part);
    if (i === parts.length - 1) return;
    p.append(answers?.[i] ? answer(i) : el('span', 'blank'));
  });
  for (let i = parts.length - 1; answers && i < answers.length; i++) p.append(' ', answer(i));
  return p;
}

function blackCard(black, answers) {
  const card = el('div', 'card black');
  card.append(prompt(black, answers));
  if (black.pick > 1) card.append(el('small', '', `Pick ${black.pick}, in order`));
  return card;
}

function nameOf(id) {
  return state.players.find(p => p.id === id)?.name ?? 'Someone';
}

function renderPlayers() {
  $('players').replaceChildren(...state.players.map(p => {
    const li = el('li');
    li.classList.toggle('me', p.id === state.you);
    li.classList.toggle('czar', p.id === state.czar);
    li.classList.toggle('gone', !p.bot && !p.connected);
    li.classList.toggle('pop', p.score > (scores[p.id] ?? p.score));
    scores[p.id] = p.score;
    const notes = [
      p.id === state.you && 'you',
      p.bot && 'bot',
      p.id === state.host && 'host',
      p.id === state.czar && 'judge',
      state.phase === 'play' && p.submitted && 'played',
      !p.bot && !p.connected && 'away',
    ].filter(Boolean);
    li.append(el('span', '', p.name));
    if (notes.length) li.append(el('span', 'note', notes.join(', ')));
    li.append(el('span', 'score', p.score));
    return li;
  }));
}

function statusText() {
  const { phase, you, czar, host, players, black } = state;
  const me = players.find(p => p.id === you);
  if (phase === 'lobby') {
    const why = state.notice ? `${state.notice} ` : '';
    if (players.length < 3) return `${why}Waiting for players. ${3 - players.length} more needed (bots count).`;
    return why + (host === you ? 'Table is ready. Deal when you are.' : `Waiting for ${nameOf(host)} to deal.`);
  }
  if (phase === 'play') {
    if (czar === you) return 'You are the judge. Wait for the answers.';
    if (me?.submitted) return 'Played. Waiting for the others.';
    return black?.pick > 1 ? `Pick ${black.pick} cards, in reading order.` : 'Pick your worst card.';
  }
  if (phase === 'judge') return czar === you ? 'Choose the winner.' : `${nameOf(czar)} is judging.`;
  if (phase === 'result') return `${state.winner.name} wins the round.`;
  return 'Game over.';
}

function scoreMoment(answers) {
  const { winner, players, phase, target } = state;
  const box = el('div', 'score-pop');
  const champ = players.find(p => p.id === winner.playerId);
  if (phase === 'over') {
    box.append(el('h2', '', winner.playerId === state.you ? 'You win the game' : `${winner.name} wins the game`));
  }
  const chips = answers.join('').length;
  const mult = Math.max(champ?.score ?? 1, 1);
  const sum = el('div', 'sum');
  sum.setAttribute('aria-hidden', 'true');
  sum.append(el('span', 'chips', chips), '×', el('span', 'mult', mult), '=', el('span', 'total', chips * mult));
  box.append(sum, el('p', '', phase === 'over'
    ? `First to ${target}. Host can deal a new game.`
    : `Style points, worth nothing. ${winner.name} gets 1 real point.`));
  return box;
}

function renderTable() {
  const { phase, round, black, submissions, winner, czar, you } = state;
  const key = JSON.stringify([phase, round, black, submissions, winner, czar === you]);
  if (key === tableKey) return;
  tableKey = key;
  judgePick = null;
  const nodes = [];
  const won = winner && submissions[winner.index]; // the server sets winner only once answers are revealed
  if (won) nodes.push(scoreMoment(won));
  if (black) nodes.push(blackCard(black, won));
  if (submissions) {
    const judging = phase === 'judge' && czar === you;
    const subs = el('div', 'subs');
    subs.append(...submissions.map((cards, i) => {
      const stack = el(judging ? 'button' : 'div', 'stack');
      stack.style.setProperty('--i', i);
      if (won) stack.classList.add(i === winner.index ? 'win' : 'lose');
      for (const text of cards) {
        const card = el('span', 'card');
        card.append(el('span', '', text));
        stack.append(card);
      }
      if (judging) {
        stack.type = 'button';
        stack.setAttribute('aria-pressed', 'false');
        stack.onclick = () => {
          judgePick = i;
          for (const other of subs.children) other.setAttribute('aria-pressed', String(other === stack));
          $('judge').disabled = false;
          blip(520);
        };
      }
      return stack;
    }));
    nodes.push(subs);
  }
  $('table').replaceChildren(...nodes);
}

function canPlay() {
  return state.phase === 'play' && state.czar !== state.you &&
    !state.players.find(p => p.id === state.you)?.submitted;
}

function togglePick(i) {
  const at = picks.indexOf(i);
  if (at >= 0) picks.splice(at, 1);
  else if (picks.length < state.black.pick) picks.push(i);
  else picks[picks.length - 1] = i;
  blip(at >= 0 ? 330 : 660);
  markPicks();
}

function markPicks() {
  const playable = canPlay();
  [...$('hand').children].forEach((card, i) => {
    const order = picks.indexOf(i);
    card.disabled = !playable;
    card.setAttribute('aria-pressed', String(order >= 0));
    card.querySelector('.order')?.remove();
    if (order >= 0 && state.black.pick > 1) card.append(el('span', 'order', order + 1));
  });
  const need = state.black.pick;
  $('play').hidden = !playable;
  $('play').disabled = picks.length !== need;
  $('play').textContent = picks.length === need ? `Play ${need > 1 ? 'cards' : 'card'}` : `Selected ${picks.length} of ${need}`;
}

function renderHand() {
  const show = state.phase === 'play' && state.hand.length > 0;
  $('hand-zone').hidden = !show;
  const key = JSON.stringify([state.round, state.czar, state.hand]); // czar changes when a round restarts
  if (key !== handKey) {
    handKey = key;
    picks = [];
    // Reuse cards already on screen so only newly drawn ones are dealt.
    const old = new Map([...$('hand').children].map(c => [c.dataset.text, c]));
    let dealt = 0;
    $('hand').replaceChildren(...state.hand.map((text, i) => {
      let card = old.get(text);
      if (card) {
        card.classList.remove('deal');
      } else {
        card = el('button', 'card deal');
        card.type = 'button';
        card.dataset.text = text;
        card.append(el('span', '', text));
        card.style.setProperty('--i', dealt++);
      }
      card.style.setProperty('--fan', (i % 5) - 2);
      card.onclick = () => togglePick(i);
      return card;
    }));
  }
  if (show) markPicks();
}

function render(next) {
  const before = state;
  state = next;
  const { phase, round, you, host, czar, players, target } = state;

  $('hud').hidden = false;
  $('hud-room').textContent = state.room;
  $('hud-round').textContent = phase === 'lobby' ? `First to ${target}` : `Round ${round}, first to ${target}`;
  $('lobby').hidden = phase !== 'lobby';
  $('lobby-code').textContent = state.room;

  renderPlayers();
  const status = statusText();
  if ($('status').textContent !== status) $('status').textContent = status;
  renderTable();
  renderHand();

  const isHost = host === you;
  $('start').hidden = !(isHost && (phase === 'lobby' || phase === 'over'));
  $('start').disabled = players.length < 3;
  $('start').textContent = phase === 'over' ? 'Play again' : 'Deal the cards';
  $('bot').hidden = !isHost;
  $('bot').disabled = players.length >= 12;
  $('judge').hidden = !(phase === 'judge' && czar === you);
  $('judge').disabled = judgePick === null;
  $('next').hidden = phase !== 'result';

  // The button that was just used is often gone now; keep keyboard users in place.
  const focus = document.activeElement;
  if (focus === document.body || focus.disabled || !focus.checkVisibility()) $('status').focus({ preventScroll: true });

  if (before && before.phase !== phase) {
    if (phase === 'result') blip(523, 659, 784, 1047);
    else if (phase === 'over') blip(523, 659, 784, 1047, 784, 1047);
    else blip(392, 523);
    if (phase === 'judge' || phase === 'result' || phase === 'over') {
      $('status').scrollIntoView({ behavior: still.matches ? 'auto' : 'smooth', block: 'start' });
    }
  }
}

$('start').onclick = () => act('start');
$('bot').onclick = () => act('addBot');
$('next').onclick = () => act('next');
$('judge').onclick = () => act('judge', { index: judgePick }); // disabled until a pick is made
$('play').onclick = () => act('submit', { cards: [...picks] });
$('leave').onclick = async () => {
  const leaving = session;
  goHome();
  try {
    await post('/api/action', { ...leaving, type: 'leave' });
  } catch {
    // Already gone from this side; the server drops the seat when the stream closes.
  }
};
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('link').value);
    $('copy').textContent = 'Copied';
    setTimeout(() => { $('copy').textContent = 'Copy link'; }, 1500);
  } catch {
    $('link').select();
    showError('Copying is blocked here. The link is selected, copy it by hand.');
  }
};

/* ---------- tilt ---------- */

$('hand').addEventListener('pointermove', event => {
  const card = event.target.closest('.card');
  if (!card || card.disabled || event.pointerType !== 'mouse' || still.matches) return;
  const box = card.getBoundingClientRect();
  card.style.setProperty('--ry', `${((event.clientX - box.left) / box.width - 0.5) * 18}deg`);
  card.style.setProperty('--rx', `${(0.5 - (event.clientY - box.top) / box.height) * 18}deg`);
});
$('hand').addEventListener('pointerout', event => {
  const card = event.target.closest('.card');
  if (!card || card.contains(event.relatedTarget)) return;
  card.style.removeProperty('--rx');
  card.style.removeProperty('--ry');
});

/* ---------- pixel logo ---------- */

(() => {
  const g = $('logo').getContext('2d');
  const { width, height } = g.canvas;
  g.font = '900 24px "DejaVu Sans Mono", Menlo, Consolas, monospace';
  g.textAlign = 'center';
  g.fillText('HORRIBLE', width / 2, 23, width - 6);
  g.fillText('HANDS', width / 2, 47, width - 6);
  // Threshold the anti-aliasing away so every pixel is hard-edged.
  const img = g.getImageData(0, 0, width, height);
  const solid = [];
  for (let i = 3; i < img.data.length; i += 4) {
    if (img.data[i] > 110) solid.push([(i >> 2) % width, Math.floor((i >> 2) / width)]);
  }
  g.clearRect(0, 0, width, height);
  for (const [color, offset] of [['#15131c', 3], ['#ff5964', 1], ['#f4efdc', 0]]) {
    g.fillStyle = color;
    for (const [x, y] of solid) g.fillRect(x + offset, y + offset, 1, 1);
  }
})();

/* ---------- swirling paint background ---------- */

(() => {
  const canvas = $('paint');
  const g = canvas.getContext('2d');
  const colors = [[27, 18, 54], [45, 24, 76], [90, 33, 104], [24, 82, 104], [31, 118, 122]];
  let img, last = 0;

  function draw(t) {
    const { width, height } = canvas;
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i += 4) {
        const dx = (x - width / 2) / height;
        const dy = (y - height / 2) / height;
        const r = Math.hypot(dx, dy);
        const a = Math.atan2(dy, dx) + r * 4 - t * 0.12;
        let u = Math.cos(a) * r * 6;
        let v = Math.sin(a) * r * 6;
        u += Math.sin(v * 1.3 + t * 0.3);
        v += Math.cos(u * 1.1 - t * 0.2);
        const n = (Math.sin(u) + Math.sin(v + u * 0.5) + 2) / 4;
        const c = colors[Math.min(4, Math.floor(n * 5))];
        img.data.set(c, i);
        img.data[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  function resize() {
    canvas.width = Math.ceil(innerWidth / 7);
    canvas.height = Math.ceil(innerHeight / 7);
    img = g.createImageData(canvas.width, canvas.height);
    draw(last / 1000);
  }

  function frame(now) {
    if (!still.matches && now - last > 66) {
      last = now;
      draw(now / 1000);
    }
    requestAnimationFrame(frame);
  }

  addEventListener('resize', resize);
  resize();
  requestAnimationFrame(frame);
})();

/* ---------- start-up ---------- */

(() => {
  const invited = new URLSearchParams(location.search).get('room')?.toUpperCase() ?? '';
  $('name').value = localStorage.getItem('hh-name') ?? '';
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(KEY)); } catch { /* corrupt entry: start fresh */ }
  if (saved?.room && saved.token && (!invited || invited === saved.room)) return enter(saved);
  $('code').value = invited;
  primary(invited ? 'join' : 'create');
})();
