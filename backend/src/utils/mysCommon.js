import mongoose from 'mongoose';

// Helpers shared by the local MySwitzerland copies of attractions and destinations
// (utils/attractionStore.js, utils/destinationStore.js, utils/mirrorSync.js).

export const SYNC_LANGS = ['en', 'de', 'fr', 'it', 'es'];
export const MAX_HITS_PER_PAGE = 50;
export const SYNC_STATE_COLLECTION = 'mys_sync_state';

// MongoDB text-search language per site language, so each language is
// stemmed with its own rules.
const TEXT_LANG = { en: 'english', de: 'german', fr: 'french', it: 'italian', es: 'spanish' };
export const textLangFor = (lang) => TEXT_LANG[lang] ?? 'none';

// Earth radius MongoDB uses for spherical geometry, to turn metres into radians.
export const EARTH_RADIUS_M = 6378100;

export const stripTags = (value) => (typeof value === 'string'
  ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  : value);

// Same rule as the controller's hasValidGeo: missing or 0,0 coordinates don't count.
export const validCoordinates = (record) => {
  const lat = Number(record?.geo?.latitude);
  const lon = Number(record?.geo?.longitude);
  if (Number.isNaN(lat) || Number.isNaN(lon) || lat === 0 || lon === 0) return null;
  return [lon, lat];
};

export const classificationValues = (record, name) => (Array.isArray(record?.classification) ? record.classification : [])
  .filter((c) => c?.name === name)
  .flatMap((c) => (Array.isArray(c.values) ? c.values : []))
  .map((v) => v?.name)
  .filter(Boolean);

export const toInt = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

// Query-string values go into Mongo filters; only plain strings are accepted (a
// repeated parameter arrives as an array).
export const queryString = (value) => (typeof value === 'string' ? value : undefined);

// A resource counts as mirrored once a complete sync has finished (not merely
// when some documents exist: the detail fallback stores single records before
// the first sync). Until then the list and search endpoints keep calling
// MySwitzerland. Only a positive answer is remembered, for a few minutes.
const MIRRORED_MEMO_MS = 10 * 60 * 1000;
const mirroredUntil = new Map();

export async function isMirrored(resourceId) {
  if ((mirroredUntil.get(resourceId) ?? 0) > Date.now()) return true;
  const state = await mongoose.connection.collection(SYNC_STATE_COLLECTION).findOne(
    { _id: resourceId },
    { projection: { lastSuccessAt: 1 } },
  );
  const mirrored = Boolean(state?.lastSuccessAt);
  if (mirrored) mirroredUntil.set(resourceId, Date.now() + MIRRORED_MEMO_MS);
  return mirrored;
}
