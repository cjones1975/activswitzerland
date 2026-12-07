import axios from 'axios';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import 'colors';
import MysAttraction from '../models/MysAttraction.js';
import { mysApiKey } from './mysApiKey.js';
import { SYNC_LANGS, MAX_HITS_PER_PAGE, toUpsert } from './attractionStore.js';

// Monthly copy of every MySwitzerland attraction into Mongo (models/MysAttraction.js).
// MySwitzerland allows 1,000 requests/day per key and confirmed attractions change
// rarely; a full run is ~147 requests (5 languages × ~30 pages of 50).
// See context/features/mys-attractions-local-mirror-spec.md.

const STATE_ID = 'attractions';
const REQUEST_GAP_MS = 1100; // MySwitzerland allows 1 request per second
const LOCK_MS = 15 * 60 * 1000;
const REFRESH_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
// A failed run is retried the next night, not later the same night.
const RETRY_AFTER_MS = 20 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 30 * 1000;
// Runs start between 03:00 and 04:59 Zurich time, when traffic is lowest.
const WINDOW_HOURS = [3, 4];
// Don't delete a language's old records if the new run found less than half as
// many: more likely a broken upstream response than a real change.
const MIN_KEEP_RATIO = 0.5;

const stateCollection = () => mongoose.connection.collection('mys_sync_state');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const zurichHour = (date = new Date()) => Number(new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Zurich', hour: '2-digit', hourCycle: 'h23',
}).format(date));

const fetchPage = async (lang, page) => {
  const response = await axios({
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/attractions/`,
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
};

// Takes the lock; false if another run holds it.
const acquireLock = async (now) => {
  try {
    await stateCollection().updateOne(
      { _id: STATE_ID, $or: [{ lockUntil: { $exists: false } }, { lockUntil: null }, { lockUntil: { $lt: now } }] },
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

const extendLock = () => stateCollection().updateOne(
  { _id: STATE_ID },
  { $set: { lockUntil: new Date(Date.now() + LOCK_MS) } },
);

export async function runAttractionSync({ log = console.log } = {}) {
  if (!(await acquireLock(new Date()))) {
    log('Attraction sync: another run is in progress, skipping'.yellow);
    return { ok: false, skipped: true };
  }

  const syncRun = randomUUID();
  const started = Date.now();
  const counts = {};
  let requests = 0;

  try {
    const previous = Object.fromEntries(await Promise.all(
      SYNC_LANGS.map(async (lang) => [lang, await MysAttraction.countDocuments({ lang })]),
    ));

    for (const lang of SYNC_LANGS) {
      let page = 0;
      let totalPages = 1;
      let totalElements = 0;
      let stored = 0;
      while (page < totalPages) {
        if (requests > 0) await sleep(REQUEST_GAP_MS);
        const result = await fetchPage(lang, page);
        requests += 1;
        ({ totalPages, totalElements } = result);
        const ops = result.data
          .filter((record) => record?.identifier)
          .map((record, i) => toUpsert(record, lang, { rank: page * MAX_HITS_PER_PAGE + i, syncRun }));
        if (ops.length) await MysAttraction.bulkWrite(ops, { ordered: false });
        stored += ops.length;
        page += 1;
        await extendLock();
      }
      counts[lang] = { totalElements, stored, previous: previous[lang] };
      log(`Attraction sync: ${lang} ${stored} records (${totalPages} pages)`.cyan);
    }

    // Every language finished: drop records MySwitzerland no longer lists.
    for (const lang of SYNC_LANGS) {
      const { totalElements, previous: before } = counts[lang];
      if (before > 0 && totalElements < before * MIN_KEEP_RATIO) {
        log(`Attraction sync: ${lang} returned ${totalElements} records, previously ${before}; keeping old records`.yellow);
        counts[lang].removed = 0;
        continue;
      }
      const { deletedCount } = await MysAttraction.deleteMany({ lang, syncRun: { $ne: syncRun } });
      counts[lang].removed = deletedCount;
    }

    await stateCollection().updateOne(
      { _id: STATE_ID },
      { $set: { lastSuccessAt: new Date(), lastError: null, counts, lockUntil: null } },
    );
    const seconds = Math.round((Date.now() - started) / 1000);
    log(`Attraction sync finished: ${requests} MySwitzerland requests in ${seconds}s`.green);
    return { ok: true, requests, counts };
  } catch (error) {
    const message = error.response
      ? `${error.response.status} ${error.response.data?.message ?? ''}`.trim()
      : error.message;
    await stateCollection().updateOne(
      { _id: STATE_ID },
      { $set: { lastError: { at: new Date(), message, requests }, lockUntil: null } },
    ).catch(() => {});
    log(`Attraction sync failed after ${requests} requests: ${message}`.red);
    return { ok: false, requests, error: message };
  }
}

// Whether the hourly check should start a run now.
export async function attractionSyncDue(now = new Date()) {
  const state = await stateCollection().findOne({ _id: STATE_ID });
  const lastAttempt = state?.lastAttemptAt?.getTime() ?? 0;

  // Nothing stored yet (fresh deploy or new environment): don't wait for the window.
  const stored = await MysAttraction.estimatedDocumentCount();
  if (stored === 0) return now.getTime() - lastAttempt >= CHECK_EVERY_MS - 60 * 1000;

  const lastSuccess = state?.lastSuccessAt?.getTime() ?? 0;
  return now.getTime() - lastSuccess >= REFRESH_AFTER_MS
    && now.getTime() - lastAttempt >= RETRY_AFTER_MS
    && WINDOW_HOURS.includes(zurichHour(now));
}

export function startAttractionSyncScheduler() {
  if (process.env.MYS_SYNC_DISABLED === 'true') {
    console.log('Attraction sync scheduler disabled (MYS_SYNC_DISABLED)'.yellow);
    return;
  }
  let running = false;
  const check = async () => {
    if (running || mongoose.connection.readyState !== 1) return;
    running = true;
    try {
      if (await attractionSyncDue()) await runAttractionSync();
    } catch (error) {
      console.error(`Attraction sync check failed: ${error.message}`.red);
    } finally {
      running = false;
    }
  };
  setTimeout(check, FIRST_CHECK_MS).unref();
  setInterval(check, CHECK_EVERY_MS).unref();
}
