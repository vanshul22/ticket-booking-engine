// The demo box office. Plain browser JavaScript: no framework, no build step.

const EVENT_ID = 1;
const POLL_MS = 4_000;
const RACERS = 20;
const SVG_NS = 'http://www.w3.org/2000/svg';

const $ = (id) => document.getElementById(id);
const money = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});
const rupees = (cents) => money.format(cents / 100);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const clockText = (ms) => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Storage can be unavailable (private windows, blocked cookies); the page still works.
const storage = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // nothing to do
    }
  },
};

const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

const buyerId = storage.get('buyer') ?? `web-${randomId()}`;
storage.set('buyer', buyerId);

const state = {
  info: null,
  event: null,
  selected: new Set(),
  /** browse | held | booked | expired | refunded */
  phase: 'browse',
  hold: null,
  deadline: 0,
  busy: false,
  notice: null,
  /** The seat currently described under the plan. */
  captioned: null,
  /** Seats this browser has paid for. */
  mine: new Set(JSON.parse(storage.get('mine') ?? '[]')),
};

const seatNodes = new Map(); // seat id -> { node, seat }
let seatOrder = [];
let seatsPerRow = 20;
let mapIsGhost = false;

async function api(path, { method = 'GET', body } = {}) {
  try {
    const response = await fetch(path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // a proxy error page, for example
    }
    return { status: response.status, ok: response.ok, data };
  } catch {
    return { status: 0, ok: false, data: null };
  }
}

function explain({ status, data }) {
  if (status === 0) return "Can't reach the box office. Check your connection and try again.";
  if (status === 429) return 'Too many requests. Wait a few seconds and try again.';
  if (status === 503) return 'The box office is overloaded. Try again in a moment.';
  return data?.message ?? 'Something went wrong on the server. Try again.';
}

const seatById = (id) => seatNodes.get(id)?.seat;
const labels = (ids) => ids.map((id) => seatById(id)?.label ?? `#${id}`);
const splitLabel = (label) => {
  const [, row, number] = /^([A-Z]+)(\d+)$/.exec(label) ?? [null, '', label];
  return { row, number: Number(number) };
};
const spoken = (label) => {
  const { row, number } = splitLabel(label);
  return `Row ${row}, seat ${number}`;
};

/* ---------- Seating plan ---------- */

function svg(name, attributes = {}, text) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Draws the plan. With `ghost`, it is a quiet placeholder until real seats arrive. */
function buildMap(seats, { ghost = false } = {}) {
  const map = $('map');
  map.querySelectorAll(':scope > :not(defs)').forEach((node) => node.remove());
  seatNodes.clear();
  mapIsGhost = ghost;
  map.classList.toggle('ghost', ghost);

  const rows = [...new Set(seats.map((s) => splitLabel(s.label).row))];
  seatsPerRow = Math.max(...seats.map((s) => splitLabel(s.label).number));

  const stepX = 34;
  const stepY = 38;
  const aisle = 38; // the gap down the middle
  const crossAisle = 28; // the gap between the front and back halves
  const margin = 44;
  const top = 96;
  const curve = 0.00028; // rows bend toward the stage like a real hall
  const width = margin * 2 + seatsPerRow * stepX + aisle;
  const centre = width / 2;
  const backRows = Math.ceil(rows.length / 2);
  const lift = (x) => curve * (x - centre) ** 2;
  const rowY = (index) => top + index * stepY + (index >= backRows ? crossAisle : 0);
  const seatX = (number) =>
    margin + (number - 0.5) * stepX + (number > seatsPerRow / 2 ? aisle : 0);
  const lastRow = rows.length - 1;
  map.setAttribute('viewBox', `0 0 ${width} ${rowY(lastRow) + 50}`);

  const half = Math.min(210, width / 2 - 20);
  const edge = 58 - curve * half ** 2;
  map.append(
    svg('path', {
      class: 'stage-shape',
      d: `M${centre - half} 4 H${centre + half} V${edge} Q${centre} ${116 - edge} ${centre - half} ${edge} Z`,
    }),
    svg('text', { class: 'stage-text', x: centre, y: 34 }, 'Stage'),
  );

  // Row letters at both ends sit level with the end seat. A third set runs down the aisle,
  // so rows stay readable when a phone shows only the middle of the plan.
  rows.forEach((row, index) => {
    for (const [x, level] of [
      [margin - 18, seatX(1)],
      [width - margin + 18, seatX(seatsPerRow)],
      [centre, centre],
    ]) {
      map.append(svg('text', { class: 'row-letter', x, y: rowY(index) - lift(level) }, row));
    }
  });

  // Column numbers once, under the last row, instead of a number on every seat.
  for (let number = 1; number <= seatsPerRow; number++) {
    const x = seatX(number);
    map.append(svg('text', { class: 'col-number', x, y: rowY(lastRow) - lift(x) + 34 }, String(number)));
  }

  seatOrder = seats.map((s) => s.id);
  for (const seat of seats) {
    const { row, number } = splitLabel(seat.label);
    const x = seatX(number);
    const y = rowY(rows.indexOf(row)) - lift(x);
    const angle = (Math.atan(-2 * curve * (x - centre)) * 180) / Math.PI;

    const node = svg('g', {
      class: ghost ? 'seat ghost' : 'seat',
      transform: `translate(${x} ${y}) rotate(${angle.toFixed(2)})`,
    });
    if (!ghost) {
      node.setAttribute('role', 'button');
      node.setAttribute('tabindex', seat.id === seats[0].id ? '0' : '-1');
    }
    node.append(
      svg('rect', { x: -17, y: -17, width: 34, height: 34, fill: 'transparent' }),
      svg('circle', { class: 'ring', r: 19 }),
      svg('rect', { class: 'shell', x: -13, y: -13, width: 26, height: 26, rx: 8 }),
      svg('path', { class: 'mark', d: 'M-6 0 L-1.5 4.5 L6.5 -5' }),
    );
    if (!ghost) {
      node.addEventListener('click', () => choose(seat.id));
      node.addEventListener('pointerenter', () => caption(seat.id));
      node.addEventListener('focus', () => caption(seat.id));
      node.addEventListener('keydown', (event) => onSeatKey(event, seat.id));
    }
    seatNodes.set(seat.id, { node, seat });
    map.append(node);
  }
  centrePlan();
}

/** Placeholder plan shown while the free server wakes. Real seats replace it. */
function buildGhostMap() {
  const seats = [];
  for (let r = 0; r < 10; r++) {
    for (let n = 1; n <= 20; n++) {
      seats.push({ id: r * 20 + n, label: `${String.fromCharCode(65 + r)}${n}`, status: 'sold' });
    }
  }
  buildMap(seats, { ghost: true });
}

/** On narrow screens the plan scrolls sideways: start in the middle. */
function centrePlan() {
  requestAnimationFrame(() => {
    const scroller = $('map-scroll');
    scroller.scrollLeft = (scroller.scrollWidth - scroller.clientWidth) / 2;
  });
}

function onSeatKey(event, id) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    choose(id);
    return;
  }
  const step = {
    ArrowLeft: -1,
    ArrowRight: 1,
    ArrowUp: -seatsPerRow,
    ArrowDown: seatsPerRow,
  }[event.key];
  if (!step) return;
  event.preventDefault();
  const next = seatNodes.get(seatOrder[seatOrder.indexOf(id) + step]);
  if (!next) return;
  seatNodes.get(id).node.setAttribute('tabindex', '-1');
  next.node.setAttribute('tabindex', '0');
  next.node.focus();
}

/** open | selected | held | sold | mine */
function seatState(seat) {
  if (state.hold?.seatIds.includes(seat.id)) {
    if (state.phase === 'held') return 'selected';
    if (state.phase === 'booked') return 'mine';
  }
  if (state.selected.has(seat.id)) return 'selected';
  if (seat.status === 'available') return 'open';
  if (seat.status === 'held') return 'held';
  return state.mine.has(seat.id) ? 'mine' : 'sold';
}

const STATE_WORDS = {
  open: 'open',
  selected: 'your pick',
  held: 'on hold by someone',
  sold: 'sold',
  mine: 'booked by you',
};

/** Describes one seat under the plan. render() repeats this so it never goes stale. */
function caption(id) {
  state.captioned = id;
  const seat = seatById(id);
  if (!seat) return;
  const kind = seatState(seat);
  const priced = kind === 'open' || kind === 'selected';
  const price = priced ? `, ${rupees(state.event.quote.unitPriceCents)}` : '';
  setText('seat-caption', `${spoken(seat.label)}: ${STATE_WORDS[kind]}${price}`);
}

function choose(id) {
  const seat = seatById(id);
  if (state.phase === 'held') {
    say('Release your held seats to choose different ones.', true);
    return;
  }
  if (state.phase !== 'browse') startOver();

  state.notice = null;
  if (state.selected.has(id)) {
    state.selected.delete(id);
  } else if (seat.status !== 'available') {
    say(
      seat.status === 'held'
        ? `Someone is holding ${seat.label}. It comes back if they don't pay in time.`
        : `${seat.label} is sold. Pick an open seat.`,
      true,
    );
  } else if (state.selected.size >= state.info.maxSeatsPerHold) {
    say(`You can book up to ${state.info.maxSeatsPerHold} seats at once.`, true);
  } else {
    state.selected.add(id);
  }
  render();
  caption(id);
}

/** Picks the best open run of seats near the middle of the hall. Used by the guide. */
function pickSeats(count) {
  if (state.phase === 'held') return null;
  if (state.phase !== 'browse') startOver();
  state.selected.clear();

  const seats = state.event.seats.map((seat) => ({ ...seat, ...splitLabel(seat.label) }));
  const rowNames = [...new Set(seats.map((s) => s.row))];
  const middle = Math.floor(rowNames.length * 0.55);
  const byDistance = [...rowNames.keys()].sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));

  for (const index of byDistance) {
    const row = seats.filter((s) => s.row === rowNames[index]).sort((a, b) => a.number - b.number);
    const starts = [...row.keys()]
      .filter((start) => start + count <= row.length)
      .sort(
        (a, b) =>
          Math.abs(a + count / 2 - row.length / 2) - Math.abs(b + count / 2 - row.length / 2),
      );
    for (const start of starts) {
      const run = row.slice(start, start + count);
      if (run.every((s) => s.status === 'available')) {
        run.forEach((s) => state.selected.add(s.id));
        state.notice = null;
        render();
        return run.map((s) => s.label);
      }
    }
  }
  return [];
}

/* ---------- Rendering ---------- */

function say(text, problem = false) {
  state.notice = { text, problem };
  render();
}

function log(text, problem = false) {
  const item = document.createElement('li');
  if (problem) item.className = 'problem';
  const time = document.createElement('time');
  time.textContent = new Date().toLocaleTimeString('en-GB');
  const body = document.createElement('span');
  body.textContent = text;
  item.append(time, body);
  $('log-list').prepend(item);
  while ($('log-list').children.length > 8) $('log-list').lastElementChild.remove();
  $('log-empty').hidden = true;
}

const setText = (id, text) => {
  const node = $(id);
  if (node.textContent !== text) node.textContent = text;
};

function ticketView() {
  const { phase, hold, selected, info, event, busy } = state;
  const unit = hold ? hold.unitPriceCents : event.quote.unitPriceCents;
  const ids = hold ? hold.seatIds : [...selected].sort((a, b) => a - b);
  const view = { ids, unit, total: unit * ids.length, hint: '', stamp: '', actions: [] };
  const action = (label, run, kind = 'secondary', disabled = false) =>
    view.actions.push({ label, run, kind, disabled: disabled || busy });

  if (phase === 'browse') {
    const count = ids.length;
    view.hint = count
      ? 'The price is fixed once you hold the seats.'
      : `Pick up to ${info.maxSeatsPerHold} seats on the plan. Your ticket builds here.`;
    action(count ? `Hold ${plural(count, 'seat')}` : 'Hold seats', holdSeats, 'primary', !count);
    if (count) action('Clear my picks', clearPicks, 'quiet');
  } else if (phase === 'held') {
    if (info.demoMode) {
      view.hint = 'Payment here is simulated: no card details, no money.';
      action(`Pay ${rupees(hold.totalCents)}`, () => pay('success'), 'primary');
      action('Try a declined card', () => pay('failure'));
    } else {
      view.hint = 'Payments are switched off on this server.';
    }
    action('Release seats', release, 'quiet');
  } else if (phase === 'booked') {
    view.stamp = 'Booked';
    view.hint = `Booking reference ${hold.id.slice(0, 8).toUpperCase()}`;
    action('Book more seats', startOver, 'primary');
  } else if (phase === 'expired') {
    view.stamp = 'Expired';
    view.hint = 'Time ran out, so your seats are back on sale.';
    action('Pick seats again', startOver, 'primary');
    if (info.demoMode) {
      action('Send a delayed payment, charged in time', () => pay('delayed'));
      action('Send a payment charged too late', () => pay('late'));
    }
  } else {
    view.stamp = 'Refunded';
    view.hint = 'This ticket was not booked.';
    action('Pick seats again', startOver, 'primary');
  }
  return view;
}

let actionSignature = '';

function renderTicket() {
  const view = ticketView();
  const seatList = labels(view.ids);

  setText('admit', `Admit ${view.ids.length}`);
  const seats = $('ticket-seats');
  if (seats.dataset.seats !== seatList.join()) {
    seats.dataset.seats = seatList.join();
    seats.replaceChildren(
      ...seatList.map((label) => {
        const node = document.createElement('span');
        node.textContent = label;
        return node;
      }),
    );
  }
  setText('ticket-hint', view.hint);
  $('ticket-sum').hidden = view.ids.length === 0;
  setText('sum-label', `${view.ids.length} × ${rupees(view.unit)}`);
  setText('sum-total', rupees(state.hold ? state.hold.totalCents : view.total));

  // Only touch the stamp when it changes, so its landing animation plays once.
  const stamp = $('stamp');
  if (stamp.textContent !== view.stamp) stamp.textContent = view.stamp;
  if (stamp.hidden !== !view.stamp) stamp.hidden = !view.stamp;

  $('clock').hidden = state.phase !== 'held';
  const notice = $('notice');
  notice.hidden = !state.notice;
  notice.classList.toggle('problem', Boolean(state.notice?.problem));
  setText('notice', state.notice?.text ?? '');

  // Rebuild buttons only when they differ, so keyboard focus survives background polls.
  const signature = view.actions.map((a) => `${a.label}|${a.disabled}`).join(';');
  if (signature !== actionSignature) {
    const hadFocus = $('actions').contains(document.activeElement);
    actionSignature = signature;
    $('actions').replaceChildren(
      ...view.actions.map(({ label, run, kind, disabled }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `button ${kind}`;
        button.textContent = label;
        button.disabled = disabled;
        button.addEventListener('click', run);
        return button;
      }),
    );
    if (hadFocus) $('actions').querySelector('button:not(:disabled)')?.focus();
  }

  renderDock(view);
}

function renderDock(view) {
  const dock = $('dock');
  const primary = view.actions[0];
  dock.hidden = state.phase === 'browse' && view.ids.length === 0;
  if (dock.hidden || !primary) return;
  setText(
    'dock-text',
    state.phase === 'held'
      ? `${clockText(state.deadline - performance.now())} left`
      : `${plural(view.ids.length, 'seat')}, ${rupees(state.hold?.totalCents ?? view.total)}`,
  );
  const button = $('dock-button');
  setText('dock-button', primary.label);
  button.disabled = primary.disabled;
  button.onclick = primary.run;
}

function render() {
  if (!state.event || mapIsGhost) return;
  const { quote, seats } = state.event;

  for (const seat of seats) {
    const entry = seatNodes.get(seat.id);
    if (!entry) continue;
    entry.seat = seat;
    const kind = seatState(seat);
    entry.node.dataset.state = kind;
    entry.node.setAttribute('aria-label', `${spoken(seat.label)}, ${STATE_WORDS[kind]}`);
    entry.node.setAttribute('aria-pressed', String(kind === 'selected'));
  }

  setText('price-now', `${rupees(quote.unitPriceCents)} a seat`);
  $('surge').hidden = quote.multiplier <= 1;
  setText(
    'surge',
    `High demand: ${quote.multiplier}× the usual ${rupees(quote.basePriceCents)}, ` +
      `with ${Math.round(quote.occupancy * 100)}% of seats taken.`,
  );
  const open = seats.filter((s) => s.status === 'available').length;
  setText('open-count', `${open} of ${seats.length} seats open`);
  if (state.captioned) caption(state.captioned);

  renderTicket();
}

function tick() {
  if (state.phase !== 'held') return;
  const left = state.deadline - performance.now();
  setText('clock-time', clockText(left));
  if (!$('dock').hidden) setText('dock-text', `${clockText(left)} left`);
  const share = Math.max(0, Math.min(1, left / state.info.holdTtlMs));
  $('clock-fill').style.transform = `scaleX(${share})`;
  $('clock').classList.toggle('urgent', left < 20_000);
  if (left <= 0 && !state.busy) expire();
}

/* ---------- Talking to the server ---------- */

async function refresh() {
  const result = await api(`/events/${EVENT_ID}`);
  if (!result.ok) return false;
  state.event = result.data;
  if (mapIsGhost || seatNodes.size !== result.data.seats.length) buildMap(result.data.seats);

  const lost = [];
  for (const seat of result.data.seats) {
    if (state.selected.has(seat.id) && seat.status !== 'available') {
      state.selected.delete(seat.id);
      lost.push(seat.label);
    }
    // A demo booking that was recycled is no longer ours.
    if (seat.status === 'available') state.mine.delete(seat.id);
  }
  if (lost.length) {
    state.notice = { text: `Someone else just took ${lost.join(', ')}.`, problem: true };
  }
  render();
  return true;
}

function adopt(hold, phase) {
  state.hold = hold;
  state.phase = phase;
  state.deadline = performance.now() + hold.expiresInMs;
  state.selected.clear();
  storage.set('hold', hold.id);
  if (phase === 'booked') {
    hold.seatIds.forEach((id) => state.mine.add(id));
    storage.set('mine', JSON.stringify([...state.mine]));
  }
}

function startOver() {
  state.phase = 'browse';
  state.hold = null;
  state.notice = null;
  storage.set('hold', null);
  render();
}

function clearPicks() {
  state.selected.clear();
  state.notice = null;
  render();
}

/** Runs one request at a time and keeps the buttons disabled meanwhile. */
async function busyWhile(task) {
  if (state.busy) return undefined;
  state.busy = true;
  state.notice = null;
  render();
  try {
    return await task();
  } finally {
    state.busy = false;
    await refresh();
    render();
  }
}

const holdSeats = () =>
  busyWhile(async () => {
    const seatIds = [...state.selected];
    const names = labels(seatIds).join(', ');
    const result = await api(`/events/${EVENT_ID}/holds`, {
      method: 'POST',
      body: { userId: buyerId, seatIds },
    });
    if (result.status === 201) {
      adopt(result.data, 'held');
      log(`Held ${names} for you for ${clockText(result.data.expiresInMs)}.`);
      return { ok: true, text: `Held ${names}. The timer is running.` };
    }
    if (result.status === 409) {
      state.notice = { text: 'Someone just took one of those seats. Pick another.', problem: true };
      log(`Nothing was held: one of ${names} was already taken.`, true);
      return { ok: false, text: 'Someone took one of those seats first.' };
    }
    state.notice = { text: explain(result), problem: true };
    return { ok: false, text: explain(result) };
  });

const pay = (scenario) =>
  busyWhile(async () => {
    const result = await api('/demo/pay', {
      method: 'POST',
      body: { holdId: state.hold.id, userId: buyerId, scenario },
    });
    if (!result.ok) {
      state.notice = { text: explain(result), problem: true };
      return { ok: false, text: explain(result) };
    }
    const { deliveries } = result.data;
    const outcome = (deliveries.find((d) => !d.duplicate) ?? deliveries[0]).outcome;
    const repeats = deliveries.filter((d) => d.duplicate).length;

    if (outcome === 'payment_failed') {
      const text = 'Card declined. Your seats are still held, so you can try again.';
      state.notice = { text, problem: true };
      log('The payment failed. Your hold stays until the timer ends.', true);
      return { ok: true, outcome, text };
    }
    if (outcome === 'booked' || outcome === 'already_booked') {
      adopt(state.hold, 'booked');
      const story =
        scenario === 'delayed'
          ? 'Charged before time ran out, so your booking stands.'
          : `The payment notice arrived ${deliveries.length} times. You were booked once; ` +
            `${plural(repeats, 'repeat')} ignored.`;
      const minutes = Math.round(state.info.demoRecycleMs / 60_000);
      state.notice = {
        text: minutes ? `${story} Demo seats go back on sale after ${minutes} minutes.` : story,
      };
      log(story);
      return { ok: true, outcome, text: story };
    }
    state.phase = 'refunded';
    const story =
      scenario === 'late'
        ? 'You were charged after the hold ran out, so the money is returned.'
        : 'The seats could no longer be given to you, so the money is returned.';
    state.notice = { text: story };
    log(`Refund requested. ${story}`, true);
    return { ok: true, outcome, text: story };
  });

const release = () =>
  busyWhile(async () => {
    const names = labels(state.hold.seatIds).join(', ');
    const result = await api(
      `/holds/${state.hold.id}?userId=${encodeURIComponent(buyerId)}`,
      { method: 'DELETE' },
    );
    if (result.status === 204) {
      startOver();
      log(`Released ${names}.`);
    } else {
      state.notice = { text: explain(result), problem: true };
    }
  });

/** The countdown reached zero: ask the server what actually happened. */
const expire = () =>
  busyWhile(async () => {
    const result = await api(`/holds/${state.hold.id}`);
    if (result.ok && result.data.status === 'confirmed') {
      adopt(result.data, 'booked');
      return;
    }
    state.phase = 'expired';
    log(`Your hold on ${labels(state.hold.seatIds).join(', ')} expired.`, true);
  });

async function restoreHold() {
  const id = storage.get('hold');
  if (!id) return;
  const { ok, data } = await api(`/holds/${id}`);
  if (ok && data.userId === buyerId && data.status === 'confirmed') adopt(data, 'booked');
  else if (ok && data.userId === buyerId && data.status === 'active' && data.expiresInMs > 0) {
    adopt(data, 'held');
  } else storage.set('hold', null);
}

/* ---------- Presenter shortcuts (used by the guided demo) ---------- */

/** Makes sure there is an active hold, picking and holding seats if needed. */
async function ensureHeld(count = 3) {
  if (state.phase === 'held') return true;
  if (!pickSeats(count)?.length) return false;
  return (await holdSeats())?.ok === true;
}

/** Another buyer asks for one of the seats I am holding. */
async function rival() {
  const seatId = state.hold.seatIds[0];
  const name = labels([seatId])[0];
  const result = await api(`/events/${EVENT_ID}/holds`, {
    method: 'POST',
    body: { userId: `rival-${randomId()}`, seatIds: [seatId] },
  });
  const text =
    result.status === 409
      ? `The rival was refused at once (status 409), not queued. ${name} is still mine.`
      : `The server answered ${result.status}, which was not expected.`;
  log(`A rival asked for ${name}. ${text}`, result.status !== 409);
  return { ok: result.status === 409, text };
}

/** Skips the two-minute wait by moving the hold's deadline into the past. */
async function expireNow() {
  const result = await api('/demo/expire', {
    method: 'POST',
    body: { holdId: state.hold.id, userId: buyerId },
  });
  if (!result.ok) return { ok: false, text: explain(result) };
  state.deadline = performance.now();
  await expire();
  return { ok: true, text: 'The hold ran out. Those seats are back on sale.' };
}

async function fillHall(percent = 55) {
  const result = await busyWhile(() => api('/demo/fill', { method: 'POST', body: { percent } }));
  if (!result?.ok) return { ok: false, text: explain(result ?? { status: 0 }) };
  await refresh();
  const { quote } = state.event;
  log(`The hall is now ${Math.round(quote.occupancy * 100)}% full.`);
  return {
    ok: true,
    text:
      quote.multiplier > 1
        ? `The hall is ${Math.round(quote.occupancy * 100)}% full, so seats now cost ${rupees(quote.unitPriceCents)} (${quote.multiplier}×).`
        : `The hall is ${Math.round(quote.occupancy * 100)}% full.`,
  };
}

async function resetHall() {
  const result = await busyWhile(() => api('/demo/reset', { method: 'POST' }));
  if (!result?.ok) return { ok: false, text: explain(result ?? { status: 0 }) };
  state.mine.clear();
  storage.set('mine', null);
  startOver();
  await refresh();
  log('The hall was reset: every seat is on sale again.');
  return { ok: true, text: 'Every seat is on sale again, at the normal price.' };
}

/* ---------- The race ---------- */

async function race() {
  const button = $('race-button');
  const busySeats = new Set([...state.selected, ...(state.hold?.seatIds ?? [])]);
  const open = state.event.seats.filter(
    (s) => s.status === 'available' && !busySeats.has(s.id),
  );
  if (!open.length) {
    const text = 'There are no open seats to race for.';
    setText('race-result', text);
    return text;
  }
  const target = open[Math.floor(Math.random() * open.length)];
  const node = seatNodes.get(target.id).node;
  const run = randomId();

  button.disabled = true;
  node.classList.add('racing');
  const crowd = $('crowd');
  crowd.replaceChildren(...Array.from({ length: RACERS }, () => document.createElement('li')));
  crowd.hidden = false;
  setText('race-result', `${RACERS} buyers are asking for ${target.label}…`);

  let story = '';
  try {
    const results = await Promise.all(
      Array.from({ length: RACERS }, async (_, i) => {
        const userId = `race-${run}-${i}`;
        const result = await api(`/events/${EVENT_ID}/holds`, {
          method: 'POST',
          body: { userId, seatIds: [target.id] },
        });
        const kind = result.status === 201 ? 'won' : result.status === 409 ? 'lost' : 'limited';
        crowd.children[i].className = kind;
        return { kind, userId, holdId: result.data?.id };
      }),
    );
    const winners = results.filter((r) => r.kind === 'won');
    const lost = results.filter((r) => r.kind === 'lost').length;
    const limited = RACERS - winners.length - lost;

    if (winners.length > 1) {
      story = `${winners.length} buyers were promised ${target.label}. That is a double booking.`;
    } else if (winners.length === 1) {
      story = `1 buyer got ${target.label}. ${lost} ${lost === 1 ? 'was' : 'were'} turned away.`;
    } else {
      story = `Nobody got ${target.label} this time.`;
    }
    if (limited) story += ` ${limited} did not get an answer because the server was limiting traffic.`;
    setText('race-result', story);
    log(`Race: ${story}`, winners.length > 1);
    await refresh();

    if (winners.length) {
      await pause(3_000);
      await Promise.all(
        winners.map((w) =>
          api(`/holds/${w.holdId}?userId=${encodeURIComponent(w.userId)}`, { method: 'DELETE' }),
        ),
      );
      setText('race-result', `${story} The seat has been released again.`);
      await refresh();
    }
  } finally {
    node.classList.remove('racing');
    button.disabled = false;
  }
  return story;
}

/* ---------- Start ---------- */

function describeRules() {
  const { strategy, redisNodes, holdTtlMs, repoUrl } = state.info;
  const lock = {
    pessimistic: 'The database locks the seat row while one buyer claims it.',
    optimistic: 'The database accepts a claim only if the seat has not changed since it was read.',
    redlock: `A Redis lock across ${plural(redisNodes, 'node')} turns rivals away, then the database checks again.`,
    naive: 'This server runs the naive strategy, broken on purpose: seats can be promised twice.',
  }[strategy];
  setText('rule-lock', lock);
  const wait =
    holdTtlMs % 60_000 === 0
      ? plural(holdTtlMs / 60_000, 'minute')
      : plural(Math.round(holdTtlMs / 1000), 'second');
  setText('rule-hold', `Seats return to sale after ${wait} if payment has not arrived.`);
  if (/^https:\/\//.test(repoUrl)) {
    $('source-link').href = repoUrl;
    $('source').hidden = false;
  }
}

async function loadGuide() {
  const { initGuide } = await import('/guide.js');
  initGuide({
    state,
    $,
    setText,
    rupees,
    plural,
    clockText,
    labels,
    render,
    refresh,
    pickSeats,
    ensureHeld,
    holdSeats,
    pay,
    rival,
    expireNow,
    fillHall,
    resetHall,
    race,
    startOver,
  });
}

async function start(attempt = 0) {
  if (attempt === 0) buildGhostMap();
  const info = await api('/api/info');
  if (info.ok) state.info = info.data;
  if (!info.ok || !(await refresh())) {
    $('loading').querySelector('strong').textContent = 'Still opening the box office';
    setTimeout(() => start(attempt + 1), Math.min(2_000 + attempt * 1_000, 10_000));
    return;
  }
  $('loading').hidden = true;
  describeRules();
  await restoreHold();
  render();
  centrePlan();

  setInterval(tick, 250);
  setInterval(() => {
    if (!document.hidden && !state.busy) refresh();
  }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  $('race-button').addEventListener('click', race);
  if (state.info.demoMode) loadGuide();
}

start();
