# MySwitzerland Attractions — Local Mirror

> The sync described in section 2 now lives in the shared engine `backend/src/utils/mirrorSync.js` (resumable, rate-limit backoff, one monthly run per night), added with the destinations mirror; see `mys-destinations-local-mirror-spec.md`. Behaviour for attractions is otherwise as described here.

## Overview

Attractions use up most of the MySwitzerland quota (1 req/s, bursts of 10, **1,000 requests/day per key**; MySwitzerland confirmed by email that there are no higher quotas). The routes are already behind the Redis cache, but it rarely gets a hit. Every list query is a radius search around one destination (`geo.dist=lat,lon,meters`), and the cache key is the full URL. That gives ~4,150 destinations × 5 languages × page × radius slider × search text, so a crawler walking the sitemap misses on almost every page. One SSR destination render = 2 calls (destination + nearby attractions).

MySwitzerland's own advice: fetch the data on the server periodically and serve pages from that copy. This spec stores every attraction in Mongo, refreshes it **monthly**, and answers `/attractions`, `/searchattractions` and `/attractions/:id` from Mongo. Visitors and bots then use no attractions quota at all; a full refresh costs **147 calls a month**.

---

## Findings this design relies on (checked with `MYS_DEV_KEY`, 2026-12-07)

- **Size:** en 1,470 · de 1,468 · fr 1,458 · it 1,448 · es 1,365 attractions = **147 pages of 50**. `hitsPerPage` is capped at 50 (asking for 200 returns 50). ~250 KB per page, ~37 MB in total. Spanish is real Spanish, not an English fallback.
- **Radius results are a subset of the full list, and can be reproduced exactly.** For Zermatt and Luzern (20 km, with and without the winter/Grand Tour facet): every live result is in the unfiltered list, and filtering the full list locally (haversine ≤ radius + the season rule) gave **identical sets** (24/36/38/70 records, matching `totalElements`).
- **Order:** MySwitzerland sorts radius results by distance. Each result set had at most one pair out of order, at most 5 m apart; the first 5 cards were the same set every time. `$geoNear` order matches for practical purposes.
- **Detail = list record:** `/v1/attractions/:id?expand=true&striphtml=false` returns the same object as the list record (ignoring `links`), so `/attractions/:id` can be served from the list sync.
- **`placeId`** (used only by the AI tool) matches `record.containedInPlace.identifier` exactly (checked: 6 of 6).
- **Season data:** in `record.classification[]`, entries named `seasons` (values `summer|winter|spring|autumn`) and `geographicallocations` (value `alonggrandtour`). About half the records have no season tag; today's filter hides those unless they're on the Grand Tour, so the local filter must too.

---

## 1. Model — `backend/src/models/MysAttraction.js`

One document per attraction per language:

| Field | Source |
|---|---|
| `identifier`, `lang` | record id, sync language |
| `record` | the full raw record as returned (`expand=true&striphtml=false`) — this is what the API returns to the frontend |
| `location` | GeoJSON `Point [lon, lat]`; **omitted** when geo is missing/0,0 (same rule as `hasValidGeo`), which keeps the record out of every list but still lets `/:id` serve it |
| `seasons`, `geoLocations` | value names from the matching `classification` entries |
| `placeId` | `record.containedInPlace.identifier` |
| `rank` | position in MySwitzerland's unfiltered list order (used for non-geo queries) |
| `searchText`, `textLang` | name + abstract + description with HTML removed; `textLang` = `english|german|french|italian|spanish` |
| `syncRun`, `syncedAt` | id/time of the run that last wrote it |

Indexes: unique `{ identifier: 1, lang: 1 }`; `2dsphere` on `location`; `{ lang: 1, placeId: 1 }`; text index on `searchText` with `language_override: 'textLang'`.

Sync state, collection `mys_sync_state`, doc `_id: 'attractions'`: `lastSuccessAt`, `lastAttemptAt`, `lastError`, `lockUntil`, `counts` (per language).

---

## 2. Sync job — `backend/src/utils/attractionSync.js`

Request, for each language `en de fr it es`, page 0 … `totalPages − 1`:

```
GET {MYS_ENDPOINT}/v1/attractions/?lang=<l>&page=<n>&hitsPerPage=50&expand=true&striphtml=false
```

No `geo.dist`, facet, `placeId` or `query`: the full list. Uses `mysApiKey()` (prod key in production, dev key elsewhere) and the global axios, so each call shows up in the call log as `via: "background"`.

- **Pacing:** strictly one request at a time, ≥1.1 s apart (~2.5 min per full run).
- **Writes:** upserts each page with the current `syncRun` as it arrives (`bulkWrite`).
- **Failure:** any error (429, 5xx, network) stops the run and records `lastError`. Documents from the previous run stay untouched, so the site keeps serving the old data.
- **Removal:** only after **all 5 languages finish**, delete docs whose `syncRun` isn't the current run. Guard: if a language's `totalElements` is below 50% of its current stored count, skip deletion for that language and log a warning (protects against a broken/empty upstream response). The run still counts as a success, so it isn't retried nightly; the next monthly run checks again.
- **Lock:** `lockUntil` (now + 15 min) set atomically before starting, so a restart mid-run or a manual run can't overlap.

### Schedule

An in-process check in `server.js` (no new dependency), every hour, same `NODE_ENV !== 'test'` guard as `connectDB()`:

- The collection is **empty** → run immediately (fresh deploy / new environment).
- Otherwise run only if `lastSuccessAt` is **older than 30 days** AND `lastAttemptAt` is older than 20 h AND the Zurich time is between 03:00 and 05:00. (20 h rather than 24 h so the hourly check doesn't miss the next night's window by a few minutes.)
- While the collection is empty, at most one attempt per hour.

So a failed run retries the next night instead of waiting a month. `MYS_SYNC_DISABLED=true` turns the scheduler off (e.g. on a second local stack).

### Manual run — `backend/src/scripts/syncAttractions.js`

```
docker exec activswitzerland_backend node src/scripts/syncAttractions.js
```

Runs the same job once (respects the lock) and prints per-language counts. Use it after deploying and whenever a refresh is wanted before the next monthly date.

---

## 3. Read endpoints — `backend/src/controllers/myswitzerland.js`

Same routes, same query parameters, same response shape. The frontend only reads `data.data` and `data.meta.page.totalElements`, so no frontend changes.

```json
{ "success": true, "data": { "data": [ <record>, … ], "meta": { "page": { "size", "totalElements", "totalPages", "number" } } } }
```

Shared rules:

- Query values are used only when they're plain strings (a repeated parameter arrives as an array and is ignored), since they go into Mongo filters. An unparseable `geo.dist` is ignored.
- Filter `lang = req.query.language` (default `en`).
- **Season rule** (current season computed when the request comes in, as today): `seasons` contains the current season **or** `geoLocations` contains `alonggrandtour`.
- `page` (0-based), `hitsPerPage` capped at 50.
- Only documents with `location` are listed.
- `stripHtml=true` → remove HTML tags from `abstract`/`description` before returning; otherwise return the stored record unchanged.

**`getAttractions`**
- With `geo.dist=lat,lon,meters`: aggregation `$geoNear` (`key: 'location'`, `spherical`, `maxDistance: meters`, `query: { lang, …season }`) → `$sort { distance, rank }` → `$skip` → `$limit`. The `rank` tie-break matters: several attractions share exact coordinates (three at 232 m in Zermatt), and without it their order can change between requests, so paging could repeat or skip one. With it, ties come out in MySwitzerland's order. Count with `countDocuments` using `$geoWithin: { $centerSphere: [[lon, lat], meters / 6378100] }`.
- With `placeId`: filter `placeId`, sort `rank`.
- Neither: sort `rank`.

**`searchAttractions`**: `$text: { $search }` + `lang` + season rule (+ `$geoWithin` when `geo.dist` is given; `$text` can't combine with `$geoNear`), sorted by `textScore`. Ranking will differ somewhat from MySwitzerland's search; accepted.

**`getAttraction`**: find `{ identifier, lang }` → return `{ success, data: record }` as today. **Not found** → the existing live call (for attractions added since the last sync); on success, upsert it into the collection so the next request is local.

### Routes — `backend/src/routes/myswitzerland.js`

- Remove `cacheResponse()` from `/attractions` and `/searchattractions`: they no longer call upstream, and Redis would only add up to 24 h of extra staleness after a sync.
- Keep `cacheResponse()` on `/attractions/:id`: its failure cache and request coalescing still protect the live fallback.

---

## 4. AI tools — `backend/src/utils/myswitzerland.js`

`fetchAttractionsForPlace(placeId, lang)` reads Mongo: `{ lang, placeId, location exists }`, sorted by `rank`, limit 8. No live call. The destination functions in this file are unchanged.

---

## 5. Not changed

- Destinations (Redis + the Cloudflare `/destinations/` edge rule). Moving them into the same job later costs ~415 calls per refresh.
- Cloudflare rules, frontend.

---

## Quota

| | Calls |
|---|---|
| Monthly attractions refresh | 147 |
| Failed run + retry (worst case) | ≤ 147 extra, at most once a night |
| `/attractions/:id` fallback | only ids added since the last sync, then stored |

Everything else in the daily 1,000 is left for destinations and the AI agent.

---

## Verification (2026-12-07)

Tested in throwaway containers from the `infra-backend` image with `src` mounted read-only and a separate `mongo:7`; the dev stack was not touched.

- `node --check` on all changed files.
- **Real sync on `MYS_DEV_KEY`:** 147 requests in 266 s; en 1,470 · de 1,468 · fr 1,458 · it 1,448 · es 1,365 stored, matching `totalElements`.
- **Against live results** (saved earlier for Zermatt and Luzern, 20 km, winter): same ids, same `totalElements`, same first 5 cards, records byte-identical to the API's. Order identical except one MySwitzerland slip of 5 m (Chapel Bridge 209 m listed before 204 m).
- **Paging** in steps of 7 over 20/30/50 km radii: every attraction exactly once.
- **Search** in all 5 languages returns relevant results; with `geo.dist` all hits stay inside the radius. `stripHtml=true` removes tags. `hitsPerPage=500` is capped to 50.
- **Detail:** stored id served with no MySwitzerland call; a deleted id made 1 live call, was stored (`syncRun: 'fallback'`), and the next request was local.
- **AI tool:** `fetchAttractionsForPlace` returns the same 6 attractions as the live `placeId` call, HTML stripped.
- **Sync behaviour** against a fake MySwitzerland replaying saved pages: re-run gives no duplicates; an id removed upstream is deleted in all languages; a 429 on page 2 stops after 2 requests with old data kept, `lastError` set, lock released; an upstream shrinking to a third keeps old records; a held lock skips with 0 requests.
- **Scheduler:** `attractionSyncDue` passes 8 timing cases (31 days old at 03:30 / 12:00, 5 days old, failed 1 h ago, failed last night, empty with recent / old / no attempt). A server started on an empty database synced by itself after ~30 s.
- Malformed input (`language` or `placeId` repeated, `page=abc`, `hitsPerPage=-3`, `geo.dist=garbage`) gets a normal response, not an error.

### After deploying

- The first start on production finds the collection empty and syncs straight away: ~147 requests from `MYS_KEY`, ~4.5 min. Deploy at a quiet time, or run `syncAttractions.js` by hand.
- The local dev backend also syncs on its next restart (147 requests on `MYS_DEV_KEY`), unless `MYS_SYNC_DISABLED=true`.
- Check the call log after a day: no `/v1/attractions` lines except `via: "background"` (the sync) and rare `/:id` fallbacks.
