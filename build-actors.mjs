#!/usr/bin/env node
// Builds actors.json: a pool of popular *movie* actors from TMDb,
// each with their top 4 "known for" movies.
//
// Usage:
//   TMDB_TOKEN=<v4 read access token> node build-actors.mjs
//   (or TMDB_API_KEY=<v3 key>)
// Options (env):
//   PAGES=50          pages of /person/popular to scan (20 people each)
//   OUT=actors.json   output path
//
// Requires Node 18+ (built-in fetch). No dependencies.

import { writeFile } from "node:fs/promises";

// ---- Tunables -------------------------------------------------------------
const PAGES = Number(process.env.PAGES ?? 50);
const OUT = process.env.OUT ?? "actors.json";
const CONCURRENCY = 8;

const MIN_MOVIE_VOTES = 500;   // a movie counts as "notable" at this many votes
const MIN_NOTABLE_MOVIES = 5;  // actor needs at least this many notable movies
const MIN_TV_VOTES = 100;      // a TV show counts as "notable" at this many votes
const MIN_MOVIE_SHARE = 0.6;   // notable movies / (notable movies + notable TV)
const MIN_MOVIE_KNOWN_FOR = 2; // quick pre-filter on /person/popular known_for
const TOP_N = 4;

// TMDb genre IDs to ignore
const DOCUMENTARY = 99;
const TV_TALK = 10767, TV_NEWS = 10763, TV_REALITY = 10764;
const SELF_RE = /^(self|himself|herself|themselves|narrator)\b/i;

// ---- HTTP -----------------------------------------------------------------
const BASE = "https://api.themoviedb.org/3";
const TOKEN = process.env.TMDB_TOKEN;
const API_KEY = process.env.TMDB_API_KEY;
if (!TOKEN && !API_KEY) {
  console.error("Set TMDB_TOKEN (v4 read access token) or TMDB_API_KEY (v3 key).");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tmdb(path, params = {}, attempt = 0) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries({ language: "en-US", ...params })) {
    url.searchParams.set(k, v);
  }
  if (!TOKEN) url.searchParams.set("api_key", API_KEY);

  const res = await fetch(url, {
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
  });

  if (res.status === 429 || res.status >= 500) {
    if (attempt >= 5) throw new Error(`${res.status} on ${path} after retries`);
    const wait = Number(res.headers.get("retry-after") ?? 1) * 1000 * (attempt + 1);
    await sleep(wait);
    return tmdb(path, params, attempt + 1);
  }
  if (!res.ok) throw new Error(`${res.status} on ${path}`);
  return res.json();
}

// Run async fn over items with a fixed number of workers.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    })
  );
  return out;
}

// ---- Filters --------------------------------------------------------------
const isSelf = (c) => SELF_RE.test((c.character ?? "").trim());

function notableMovies(cast) {
  // De-dupe: an actor can appear twice in one movie (two roles).
  const seen = new Map();
  for (const c of cast) {
    if (c.media_type !== "movie") continue;
    if (c.adult || isSelf(c)) continue;
    if (c.genre_ids?.includes(DOCUMENTARY)) continue;
    if (!c.release_date) continue; // unreleased / announced only
    if ((c.vote_count ?? 0) < MIN_MOVIE_VOTES) continue;
    if (!seen.has(c.id)) seen.set(c.id, c);
  }
  return [...seen.values()];
}

function notableTv(cast) {
  const seen = new Set();
  for (const c of cast) {
    if (c.media_type !== "tv") continue;
    if (isSelf(c)) continue;
    if (c.genre_ids?.some((g) => [TV_TALK, TV_NEWS, TV_REALITY].includes(g))) continue;
    if ((c.vote_count ?? 0) < MIN_TV_VOTES) continue;
    seen.add(c.id);
  }
  return seen.size;
}

// ---- Main -----------------------------------------------------------------
async function main() {
  // 1. Collect candidates from /person/popular
  console.log(`Scanning ${PAGES} pages of popular people...`);
  const pageNums = Array.from({ length: PAGES }, (_, i) => i + 1);
  const pages = await mapPool(pageNums, CONCURRENCY, (page) =>
    tmdb("/person/popular", { page })
  );

  const seenIds = new Set();
  const candidates = [];
  for (const p of pages) {
    for (const person of p.results ?? []) {
      if (seenIds.has(person.id)) continue;
      seenIds.add(person.id);
      if (person.adult) continue;
      if (person.known_for_department !== "Acting") continue;
      if (!person.profile_path) continue;
      const movieKnownFor = (person.known_for ?? []).filter(
        (k) => k.media_type === "movie"
      ).length;
      if (movieKnownFor < MIN_MOVIE_KNOWN_FOR) continue;
      candidates.push(person);
    }
  }
  console.log(`${seenIds.size} people scanned, ${candidates.length} candidates.`);

  // 2. Pull combined credits and apply movie-actor filters
  let done = 0;
  const results = await mapPool(candidates, CONCURRENCY, async (person) => {
    let credits;
    try {
      credits = await tmdb(`/person/${person.id}/combined_credits`);
    } catch (err) {
      console.warn(`  skip ${person.name}: ${err.message}`);
      return null;
    } finally {
      if (++done % 50 === 0) console.log(`  ${done}/${candidates.length}`);
    }

    const movies = notableMovies(credits.cast ?? []);
    const tvCount = notableTv(credits.cast ?? []);
    if (movies.length < MIN_NOTABLE_MOVIES) return null;
    if (movies.length / (movies.length + tvCount) < MIN_MOVIE_SHARE) return null;

    const knownFor = movies
      .sort((a, b) => b.vote_count - a.vote_count)
      .slice(0, TOP_N)
      .map((m) => ({
        id: m.id,
        title: m.title,
        year: Number(m.release_date.slice(0, 4)) || null,
        poster: m.poster_path ?? null,
        character: m.character || null,
      }));

    return {
      id: person.id,
      name: person.name,
      profile: person.profile_path,
      popularity: person.popularity,
      knownFor,
    };
  });

  // 3. Rank by popularity and write
  const actors = results
    .filter(Boolean)
    .sort((a, b) => b.popularity - a.popularity)
    .map((a, i) => ({ ...a, rank: i + 1 }));

  const payload = {
    generatedAt: new Date().toISOString(),
    imageBase: "https://image.tmdb.org/t/p/",
    count: actors.length,
    actors,
  };
  await writeFile(OUT, JSON.stringify(payload, null, 2));
  console.log(`Wrote ${actors.length} movie actors to ${OUT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
