import axios from 'axios';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import 'colors';
import MysAttraction from '../models/MysAttraction.js';
import MysDestination from '../models/MysDestination.js';
import { mysApiKey } from './mysApiKey.js';
import { SYNC_LANGS, MAX_HITS_PER_PAGE, SYNC_STATE_COLLECTION } from './mysCommon.js';
import { toUpsert as attractionUpsert } from './attractionStore.js';
import { toUpsert as destinationUpsert } from './destinationStore.js';

// Monthly copy of MySwitzerland's destinations and attractions into Mongo
// (models/MysDestination.js, models/MysAttraction.js). MySwitzerland allows 1,000
// requests/day per key and says the data changes rarely. A full run is ~408
// requests for destinations and ~147 for attractions (5 languages × pages of 50).
// See context/features/mys-attractions-local-mirror-spec.md and
// context/features/mys-destinations-local-mirror-spec.md.

// Order matters: when several are due, destinations go first.
export const RESOURCES = {
  destinations: { id: 'destinations', label: 'Destination', path: '/v1/destinations/', model: MysDestination, toUpsert: destinationUpsert },
  attractions: { id: 'attractions', label: 'Attraction', path: '/v1/attractions/', model: MysAttraction, toUpsert: attractionUpsert },
};

// The two timings can be shortened for tests; production uses the defaults.
const REQUEST_GAP_MS = Number(process.env.MYS_SYNC_GAP_MS ?? 1100); // MySwitzerland allows 1 request per second
const RATE_LIMIT_BACKOFF_MS = Number(process.env.MYS_SYNC_BACKOFF_MS ?? 5000);
const RATE_LIMIT_RETRIES = 3;
const LOCK_MS = 15 * 60 * 1000;
const REFRESH_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
// A run that fails part-way continues from where it stopped for this long, then starts over.
const RESUME_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
// At most one monthly refresh per night, and a failed one is retried the next night.
const NIGHT_GAP_MS = 20 * 60 * 60 * 1000;
const EMPTY_RETRY_MS = 59 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 30 * 1000;
// Monthly runs start between 03:00 and 04:59 Zurich time, when traffic is lowest.
const WINDOW_HOURS = [3, 4];
// Don't delete a language's old records if the new run found less than half as
// many: more likely a broken upstream response than a real change.
const MIN_KEEP_RATIO = 0.5;

const states = () => mongoose.connection.collection(SYNC_STATE_COLLECTION);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const zurichHour = (date = new Date()) => Number(new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Zurich', hour: '2-digit', hourCycle: 'h23',
}).format(date));

// 429 "Too Many Requests" is the per-second rate limit; "Limit Exceeded" is the
// daily quota, which no amount of waiting fixes today.
const isRateLimit = (error) => error.response?.status === 429
  && !/limit exceeded/i.test(String(error.response?.data?.message ?? ''));

// `counter.requests` counts every HTTP request, retries included.
async function fetchPage(resource, lang, page, counter) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      counter.requests += 1;
      // No `top` parameter: top=false would hide the "top destinations" from the list.
      const response = await axios({
        method: 'get',
        url: `${process.env.MYS_ENDPOINT}${resource.path}`,
        params: { lang, page, hitsPerPage: MAX_HITS_PER_PAGE, expand: true, striphtml: false },
        headers: { 'x-api-key': mysApiKey(), accept: 'application/json' },
        timeout: 60 * 1000,
      });
      const data = response.data?.data;
      const pageMeta = response.data?.meta?.page;
      if (!Array.isArray(data) || !Number.isFinite(pageMeta?.totalPages)) {
        throw new Error(`Unexpected response for ${lang} page ${page}`);
      }
      return { data, totalPages: pageMeta.totalPages, totalElements: pageMeta.totalElements };
    } catch (error) {
      if (attempt < RATE_LIMIT_RETRIES && isRateLimit(error)) {
        await sleep(RATE_LIMIT_BACKOFF_MS);
        continue;
      }
      throw error;
    }
  }
}

// Takes the lock; false if another run holds it.
const acquireLock = async (stateId, now) => {
  try {
    await states().updateOne(
      { _id: stateId, $or: [{ lockUntil: { $exists: false } }, { lockUntil: null }, { lockUntil: { $lt: now } }] },
      { $set: { lockUntil: new Date(now.getTime() + LOCK_MS), lastAttemptAt: now } },
      { upsert: true },
    );
    return true;
  } catch (error) {
    // The upsert collides with the existing, locked state document.
    if (error.code === 11000) return false;
    throw error;
  }
};

// Continues an interrupted run if there is a recent one, otherwise starts a new one.
async function startOrResume(resource, state, log) {
  const saved = state?.progress;
  if (saved?.runId && Date.now() - new Date(saved.startedAt).getTime() < RESUME_WINDOW_MS) {
    log(`${resource.label} sync: resuming run at ${saved.lang ?? SYNC_LANGS[0]} page ${saved.nextPage ?? 0}`.cyan);
    return saved;
  }
  const previous = Object.fromEntries(await Promise.all(
    SYNC_LANGS.map(async (lang) => [lang, await resource.model.countDocuments({ lang })]),
  ));
  const progress = {
    runId: randomUUID(), startedAt: new Date(), lang: SYNC_LANGS[0], nextPage: 0, stored: 0, previous, done: {},
  };
  await states().updateOne({ _id: resource.id }, { $set: { progress } });
  return progress;
}

export async function runMirrorSync(resourceId, { log = console.log } = {}) {
  const resource = RESOURCES[resourceId];
  if (!resource) throw new Error(`Unknown sync resource: ${resourceId}`);
  const name = resource.label;

  if (!(await acquireLock(resource.id, new Date()))) {
    log(`${name} sync: another run is in progress, skipping`.yellow);
    return { ok: false, skipped: true };
  }

  const started = Date.now();
  const counter = { requests: 0 };

  try {
    const progress = await startOrResume(resource, await states().findOne({ _id: resource.id }), log);
    const { runId } = progress;
    progress.done ??= {};

    for (const lang of SYNC_LANGS) {
      if (progress.done[lang]) continue; // finished in an earlier attempt
      let page = progress.lang === lang ? progress.nextPage ?? 0 : 0;
      let stored = progress.lang === lang ? progress.stored ?? 0 : 0;
      let totalPages = page + 1;
      let totalElements = 0;

      while (page < totalPages) {
        if (counter.requests > 0) await sleep(REQUEST_GAP_MS);
        const result = await fetchPage(resource, lang, page, counter);
        ({ totalPages, totalElements } = result);
        const ops = result.data
          .filter((record) => record?.identifier)
          .map((record, i) => resource.toUpsert(record, lang, { rank: page * MAX_HITS_PER_PAGE + i, syncRun: runId }));
        if (ops.length) await resource.model.bulkWrite(ops, { ordered: false });
        stored += ops.length;
        page += 1;
        // Saves where to continue and extends the lock.
        await states().updateOne({ _id: resource.id }, {
          $set: {
            'progress.lang': lang,
            'progress.nextPage': page,
            'progress.stored': stored,
            lockUntil: new Date(Date.now() + LOCK_MS),
          },
        });
      }

      progress.done[lang] = { totalElements, stored };
      progress.lang = SYNC_LANGS[SYNC_LANGS.indexOf(lang) + 1];
      progress.nextPage = 0;
      progress.stored = 0;
      await states().updateOne({ _id: resource.id }, {
        $set: {
          [`progress.done.${lang}`]: progress.done[lang],
          'progress.lang': progress.lang ?? null,
          'progress.nextPage': 0,
          'progress.stored': 0,
        },
      });
      log(`${name} sync: ${lang} ${stored} records (${totalPages} pages)`.cyan);
    }

    // Every language finished: drop records MySwitzerland no longer lists.
    const counts = {};
    for (const lang of SYNC_LANGS) {
      const { totalElements, stored } = progress.done[lang];
      const before = progress.previous?.[lang] ?? 0;
      counts[lang] = { totalElements, stored, previous: before, removed: 0 };
      if (before > 0 && totalElements < before * MIN_KEEP_RATIO) {
        log(`${name} sync: ${lang} returned ${totalElements} records, previously ${before}; keeping old records`.yellow);
        continue;
      }
      const { deletedCount } = await resource.model.deleteMany({ lang, syncRun: { $ne: runId } });
      counts[lang].removed = deletedCount;
    }

    await states().updateOne({ _id: resource.id }, {
      $set: { lastSuccessAt: new Date(), lastError: null, counts, lockUntil: null },
      $unset: { progress: '' },
    });
    const seconds = Math.round((Date.now() - started) / 1000);
    log(`${name} sync finished: ${counter.requests} MySwitzerland requests in ${seconds}s`.green);
    return { ok: true, requests: counter.requests, counts };
  } catch (error) {
    const message = error.response
      ? `${error.response.status} ${error.response.data?.message ?? ''}`.trim()
      : error.message;
    await states().updateOne(
      { _id: resource.id },
      { $set: { lastError: { at: new Date(), message, requests: counter.requests }, lockUntil: null } },
    ).catch(() => {});
    log(`${name} sync failed after ${counter.requests} requests (it continues from here next time): ${message}`.red);
    return { ok: false, requests: counter.requests, error: message };
  }
}

// What the hourly check should do for one resource right now:
// 'empty'   – never synced successfully: run now (at most once an hour);
// 'monthly' – last success over 30 days ago, in the night window, not tried in 20 h;
// null      – nothing.
export async function mirrorSyncDue(resourceId, now = new Date()) {
  const state = await states().findOne({ _id: resourceId });
  const lastAttempt = state?.lastAttemptAt?.getTime() ?? 0;

  if (!state?.lastSuccessAt) {
    return now.getTime() - lastAttempt >= EMPTY_RETRY_MS ? 'empty' : null;
  }
  const monthly = now.getTime() - state.lastSuccessAt.getTime() >= REFRESH_AFTER_MS
    && now.getTime() - lastAttempt >= NIGHT_GAP_MS
    && WINDOW_HOURS.includes(zurichHour(now));
  return monthly ? 'monthly' : null;
}

const anyAttemptWithin = async (ms, now = new Date()) => (await states().countDocuments({
  lastAttemptAt: { $gte: new Date(now.getTime() - ms) },
})) > 0;

// One pass of the hourly check. Resources that never synced run straight away, one after
// the other. A monthly refresh runs at most once a night across all resources, and only
// if nothing else was attempted in the last 20 hours.
export async function checkMirrorSyncs({ now = new Date(), run = runMirrorSync } = {}) {
  const due = [];
  for (const id of Object.keys(RESOURCES)) due.push([id, await mirrorSyncDue(id, now)]);

  for (const [id, kind] of due) {
    if (kind === 'empty') await run(id);
  }
  const monthly = due.find(([, kind]) => kind === 'monthly');
  if (monthly && !(await anyAttemptWithin(NIGHT_GAP_MS, now))) await run(monthly[0]);
}

export function startMirrorSyncScheduler() {
  if (process.env.MYS_SYNC_DISABLED === 'true') {
    console.log('MySwitzerland sync scheduler disabled (MYS_SYNC_DISABLED)'.yellow);
    return;
  }
  let running = false;
  const check = async () => {
    if (running || mongoose.connection.readyState !== 1) return;
    running = true;
    try {
      await checkMirrorSyncs();
    } catch (error) {
      console.error(`MySwitzerland sync check failed: ${error.message}`.red);
    } finally {
      running = false;
    }
  };
  setTimeout(check, FIRST_CHECK_MS).unref();
  setInterval(check, CHECK_EVERY_MS).unref();
}
