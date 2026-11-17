import { formatClock, isDepartureList, renderBoard, summarise, type Departure, type StatusKind } from './board.js';
import { DEFAULT_TERMINAL, TERMINALS, findTerminal } from './terminals.js';

const REFRESH_MS = 15_000;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing element #${id}`);
  return found as T;
}

const picker = element<HTMLSelectElement>('terminal');
const heading = element<HTMLHeadingElement>('terminal-name');
const updated = element<HTMLParagraphElement>('updated');
const notice = element<HTMLDivElement>('notice');
const noticeTitle = element<HTMLHeadingElement>('notice-title');
const noticeText = element<HTMLParagraphElement>('notice-text');
const table = element<HTMLTableElement>('board');
const rows = element<HTMLTableSectionElement>('board-rows');
const code = element<HTMLSpanElement>('terminal-code');
const liveText = element<HTMLSpanElement>('live-text');
const clock = element<HTMLSpanElement>('clock');
const tick = element<HTMLSpanElement>('tick');
const summary = element<HTMLUListElement>('summary');

// What the page is showing, for the styles: the live badge, the loading skeleton and the map.
type State = 'loading' | 'live' | 'stale' | 'down' | 'offline' | 'unknown';
const STATE_LABELS: Record<State, string> = {
  loading: 'Connecting',
  live: 'Live',
  stale: 'Reconnecting',
  down: 'Unavailable',
  offline: 'Offline',
  unknown: 'Not found',
};

function setState(state: State): void {
  document.body.dataset.state = state;
  liveText.textContent = STATE_LABELS[state];
}

function showSummary(departures: readonly Departure[]): void {
  const counts = summarise(departures);
  for (const kind of ['ontime', 'boarding', 'delayed', 'changed'] as StatusKind[]) {
    const count = element<HTMLSpanElement>(`count-${kind}`);
    count.textContent = String(counts[kind]);
    const tally = count.parentElement;
    if (tally) tally.hidden = kind !== 'ontime' && counts[kind] === 0;
  }
  summary.hidden = departures.length === 0;
}

let terminal = new URLSearchParams(window.location.search).get('terminal') || DEFAULT_TERMINAL;
// The last good answer for this terminal, kept on screen if a refresh fails.
let shown: { at: Date; departures: Departure[] } | null = null;
let timer: number | undefined;
let latest = 0;

function fillPicker(): void {
  const cities = [...new Set(TERMINALS.map((t) => t.city))];
  for (const city of cities) {
    const group = document.createElement('optgroup');
    group.label = city;
    for (const t of TERMINALS.filter((candidate) => candidate.city === city)) {
      const option = document.createElement('option');
      option.value = t.code;
      option.textContent = `${t.name} (${t.code})`;
      group.append(option);
    }
    picker.append(group);
  }
}

function showTerminal(): void {
  const known = findTerminal(terminal);
  heading.textContent = known ? `${known.name}, ${known.city}` : terminal;
  code.textContent = known ? known.code : '';
  code.hidden = !known;
  document.body.dataset.city = known ? known.city : '';
  document.title = known ? `${known.name} departures · Waypoint` : 'Departures · Waypoint';
  picker.value = known ? terminal : '';
}

function showNotice(kind: 'unknown' | 'down' | 'offline' | 'stale', title: string, text: string): void {
  notice.className = `notice notice-${kind}`;
  noticeTitle.textContent = title;
  noticeText.textContent = text;
  notice.hidden = false;
}

function showBoard(departures: Departure[], at: Date): void {
  renderBoard(rows, departures, at);
  showSummary(departures);
  table.hidden = false;
  updated.textContent = `Updated ${formatClock(at)}`;
}

// The API is failing or can't be reached. Keep the last departures on screen if there are any.
function showFailure(offline: boolean): void {
  const tryAgain = `This page tries again every ${REFRESH_MS / 1000} seconds.`;
  if (shown) {
    showBoard(shown.departures, shown.at);
    updated.textContent = `Last updated ${formatClock(shown.at)}`;
    setState('stale');
    showNotice('stale', 'These departures may be out of date', `We can't refresh them at the moment. ${tryAgain} At the terminal, the screens and staff have the latest times.`);
    return;
  }
  table.hidden = true;
  summary.hidden = true;
  updated.textContent = '';
  setState(offline ? 'offline' : 'down');
  if (offline) {
    showNotice('offline', "You're offline", `Departures need an internet connection. Check your data or Wi-Fi. ${tryAgain}`);
  } else {
    showNotice('down', "Departures aren't available right now", `Something is wrong at our end, not on your phone. ${tryAgain} At the terminal, the screens and staff have the latest times.`);
  }
}

async function refresh(): Promise<void> {
  const asked = terminal;
  const turn = ++latest;
  let response: Response;
  try {
    response = await fetch(`/api/departures?terminal=${encodeURIComponent(asked)}`, { headers: { accept: 'application/json' }, cache: 'no-store' });
  } catch {
    if (turn === latest) showFailure(!navigator.onLine);
    return;
  }
  // The passenger picked another terminal while this was on its way.
  if (turn !== latest) return;

  if (response.status === 404) {
    shown = null;
    table.hidden = true;
    summary.hidden = true;
    updated.textContent = '';
    setState('unknown');
    showNotice('unknown', `We don't know a terminal called ${asked}`, 'Check the code, or choose a terminal from the list above.');
    // Asking again won't change the answer.
    stopTimer();
    return;
  }

  let body: unknown;
  try {
    body = response.ok ? await response.json() : null;
  } catch {
    body = null;
  }
  if (!isDepartureList(body)) {
    showFailure(false);
    return;
  }

  const at = new Date();
  shown = { at, departures: body };
  notice.hidden = true;
  showBoard(body, at);
  setState('live');
  // Restart the bar that fills up until the next refresh (two identical animations, swapped).
  tick.dataset.tick = tick.dataset.tick === 'a' ? 'b' : 'a';
  if (body.length === 0) showNotice('stale', 'No departures listed', 'There are no more departures listed for this terminal at the moment.');
}

function stopTimer(): void {
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
}

function start(): void {
  stopTimer();
  shown = null;
  showTerminal();
  notice.hidden = true;
  table.hidden = true;
  summary.hidden = true;
  setState('loading');
  updated.textContent = 'Loading departures…';
  timer = window.setInterval(() => void refresh(), REFRESH_MS);
  void refresh();
}

picker.addEventListener('change', () => {
  if (!picker.value) return;
  terminal = picker.value;
  const address = new URL(window.location.href);
  address.searchParams.set('terminal', terminal);
  window.history.pushState(null, '', address);
  start();
});

window.addEventListener('popstate', () => {
  terminal = new URLSearchParams(window.location.search).get('terminal') || DEFAULT_TERMINAL;
  start();
});

// Coming back online, or back to the tab, is a good moment to refresh.
window.addEventListener('online', () => void refresh());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && timer !== undefined) void refresh();
});

// The terminal's own clock, above the board.
function showClock(): void {
  clock.textContent = formatClock(new Date());
}

fillPicker();
showClock();
window.setInterval(showClock, 1000);
start();
