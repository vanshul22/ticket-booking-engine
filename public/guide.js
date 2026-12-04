// The guided demo: a presenter bar that walks through the booking engine step by step.
// Loaded only when the server is in demo mode. Every action prepares what it needs, so a
// presenter can jump between steps in any order.

const STORAGE_KEY = 'guide-step';

const store = {
  get() {
    try {
      return sessionStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  },
  set(value) {
    try {
      if (value === null) sessionStorage.removeItem(STORAGE_KEY);
      else sessionStorage.setItem(STORAGE_KEY, String(value));
    } catch {
      // nothing to do
    }
  },
};

const outcome = (result, fallback) => result?.text ?? fallback;

function buildSteps(g) {
  const unit = () => g.rupees(g.state.hold?.unitPriceCents ?? g.state.event.quote.unitPriceCents);
  const holdTime = () => {
    const ms = g.state.info.holdTtlMs;
    return ms % 60_000 === 0 ? g.plural(ms / 60_000, 'minute') : g.plural(Math.round(ms / 1000), 'second');
  };
  const mine = () => g.labels(g.state.hold?.seatIds ?? []).join(', ');

  /** Leaves an expired hold in place, creating one if needed. */
  const ensureExpired = async () => {
    if (g.state.phase === 'expired') return true;
    if (!(await g.ensureHeld(1))) return false;
    return (await g.expireNow()).ok;
  };

  return [
    {
      title: 'The problem',
      say: () =>
        'Thousands of people want the same seats at the same moment, and a seat must never be sold twice. ' +
        'Everything on this page is live: the seats, prices and timers all come from a real database.',
      point: 'The seating plan and the price come from the server, not from a mock-up.',
      actions: [
        {
          label: 'Pick 3 seats for me',
          run: async () => {
            const picked = g.pickSeats(3);
            if (picked === null) return 'You already hold seats. Release them first.';
            return picked.length
              ? `Picked ${picked.join(', ')}. Nothing is reserved yet, so anyone could still take them.`
              : 'No three seats side by side are free. Reset the hall in the last step.';
          },
        },
      ],
    },
    {
      title: 'Hold the seats',
      say: () =>
        `Holding locks these seats for ${holdTime()}. The database locks each seat row, so only one buyer can win, ` +
        'and the price is frozen at the moment of the hold.',
      point: 'The ticket on the right fills in, and a countdown starts.',
      actions: [
        {
          label: 'Hold the seats',
          run: async () => {
            if (g.state.phase === 'held') return `Already holding ${mine()}.`;
            if (!g.state.selected.size && !g.pickSeats(3)?.length) {
              return 'No three seats side by side are free. Reset the hall in the last step.';
            }
            return outcome(await g.holdSeats(), 'Try again in a moment.');
          },
        },
      ],
    },
    {
      title: 'A rival wants the same seat',
      say: () =>
        'Now another buyer asks for one of my seats. They are refused straight away rather than queued, ' +
        'so a popular seat cannot tie up the whole system.',
      point: 'Look at the log under the plan: the rival gets a 409.',
      actions: [
        {
          label: 'Send a rival buyer',
          run: async () => {
            if (!(await g.ensureHeld(3))) return 'Could not hold seats first. Reset the hall in the last step.';
            return outcome(await g.rival(), 'Try again.');
          },
        },
      ],
    },
    {
      title: 'Pay once, notice three times',
      say: () =>
        'Payment providers retry, so the confirmation can arrive several times. We store each event id in the same ' +
        'transaction as the booking, so the booking and the charge happen only once.',
      point: 'The ticket gets stamped Booked, and the message says two repeats were ignored.',
      actions: [
        {
          label: 'Pay now',
          run: async () => {
            if (!(await g.ensureHeld(3))) return 'Could not hold seats first. Reset the hall in the last step.';
            return outcome(await g.pay('success'), 'Try again.');
          },
        },
      ],
    },
    {
      title: 'Twenty buyers, one seat',
      say: () =>
        'The real test: twenty buyers go after the same seat at the same moment. Exactly one must win. ' +
        'On the deliberately broken naive strategy, several would.',
      point: 'The figures show one marigold winner. The README compares all four strategies.',
      actions: [{ label: 'Race 20 buyers', run: async () => (await g.race()) || 'Try again.' }],
    },
    {
      title: 'Prices follow demand',
      say: () =>
        'From half full, prices step up, and a rush of attempts adds a premium. ' +
        'The price is frozen when you hold, so there is no surprise at checkout.',
      point: 'A High demand line appears above the plan, and the price per seat changes.',
      actions: [
        {
          label: 'Fill half the hall',
          run: async () => outcome(await g.fillHall(55), 'Try again in a moment.'),
        },
      ],
    },
    {
      title: 'Time runs out',
      say: () =>
        `If a buyer never pays, the seats must come back. A real hold lasts ${holdTime()}, so I will skip the wait.`,
      point: 'The ticket is stamped Expired and its seats return to the plan.',
      actions: [
        {
          label: 'Hold a seat and let it expire',
          run: async () => {
            if (g.state.phase === 'expired') return 'The hold has already expired.';
            if (!(await g.ensureHeld(1))) return 'Could not hold a seat first. Reset the hall in the last step.';
            return (await g.expireNow()).text;
          },
        },
      ],
    },
    {
      title: 'A late payment',
      say: () =>
        'What if the money arrives after the hold expired? If the buyer paid in time and the seat is still free, ' +
        'we honour it. If they paid too late, we refund.',
      point: 'Run both: the first books the seat, the second is refunded.',
      actions: [
        {
          label: 'Charged in time, notice delayed',
          run: async () => {
            if (!(await ensureExpired())) return 'Could not prepare an expired hold.';
            return outcome(await g.pay('delayed'), 'Try again.');
          },
        },
        {
          label: 'Charged after time ran out',
          run: async () => {
            if (!(await ensureExpired())) return 'Could not prepare an expired hold.';
            return outcome(await g.pay('late'), 'Try again.');
          },
        },
      ],
    },
    {
      title: 'Under the hood',
      say: () =>
        'Behind this: PostgreSQL row locks, an idempotency table, events written into the write-ahead log, and four ' +
        'locking strategies that I benchmarked against each other. The code and the measurements are on GitHub.',
      point: 'Open the links below for the strategy comparison and the design notes.',
      links: true,
      actions: [{ label: 'Reset the hall', run: async () => outcome(await g.resetHall(), 'Try again.') }],
    },
  ];
}

export function initGuide(g) {
  const steps = buildSteps(g);
  const root = g.$('guide');
  const start = g.$('guide-start');
  let index = 0;
  let running = false;

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (label, className, onClick) => {
    const node = element('button', className, label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  };

  function close() {
    root.hidden = true;
    start.hidden = false;
    store.set('off');
    document.documentElement.style.setProperty('--guide-h', '0px');
  }

  function go(next) {
    index = Math.max(0, Math.min(steps.length - 1, next));
    store.set(index);
    draw();
  }

  /** Runs an action and shows what it did, without redrawing the whole bar. */
  async function run(action, result, buttons) {
    if (running) return;
    running = true;
    buttons.forEach((b) => (b.disabled = true));
    result.textContent = 'Working…';
    try {
      result.textContent = await action.run();
    } catch {
      result.textContent = 'Something went wrong. Try the step again.';
    } finally {
      running = false;
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  function draw() {
    const step = steps[index];
    const inner = element('div', 'wrap guide-inner');

    const copy = element('div', 'guide-copy');
    const heading = element('p', 'guide-heading');
    heading.append(
      element('span', 'guide-count', `Step ${index + 1} of ${steps.length}`),
      element('strong', 'guide-title', step.title),
    );
    const say = element('p', 'guide-say');
    say.append(element('b', '', 'Say: '), document.createTextNode(`“${step.say()}”`));
    const point = element('p', 'guide-point');
    point.append(element('b', '', 'Point at: '), document.createTextNode(step.point));
    const result = element('p', 'guide-result');
    result.setAttribute('role', 'status');
    copy.append(heading, say, point);

    const { repoUrl } = g.state.info;
    if (step.links && /^https:\/\//.test(repoUrl)) {
      const list = element('p', 'guide-links');
      for (const [label, path] of [
        ['Strategy comparison', '#proof'],
        ['Interview notes', '/blob/main/docs/INTERVIEW.md'],
        ['Write-ahead log notes', '/blob/main/docs/WAL.md'],
        ['Demo script', '/blob/main/docs/DEMO-SCRIPT.md'],
      ]) {
        const link = element('a', '', label);
        link.href = repoUrl + path;
        link.target = '_blank';
        link.rel = 'noopener';
        list.append(link);
      }
      copy.append(list);
    }
    copy.append(result);

    const controls = element('div', 'guide-controls');
    const actions = element('div', 'guide-actions');
    const actionButtons = [];
    step.actions.forEach((action, i) => {
      const node = button(action.label, i === 0 ? 'button primary' : 'button secondary', () =>
        run(action, result, actionButtons),
      );
      actionButtons.push(node);
      actions.append(node);
    });

    const nav = element('div', 'guide-nav');
    const back = button('Back', 'guide-link', () => go(index - 1));
    back.disabled = index === 0;
    const next = button(index === steps.length - 1 ? 'Finish' : 'Next step', 'guide-link', () =>
      index === steps.length - 1 ? close() : go(index + 1),
    );
    nav.append(back, next, button('Close guide', 'guide-link', close));

    const dots = element('ol', 'guide-dots');
    steps.forEach((s, i) => {
      const dot = element('li', i === index ? 'on' : i < index ? 'done' : '');
      dot.title = s.title;
      dots.append(dot);
    });

    controls.append(actions, nav, dots);
    inner.append(copy, controls);
    root.replaceChildren(inner);
    root.hidden = false;
    start.hidden = true;
    syncHeight();
  }

  /** The ticket sticks below the bar, so it needs to know how tall the bar is. */
  function syncHeight() {
    const height = root.hidden ? 0 : root.offsetHeight;
    document.documentElement.style.setProperty('--guide-h', `${height}px`);
  }
  new ResizeObserver(syncHeight).observe(root);

  start.hidden = false;
  start.addEventListener('click', () => go(0));

  const wanted = new URLSearchParams(location.search).has('guide');
  const saved = store.get();
  if (wanted) go(0);
  else if (saved !== null && saved !== 'off' && Number.isInteger(Number(saved))) go(Number(saved));
}
