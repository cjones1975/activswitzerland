# MySwitzerland Destinations — Local Mirror

## Overview

After the attractions mirror (`mys-attractions-local-mirror-spec.md`), destinations are the only MySwitzerland data still fetched live. The call log on 2026-12-09 showed 36 non-sync calls in 35 minutes, all destinations: `/v1/destinations/:id` from SSR page renders, almost all by crawlers (AhrefsBot, SemrushBot, bingbot), plus a few list calls. Redis and the Cloudflare edge rule only help for URLs requested before; a crawl over ~4,100 destinations × 5 languages misses on nearly every page, and the quota is **1,000 requests/day per key** with no higher tier available.

This spec stores every destination in Mongo, refreshed **monthly** (408 requests), and answers the destination endpoints and the AI tools from Mongo. Page renders, the home page lists, search, the sitemap build and the AI assistant then use no destination quota.

It reuses the attractions design (monthly paced sync, Mongo copy, same response shape, live fallback for unknown ids) and also hardens the sync itself, because a destination run is almost three times as long: **resumable runs**, **rate-limit backoff**, and **one resource per night** (section 2).

---

## Findings (`MYS_DEV_KEY`, 2026-12-09, 113 calls)

- **Size:** with `top=false`, en 4,076 · de 4,076 · fr 4,075 · it 4,068 · es 3,999 destinations = **82 + 82 + 82 + 82 + 80 = 408 pages of 50** (without `top`, en is 4,079; same page count). `hitsPerPage` is capped at 50 (asking for 100 returns 50). ~157 KB per page, ~64 MB in total.
- **Order:** the list order is neither alphabetical nor by distance (page 0 starts "Lake Staz, Salez, Diegten, Schwyz …"), so the sync stores each record's position as `rank` and the local list uses it. **Verified:** the live facet results come out in exactly the full-list order.
- **Detail = list record:** `/v1/destinations/:id?expand=true&striphtml=false` returns the same object as the list record (ignoring `links`), so detail can be served from the sync.
- **Facets** (the only filter the site uses): `placetypes:cities` → 28 live results; the mountains/lakes group (`[placetypes:mountains,mountainpasses,glaciers,mountainlakes,smalllakes,biglakes,lakes]`) → 128; the parks group (`[natureparks,wildlifeparks]`) → 14. A record's placetypes are in `classification[]`, entry `name: "placetypes"`, values `[{ name: "villages" }, …]`. **Verified against the full en list:** filtering locally gives exactly the live sets for cities and parks, same order. Mountains differ by one record, *Trip to the Jungfraujoch*, explained next.
- **`top=false` hides 3 "top destinations" from the unfiltered list, but not from facet queries.** The site always sends `top=false`. Without it the list has 4,079 entries instead of 4,076, page 0 is identical, and the three extra records carry a `topDestination` flag. With a facet filter the flag is ignored, which is how Jungfraujoch appears in the live mountains result but not in the unfiltered list. The sync therefore fetches **without** `top`, so those records are stored. Only the sitemap uses the unfiltered list, so ignoring `top` locally just makes it include them.
- **Geo:** 191 of 4,076 records (4.7%) have no usable coordinates (4 of the first 50). The controller removes them after pagination today (`stripInvalidGeo`), so list pages can hold fewer than 50.
- **Search** (5 live queries, compared with a weighted Mongo text index 10/3/1 on name / abstract / description, prototyped on the full list): the top result matches for Zermatt, Interlaken, Zürich and St. Moritz (the first two results match for Interlaken); lower ranks differ, as expected. Two differences matter:
  - **Looseness:** Mongo ORs the words, so `St. Moritz` gave 166 hits against 24 live (St. Gallen, St-Luc …). Fix: for multi-word queries require every word first (each word quoted), and fall back to OR only when that finds nothing.
  - **Cross-language names:** MySwitzerland matches `Luzern` to `Lucerne – Lake Lucerne`; a text index in the English records can't (only `Freiamt` matched locally). `Luzern und Agglomeration`, the live top hit, has no coordinates, so the site already hides it. See the name lookup in section 4.
- **Most destinations are thin pages.** Of the 3,885 `en` destinations with usable geo, only 583 have any description, 473 have more than 500 characters, 953 have an image, and the median destination has no abstract and no description (a name and a point). The text is shared with myswitzerland.com.
- **The sitemap lists the wrong set today:** `frontend/scripts/generate-sitemap.mjs` asks for `hitsPerPage=100` but the cap is 50 and stops after `MAX_PAGES = 20`, so it lists the **first 1,000** destinations in MySwitzerland's arbitrary order, mostly empty villages, and omits most of the ones with content.
- **Not yet verified:** the other four languages (counts only, not content), and local paging/search through the real endpoints, both part of the implementation verification.

---

## 1. Model — `backend/src/models/MysDestination.js`

Collection `mys_destinations`, one document per destination per language:

| Field | Source |
|---|---|
| `identifier`, `lang` | record id, sync language |
| `record` | the full raw record (`expand=true&striphtml=false`) — what the API returns |
| `location` | GeoJSON Point `[lon, lat]`; **omitted** without valid geo (same rule as `hasValidGeo`), which keeps the record out of lists and search but lets `/:id` serve it |
| `classes` | every classification value as `"<name>:<value>"` (e.g. `placetypes:cities`) |
| `descriptionLength` | characters in the plain-text description; used to decide which destinations the sitemap lists |
| `nameKey` | name lowercased, diacritics and punctuation removed (`St. Moritz` → `st moritz`, `Zürich` → `zurich`), for the name lookup in section 4 |
| `rank` | position in MySwitzerland's unfiltered list order |
| `nameText`, `abstractText`, `bodyText`, `textLang` | name / abstract / description with HTML removed; `textLang` = `english|german|french|italian|spanish` |
| `syncRun`, `syncedAt` | run that last wrote it |

Indexes: unique `{ identifier: 1, lang: 1 }`; `{ nameKey: 1 }`; `{ lang: 1, rank: 1 }`; `{ lang: 1, classes: 1 }`; `2dsphere` on `location`; `{ syncRun: 1 }`; text index on `nameText` / `abstractText` / `bodyText` with **weights 10 / 3 / 1** and `language_override: 'textLang'`. The weights keep an exact name match above places that only mention it, which matters most for the AI assistant's name lookup.

---

## 2. Sync — shared engine

`utils/attractionSync.js` becomes a generic `utils/mirrorSync.js` configured per resource (`attractions`, `destinations`): endpoint, model, languages, record → upsert function, state document id. Attractions move onto it with no change in behaviour; the existing fake-upstream scenarios are re-run to prove that. `scripts/syncAttractions.js` stays, and `scripts/syncDestinations.js` is added (both take the same engine).

Request, for each language `en de fr it es`, pages 0 … `totalPages − 1`:

```
GET {MYS_ENDPOINT}/v1/destinations/?lang=<l>&page=<n>&hitsPerPage=50&expand=true&striphtml=false
```

No `top` parameter (see findings), so the 3 top destinations are included.

Everything from the attractions sync carries over: ≥1.1 s between requests, upsert per page with the run id, previous data untouched on failure, removal only after all languages finish, the "<50% of the stored count" deletion guard, a 15-minute lock extended after each page, the empty-collection immediate start, and the 30-day / 03:00–05:00 Zurich schedule with a nightly retry after a failure.

What changes, because a run is now 408 requests:

- **Resumable.** The state document records `runId`, current language and next page after every page. A retry within 3 days continues that run instead of starting over, so a 429 at request 380 costs the remaining 28 requests the next night, not another 408. After 3 days the run is abandoned and a fresh one starts.
- **Rate-limit backoff.** A 429 whose message is `Too Many Requests` (the 1/s rate limit, e.g. a live fallback call landing at the same moment) waits 5 s and retries the page, up to 3 times. A 429 `Limit Exceeded` (the daily quota is gone) stops the run immediately.
- **One resource per night.** The scheduler starts at most one sync per night. If both attractions and destinations are due, destinations run first and attractions follow the next night, so a night never needs 555 requests on top of normal traffic.

Manual run: `docker exec activswitzerland_backend node src/scripts/syncDestinations.js`.

---

## 3. Read endpoints — `backend/src/utils/destinationStore.js`, `controllers/myswitzerland.js`

Same routes, same parameters, same response shape (`{ success, data: { data, meta: { page } } }`). The frontend reads only `data.data` (and the sitemap reads `meta.page.totalPages`).

Shared rules: only plain-string query values are used; `lang` defaults to `en`; `page` is 0-based; `hitsPerPage` capped at 50; only documents with `location` are listed (same as `stripInvalidGeo`, but applied **before** paging, so pages are full and `totalElements` counts only usable destinations); `stripHtml=true` removes tags from `abstract` / `description`.

- **`GET /destinations`:** `facets` is a single `name:value` or a bracketed OR-list `[a:b,c:d]`; it becomes `{ classes: { $in: [...] } }`. Empty `facets` = no filter. Sorted by `rank`. `top` is ignored: the unfiltered list now includes the 3 top destinations that `top=false` hid upstream (facet queries always did).
- **`GET /searchdestinations`:** `$text` on `search`, sorted by text score then `rank`. A multi-word query first requires every word (each quoted); only if that finds nothing is it retried with the words OR-ed.
- **`GET /destinations/:id`:** lookup by `{ identifier, lang }`. Not found → the existing live call (behind the Redis cache, so its failure cache and request coalescing still apply); on success the record is stored (`syncRun: 'fallback'`).
- **`GET /destinationids?language=en&minDescription=200`** (new, for the sitemap): returns `{ success, data: { ids: [...] } }`, the identifiers of destinations with valid geo and `descriptionLength >= minDescription`, in `rank` order. One request per language, no paging. A separate route name avoids clashing with `/destinations/:id`.
- **`GET /destinationsbygeobbox`:** unchanged (live + Redis). The frontend doesn't use it.
- **Empty-collection guard:** if a language has **no** stored destinations (first deploy, or a language added later), the list and search endpoints use the old live call for that request instead of returning nothing. This is what keeps the site working during the first sync and if it can't finish. The same guard is added to the attraction list and search endpoints.

Routes: `cacheResponse()` is removed from `/destinations` and `/searchdestinations` (they no longer call upstream when data is stored; Redis would only add delay) and stays on `/destinations/:id` and the geo-box route. The Cloudflare edge rule for `/destinations/` is unchanged.

---

## 4. AI tools — `backend/src/utils/myswitzerland.js`

- `searchDestinationsByName(query)`: this is the assistant's name → id lookup, and it queries the English records, so a name in another language ("Luzern", "Zürich", "Genf") has to resolve too. Steps, stopping at the first that returns results: (1) `nameKey` equals the normalized query, in **any** language; (2) `nameKey` starts with it, in any language; (3) the text search from section 3. Hits are mapped to their English record by `identifier` (an identifier resolves to the same destination in every language; checked live for two destinations in all five languages), valid geo only, top 5, same `{ id, name, geo, abstract }` output. This also fixes a gap in the live search, which for "Luzern" returned Freiamt and Frauenfeld.
- `fetchDestinationById(id, lang)`: local lookup, with the live fallback and store as above.

---

## 5. Sitemap — `frontend/scripts/generate-sitemap.mjs`

List only destinations that have real content, per language, instead of the first 1,000 in arbitrary order.

- For each language the generator calls `/destinationids?language=<l>&minDescription=200` (threshold `SITEMAP_MIN_DESCRIPTION`, default 200) and emits `/<lang>/destinations/<id>` only for the ids returned for that language. This replaces `getDestinationIds()`, `HITS_PER_PAGE` and `MAX_PAGES`, and `buildSitemap` takes the ids per language instead of one shared list.
- Expected size: about 565 English destinations (counted on the list without the 3 top destinations, which are added if they pass the threshold), so roughly 2,800 destination URLs across the five languages (today: ~5,000, mostly thin).
- Destinations left out stay reachable through links and are still indexable. Nothing is set to `noindex`; the sitemap only stops promoting them.
- If the endpoint returns nothing (empty collection, backend down), the generator keeps today's behaviour: a warning and a sitemap with the static pages only. The build must therefore run **after** the first destination sync.
- Tuning: after a few weeks check Search Console's indexed-page count for destination URLs. Lower the threshold if the listed pages are indexed and more are wanted; raise it if many listed pages show "crawled, currently not indexed".

---

## Quota

| | Requests |
|---|---|
| Monthly destinations refresh | 408 |
| Monthly attractions refresh | 147 |
| Failed run | only the remaining pages, the next night (resume) |
| Visitors, crawlers, SSR, AI assistant | 0, except an id added since the last sync (1 request, then stored) |

---

## Rollout

1. Merge and deploy. The first start finds `mys_destinations` empty, so the scheduler runs the sync about 30 seconds after startup (408 requests, ~7.5 min). Until it finishes the empty-collection guard serves destinations live, as today.
2. Do this on a day with spare quota. The first run needs ~410 of the 1,000 requests. If the quota runs out mid-run, the run resumes the next night.
3. After the sync, rebuild and redeploy the frontend so the new sitemap is generated from the local data.

---

## Verification

Already done on 2026-12-09 (dev key, 113 requests; fixtures saved from the live `en` list):
- Full `en` list captured: 4,076 unique ids, matches `totalElements`. Local facet filtering equals the live results for cities (28) and parks (14), same order; mountains differ by the one `topDestination` record explained above.
- Weighted text search prototyped on that data and compared with 5 live name queries (results in the findings).

To do at implementation:
- `node --check` on all changed files; the existing attraction fake-upstream scenarios pass again on the shared engine (re-run, no duplicates, upstream removal, 429 mid-run, shrink guard, lock, scheduler timing).
- New engine behaviour against a fake upstream: kill a run mid-way and retry → continues from the saved page, request count = remaining pages only; `Too Many Requests` → retried, `Limit Exceeded` → stops; both resources due → one runs per night.
- Through the real endpoints on the synced `en` data: the three facet queries return the live sets; the unfiltered list returns 4,079 − (no-geo) records and every destination exactly once when paged; detail equals the live record; search for Zermatt, Interlaken, Zürich and St. Moritz puts that place first and `St. Moritz` returns far fewer than 166 hits; the AI name lookup resolves `Luzern`, `Zürich` and `Genf` to the right English record.
- The other four languages synced against a fake upstream replaying saved pages, not the live API.
- Empty-collection guard: with an empty database the list and search endpoints return live results; once synced they make no upstream call.
- Sitemap: generated against the synced data it lists ~2,800 destination URLs, every one with a non-empty description in that language, and none of the 3,300 description-less destinations; an empty database yields the static-pages-only fallback with a warning.
- Call log after deploy: no `/v1/destinations` lines except `via: "background"` and rare `/:id` fallbacks.
