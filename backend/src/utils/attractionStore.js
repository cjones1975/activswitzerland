import MysAttraction from '../models/MysAttraction.js';

// Reads and writes the local attraction copy (models/MysAttraction.js). The
// queries reproduce what MySwitzerland's /v1/attractions returns for the same
// parameters; checked against the live API for Zermatt and Luzern, see
// context/features/mys-attractions-local-mirror-spec.md.

export const SYNC_LANGS = ['en', 'de', 'fr', 'it', 'es'];
export const MAX_HITS_PER_PAGE = 50;

// MongoDB text-search language per site language, so each language is
// stemmed with its own rules.
const TEXT_LANG = { en: 'english', de: 'german', fr: 'french', it: 'italian', es: 'spanish' };
const textLangFor = (lang) => TEXT_LANG[lang] ?? 'none';

// Earth radius MongoDB uses for spherical geometry, to turn metres into radians.
const EARTH_RADIUS_M = 6378100;

const stripTags = (value) => (typeof value === 'string'
  ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  : value);

// Same rule as the controller's hasValidGeo: missing or 0,0 coordinates don't count.
const validCoordinates = (record) => {
  const lat = Number(record?.geo?.latitude);
  const lon = Number(record?.geo?.longitude);
  if (Number.isNaN(lat) || Number.isNaN(lon) || lat === 0 || lon === 0) return null;
  return [lon, lat];
};

const classificationValues = (record, name) => (Array.isArray(record?.classification) ? record.classification : [])
  .filter((c) => c?.name === name)
  .flatMap((c) => (Array.isArray(c.values) ? c.values : []))
  .map((v) => v?.name)
  .filter(Boolean);

// The update that stores one MySwitzerland record. Used by the sync and by the
// /attractions/:id live fallback.
export const toUpsert = (record, lang, { rank, syncRun }) => {
  const coordinates = validCoordinates(record);
  const set = {
    record,
    seasons: classificationValues(record, 'seasons'),
    geoLocations: classificationValues(record, 'geographicallocations'),
    placeId: record?.containedInPlace?.identifier,
    searchText: [record?.name, record?.abstract, record?.description].map(stripTags).filter(Boolean).join(' '),
    textLang: textLangFor(lang),
    syncRun,
    syncedAt: new Date(),
  };
  if (rank !== undefined) set.rank = rank;
  const update = { $set: set };
  if (coordinates) set.location = { type: 'Point', coordinates };
  else update.$unset = { location: '' };
  return {
    updateOne: {
      filter: { identifier: record.identifier, lang },
      update,
      upsert: true,
    },
  };
};

export const storeRecord = (record, lang, options) => {
  const { updateOne } = toUpsert(record, lang, options);
  return MysAttraction.updateOne(updateOne.filter, updateOne.update, { upsert: true });
};

// Meteorological (calendar-month) seasons, Northern Hemisphere.
export const getCurrentSeason = (date = new Date()) => {
  const month = date.getMonth(); // 0 = January
  if (month === 11 || month <= 1) return 'winter';
  if (month <= 4) return 'spring';
  if (month <= 7) return 'summer';
  return 'autumn';
};

// Same rule as the facet the site sent to MySwitzerland: tagged for the current
// season, or along the Grand Tour (some Grand Tour stops have no season tag).
const seasonFilter = () => ({
  $or: [{ seasons: getCurrentSeason() }, { geoLocations: 'alonggrandtour' }],
});

// "lat,lon,meters" (MySwitzerland's geo.dist format) → { lat, lon, meters }.
export const parseGeoDist = (value) => {
  if (typeof value !== 'string') return null;
  const [lat, lon, meters] = value.split(',').map(Number);
  if ([lat, lon, meters].some((n) => !Number.isFinite(n)) || meters <= 0) return null;
  return { lat, lon, meters };
};

const toInt = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

const present = (record, stripHtml) => (stripHtml
  ? { ...record, abstract: stripTags(record.abstract), description: stripTags(record.description) }
  : record);

// Lists attractions in MySwitzerland's response shape: { data, meta: { page } }.
// geoDist → sorted by distance (as MySwitzerland does); search → by text
// relevance; otherwise MySwitzerland's own list order.
export async function listAttractions({
  lang = 'en', page = 0, hitsPerPage = MAX_HITS_PER_PAGE, geoDist, placeId, search,
  seasonal = true, stripHtml = false,
} = {}) {
  const size = Math.min(Math.max(toInt(hitsPerPage, MAX_HITS_PER_PAGE), 1), MAX_HITS_PER_PAGE);
  const number = Math.max(toInt(page, 0), 0);
  const skip = number * size;
  const geo = parseGeoDist(geoDist);

  const filter = { lang, location: { $exists: true } };
  if (seasonal) Object.assign(filter, seasonFilter());
  if (placeId) filter.placeId = placeId;

  const near = geo && { type: 'Point', coordinates: [geo.lon, geo.lat] };
  const within = geo && { $geoWithin: { $centerSphere: [[geo.lon, geo.lat], geo.meters / EARTH_RADIUS_M] } };

  let docs;
  let countFilter = filter;
  const query = typeof search === 'string' ? search.trim() : '';

  if (query) {
    // $text can't be combined with $geoNear, so the radius is a plain filter here.
    countFilter = { ...filter, $text: { $search: query, $language: textLangFor(lang) } };
    if (within) countFilter.location = within;
    docs = await MysAttraction.find(countFilter, { record: 1, score: { $meta: 'textScore' } })
      .sort({ score: { $meta: 'textScore' }, rank: 1 })
      .skip(skip).limit(size).lean();
  } else if (geo) {
    countFilter = { ...filter, location: within };
    const { location, ...nearQuery } = filter;
    docs = await MysAttraction.aggregate([
      {
        $geoNear: {
          near, key: 'location', spherical: true, maxDistance: geo.meters,
          distanceField: 'distance', query: nearQuery,
        },
      },
      // Attractions at the same spot tie on distance; rank fixes their order so
      // paging ("load more") never repeats or skips one.
      { $sort: { distance: 1, rank: 1 } },
      { $skip: skip },
      { $limit: size },
      { $project: { record: 1 } },
    ]);
  } else {
    docs = await MysAttraction.find(filter, { record: 1 }).sort({ rank: 1 }).skip(skip).limit(size).lean();
  }

  const totalElements = await MysAttraction.countDocuments(countFilter);
  return {
    data: docs.map((d) => present(d.record, stripHtml)),
    meta: {
      page: { size, totalElements, totalPages: Math.ceil(totalElements / size), number },
    },
  };
}

export async function findAttraction(identifier, lang = 'en') {
  const doc = await MysAttraction.findOne({ identifier, lang }, { record: 1 }).lean();
  return doc?.record ?? null;
}
