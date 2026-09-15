// Live finance manager standings, read from SnowflakeConnect.
//
// The status columns used to show whatever the nightly texting job last wrote
// into WordPress, which meant a morning the job did not run left the whole
// dashboard reading yesterday's — or, when it had been down a while, April's.
// These come from the same feed the job reads, so the column is current the
// moment the page loads.
//
// Nothing here writes anything: the stored statuses stay exactly as the job
// left them, and are still what a manager's texts are decided from. This is
// the live view on top.
import { SNOWFLAKE_API_BASE, SNOWFLAKE_API_KEY } from './apiConfig';

export interface LiveStatusRow {
  name: string;
  store: string;
  status: string;
  units: number;
  points: number;
  powerRanking: number | null;
  backPVR: number | null;
}

export interface LiveStatusFeed {
  rows: LiveStatusRow[];
  // Which month these standings are for, as the feed labels it ("Aug 2026").
  month: string;
  // When SnowflakeConnect last re-queried Snowflake, not when we fetched.
  lastRefreshed: string | null;
}

// SnowflakeConnect spells the bottom tier "Under Performer"; everywhere in
// this dashboard it is one word. Folded here so the two sources cannot
// disagree over a space.
const STATUS_SPELLINGS: Record<string, string> = {
  'under performer': 'Underperformer',
  underperformer: 'Underperformer',
  mentor: 'Mentor',
  hitter: 'Hitter',
  builder: 'Builder',
};

const normalizeStatus = (raw: unknown): string => {
  const text = String(raw ?? '').trim();
  return STATUS_SPELLINGS[text.toLowerCase()] ?? text;
};

// First names the two sides spell differently for the same person. Only ever
// consulted once the surnames already match, so a nickname cannot pull a
// status onto a different family. Mirrors NICKNAME_SETS in
// scripts/manager_texts.py.
const NICKNAME_SETS: string[][] = [
  ['john', 'johnathon', 'johnathan', 'jonathan', 'jon', 'johnny', 'jack'],
  ['michael', 'mike', 'mikey', 'mick'],
  ['christopher', 'chris', 'kris', 'topher'],
  ['william', 'will', 'bill', 'billy', 'willie'],
  ['robert', 'rob', 'bob', 'bobby', 'robbie'],
  ['richard', 'rick', 'rich', 'dick', 'ricky'],
  ['james', 'jim', 'jimmy', 'jamie'],
  ['joseph', 'joe', 'joey'],
  ['daniel', 'dan', 'danny'],
  ['david', 'dave', 'davey'],
  ['thomas', 'tom', 'tommy'],
  ['matthew', 'matt', 'matty'],
  ['anthony', 'tony'],
  ['nicholas', 'nick', 'nicolas', 'nico'],
  ['zachary', 'zach', 'zack', 'zak'],
  ['kenneth', 'ken', 'kenny'],
  ['stephen', 'steven', 'steve', 'stevie'],
  ['benjamin', 'ben', 'benny'],
  ['samuel', 'sam', 'sammy'],
  ['alexander', 'alex', 'alexandro', 'alejandro'],
  ['andrew', 'andy', 'drew'],
  ['charles', 'charlie', 'chuck', 'chas'],
  ['jeffrey', 'jeff', 'geoff', 'geoffrey'],
  ['timothy', 'tim', 'timmy'],
  ['gregory', 'greg', 'gregg'],
  ['patrick', 'pat', 'paddy'],
  ['ronald', 'ron', 'ronnie'],
  ['russell', 'russ', 'rusty'],
  ['vincent', 'vince', 'vinny'],
  ['edward', 'ed', 'eddie', 'eddy'],
  ['phillip', 'philip', 'phil'],
  ['raymond', 'ray'],
  ['lawrence', 'larry'],
  ['douglas', 'doug'],
  ['francis', 'frank', 'franklin', 'frankie'],
  ['peter', 'pete'],
  ['gerald', 'jerry', 'gerry'],
  ['terrence', 'terrance', 'terry'],
  ['mitchell', 'mitch'],
  ['jesus', 'chuy'],
  ['cameron', 'cam'],
];

/** Lowercase letters and single spaces, so "JOSE PERALTA-JIMENEZ" and
 *  "José Peralta Jimenez" compare equal. */
const normalizeName = (raw: unknown): string =>
  String(raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim();

/** Whether two first names belong to the same person: equal, a known
 *  nickname, a prefix of 3+ characters ("dan"/"daniel"), or a bare initial. */
const firstNamesAgree = (a: string, b: string): boolean => {
  if (!a || !b) return false;
  if (a === b) return true;
  if (NICKNAME_SETS.some(group => group.includes(a) && group.includes(b))) return true;

  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 1) return long.startsWith(short);
  return short.length >= 3 && long.startsWith(short);
};

/** Surnames match outright, or share a part — for the compound names where
 *  one source keeps both halves and the other keeps one. */
const lastNamesAgree = (a: string[], b: string[]): boolean =>
  a.join(' ') === b.join(' ') || a.some(part => b.includes(part));

/**
 * Builds the roster-person → live-standing lookup.
 *
 * Same rules the texting job matches on, in the same order: the exact name
 * first, then a surname match with a first name that agrees. A name that fits
 * two people in the feed returns nothing rather than guessing — a status
 * shown against the wrong manager is worse than a blank one.
 */
export function buildStatusLookup(
  rows: LiveStatusRow[]
): (firstName: unknown, lastName: unknown) => LiveStatusRow | null {
  const byName = new Map<string, LiveStatusRow>();
  for (const row of rows) {
    const key = normalizeName(row.name);
    if (key && !byName.has(key)) byName.set(key, row);
  }

  const cache = new Map<string, LiveStatusRow | null>();

  return (firstName, lastName) => {
    const lookup = normalizeName(`${String(firstName ?? '')} ${String(lastName ?? '')}`);
    if (!lookup) return null;
    if (cache.has(lookup)) return cache.get(lookup) ?? null;

    let found: LiveStatusRow | null = byName.get(lookup) ?? null;

    if (!found) {
      const parts = lookup.split(' ');
      if (parts.length >= 2) {
        const candidates: LiveStatusRow[] = [];
        for (const [name, row] of byName) {
          const other = name.split(' ');
          if (other.length < 2) continue;
          if (firstNamesAgree(parts[0], other[0]) && lastNamesAgree(parts.slice(1), other.slice(1))) {
            candidates.push(row);
          }
        }
        // Exactly one, or nobody. Two people who both fit is ambiguous.
        if (candidates.length === 1) found = candidates[0];
      }
    }

    cache.set(lookup, found);
    return found;
  };
}

const monthLabel = (date: Date): string =>
  `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()]} ${date.getFullYear()}`;

/**
 * Fetches this month's standings. Returns null when the feed can't be read —
 * no API key, the server is down, the key was rejected — and the dashboard
 * falls back to the stored statuses rather than showing empty columns.
 */
export async function fetchLiveStatuses(): Promise<LiveStatusFeed | null> {
  if (!SNOWFLAKE_API_KEY) return null;

  try {
    const response = await fetch(`${SNOWFLAKE_API_BASE}/reports/financeManagers`, {
      headers: { 'X-API-Key': SNOWFLAKE_API_KEY },
    });
    if (!response.ok) return null;

    const payload = await response.json();
    const all: Record<string, unknown>[] = Array.isArray(payload?.data) ? payload.data : [];
    if (all.length === 0) return null;

    // This month by preference. On the first of the month, before anybody has
    // written a deal, there is no row for it yet — so fall back to the newest
    // month the feed does have and let the caller say which it is.
    const wanted = monthLabel(new Date());
    const months = new Set(all.map(r => String(r.Month ?? '')));
    const month = months.has(wanted)
      ? wanted
      : [...months]
          .filter(Boolean)
          .sort((a, b) => Date.parse(`1 ${a}`) - Date.parse(`1 ${b}`))
          .pop() ?? wanted;

    const rows: LiveStatusRow[] = all
      .filter(r => String(r.Month ?? '') === month)
      .map(r => ({
        name: String(r['Finance Manager'] ?? '').trim(),
        store: String(r.Store ?? '').trim(),
        status: normalizeStatus(r.Status),
        units: Number(r.Units) || 0,
        points: Number(r.Points) || 0,
        powerRanking: r['Power Ranking'] == null ? null : Number(r['Power Ranking']),
        backPVR: r['Back PVR'] == null ? null : Number(r['Back PVR']),
      }))
      .filter(r => r.name);

    return { rows, month, lastRefreshed: payload?.lastRefreshed ?? null };
  } catch {
    return null;
  }
}
