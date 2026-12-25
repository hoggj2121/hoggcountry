// Live leaderboard for White Blaze Run, backed by the SCORES_DB D1 binding
// (database "hoggcountry-scores", bound in wrangler.jsonc).
//
// Honor-system by design: there is no account and no sign-up. The game posts
// a display name and a score, and reads back the top 50. Scores are clamped
// server-side to the game's player cap (219,700 — Hogg Country's pinned
// 219,800 stays above every submitted score). If the binding is missing
// (misdeploy), the endpoint fails soft with 503 instead of crashing.

const MAX_SCORE = 219700;
const MAX_NAME_LENGTH = 24;
const MAX_BODY_BYTES = 2048;
const TOP_LIMIT = 50;

interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

interface ScoreRow {
  name: string;
  score: number;
  section: number | null;
  ts: string;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  });
}

function getDb(platform: unknown): D1DatabaseLike | null {
  const env = (platform as { env?: Record<string, unknown> } | undefined)?.env;
  const db = env?.SCORES_DB as D1DatabaseLike | undefined;
  return db && typeof db.prepare === 'function' ? db : null;
}

function sanitizeName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // Strip control characters, collapse whitespace, trim, cap the length.
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 1) return null;
  return cleaned.slice(0, MAX_NAME_LENGTH);
}

export const GET = async ({ platform }: { platform?: unknown }) => {
  const db = getDb(platform);
  if (!db) return json({ ok: false, error: 'scores store unavailable' }, 503);

  try {
    const { results } = await db
      .prepare(
        'SELECT name, score, section, ts FROM scores ORDER BY score DESC, ts ASC, id ASC LIMIT ?'
      )
      .bind(TOP_LIMIT)
      .all<ScoreRow>();

    // datetime('now') stores "YYYY-MM-DD HH:MM:SS" (UTC); present ISO 8601.
    const scores = results.map((row) => ({
      name: row.name,
      score: row.score,
      section: row.section,
      ts: row.ts ? `${row.ts.replace(' ', 'T')}Z` : row.ts
    }));
    return json({ scores });
  } catch {
    return json({ ok: false, error: 'scores read failed' }, 503);
  }
};

export const POST = async ({ request, platform }: { request: Request; platform?: unknown }) => {
  const db = getDb(platform);
  if (!db) return json({ ok: false, error: 'scores store unavailable' }, 503);

  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return json({ ok: false, error: 'expected application/json' }, 400);
  }

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return json({ ok: false, error: 'body too large' }, 400);
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: 'invalid JSON' }, 400);
  }
  if (typeof body !== 'object' || body === null) {
    return json({ ok: false, error: 'invalid body' }, 400);
  }

  const { name: rawName, score: rawScore, section: rawSection } = body as Record<string, unknown>;

  const name = sanitizeName(rawName);
  if (name === null) return json({ ok: false, error: 'invalid name' }, 400);

  if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) {
    return json({ ok: false, error: 'invalid score' }, 400);
  }
  const score = Math.min(MAX_SCORE, Math.max(0, Math.trunc(rawScore)));

  let section: number | null = null;
  if (rawSection !== undefined && rawSection !== null) {
    if (
      typeof rawSection !== 'number' ||
      !Number.isInteger(rawSection) ||
      rawSection < 1 ||
      rawSection > 10
    ) {
      return json({ ok: false, error: 'invalid section' }, 400);
    }
    section = rawSection;
  }

  try {
    await db
      .prepare('INSERT INTO scores (name, score, section) VALUES (?, ?, ?)')
      .bind(name, score, section)
      .run();
  } catch {
    return json({ ok: false, error: 'scores write failed' }, 503);
  }

  return json({ ok: true }, 201);
};
