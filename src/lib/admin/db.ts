import "server-only";
import { PGlite } from "@electric-sql/pglite";

// Vantage moved from Supabase Postgres to Cloudflare D1 on 2026-11-30 (Sistine Q4-52), so
// the read-only `gamecock_reader` Postgres role is gone. Its replacement is Vantage's read
// API, GET https://vantage.entrpy.co/api/read/gamecock with a bearer key, which returns the
// same scope the role had: every row of site_events_gamecock (our events, internal traffic
// already excluded, no ip_hash), the latest heartbeat and the ingest-gap ledger.
//
// The admin SQL in queries.ts is Postgres (time zones, percentile_cont, regexes, arrays),
// so the rows are loaded into an in-process Postgres (PGlite) and that SQL runs unchanged.
// One instance per server process, refreshed from the API at most once a minute; a refresh
// replaces the tables inside one transaction, so a query never sees half a snapshot.
// Lazy, so `next build` needs no network.

const REFRESH_MS = 60_000;

const SCHEMA = `
  SET TimeZone = 'UTC';
  CREATE TABLE site_events_gamecock (
    id bigint, name text, ts timestamptz, anon_id text, session_id text, url text, path text,
    referrer text, utm_source text, utm_medium text, utm_campaign text, device text,
    browser text, os text, country text, region text, city text, props jsonb
  );
  CREATE TABLE ingest_beats (beat_minute timestamptz);
  CREATE TABLE ingest_gaps (
    id integer, kind text, site_id integer, started_at timestamptz, ended_at timestamptz,
    source text, cause text, note text, detected_at timestamptz
  );`;

type Payload = { events: unknown[]; beats: unknown[]; gaps: unknown[] };

const g = globalThis as unknown as {
  gcReader?: { db: Promise<PGlite>; loadedAt: number; refreshing?: Promise<void> };
};

async function fetchPayload(): Promise<Payload> {
  const url = process.env.VANTAGE_READ_API_URL;
  const key = process.env.VANTAGE_READ_KEY;
  if (!url || !key) throw new Error("VANTAGE_READ_API_URL / VANTAGE_READ_KEY are not set");
  const res = await fetch(url, { headers: { authorization: `Bearer ${key}` }, cache: "no-store" });
  if (!res.ok) throw new Error(`Vantage read API answered ${res.status}`);
  const body = (await res.json()) as Partial<Payload>;
  if (!Array.isArray(body.events) || !Array.isArray(body.beats) || !Array.isArray(body.gaps)) {
    throw new Error("Vantage read API returned an unexpected body");
  }
  return body as Payload;
}

async function load(db: PGlite, p: Payload): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.exec("TRUNCATE site_events_gamecock, ingest_beats, ingest_gaps");
    for (const [table, rows] of [
      ["site_events_gamecock", p.events],
      ["ingest_beats", p.beats],
      ["ingest_gaps", p.gaps],
    ] as const) {
      await tx.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json)`, [
        JSON.stringify(rows),
      ]);
    }
  });
}

/** The loaded in-process database, refreshed from Vantage when older than a minute. */
export async function readerDb(): Promise<PGlite> {
  if (!g.gcReader) {
    const db = (async () => {
      const payload = await fetchPayload();
      const pg = new PGlite();
      await pg.exec(SCHEMA);
      await load(pg, payload);
      return pg;
    })();
    g.gcReader = { db, loadedAt: Date.now() };
    db.catch(() => {
      g.gcReader = undefined; // next request retries instead of caching the failure
    });
    return db;
  }
  const state = g.gcReader;
  const db = await state.db;
  if (Date.now() - state.loadedAt > REFRESH_MS) {
    state.refreshing ??= (async () => {
      try {
        await load(db, await fetchPayload());
        state.loadedAt = Date.now();
      } finally {
        state.refreshing = undefined;
      }
    })();
    // A failed refresh is an error on the page, never stale numbers shown as current.
    await state.refreshing;
  }
  return db;
}

export async function q<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  const db = await readerDb();
  return (await db.query<T>(sql, params)).rows;
}
