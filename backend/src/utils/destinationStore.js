import MysDestination from '../models/MysDestination.js';
import {
  MAX_HITS_PER_PAGE, stripTags, validCoordinates, textLangFor, toInt,
} from './mysCommon.js';

// Reads and writes the local destination copy (models/MysDestination.js). Checked
// against the live API: facet filtering and list order reproduce MySwitzerland's
// results; see context/features/mys-destinations-local-mirror-spec.md.

// Lowercase, diacritics and punctuation removed: "St. Moritz" → "st moritz",
// "Zürich" → "zurich". Used to match a place name typed in any language.
export const normalizeKey = (value) => String(value ?? '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase()
  .replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe').replace(/ø/g, 'o').replace(/ł/g, 'l')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const allClasses = (record) => (Array.isArray(record?.classification) ? record.classification : [])
  .flatMap((c) => (Array.isArray(c?.values) ? c.values : []).map((v) => `${c?.name}:${v?.name}`))
  .filter((value) => /^[^:]+:[^:]+$/.test(value) && !value.includes('undefined'));

// The update that stores one MySwitzerland record. Used by the sync and by the
// /destinations/:id live fallback.
export const toUpsert = (record, lang, { rank, syncRun }) => {
  const coordinates = validCoordinates(record);
  const description = stripTags(record?.description) || '';
  const set = {
    record,
    classes: allClasses(record),
    descriptionLength: description.length,
    nameKey: normalizeKey(record?.name),
    nameText: stripTags(record?.name) || '',
    abstractText: stripTags(record?.abstract) || '',
    bodyText: description,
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
  return MysDestination.updateOne(updateOne.filter, updateOne.update, { upsert: true });
};

// "placetypes:cities" or "[placetypes:mountains,placetypes:glaciers]" → ["placetypes:cities"]
// / ["placetypes:mountains", "placetypes:glaciers"]. A bracketed list matches any of its values.
export const parseFacets = (value) => {
  if (typeof value !== 'string') return [];
  return value.trim().replace(/^\[/, '').replace(/\]$/, '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => /^[A-Za-z0-9_]+:[A-Za-z0-9_]+$/.test(part));
};

// MongoDB text search ORs the words, so "St. Moritz" would also match "St. Gallen".
// With several words every one must be present (each quoted); the caller retries
// with the plain query only when that finds nothing.
const requireAllWords = (query) => {
  const words = query.split(/\s+/).map((w) => w.replace(/"/g, '')).filter(Boolean);
  return words.length > 1 ? words.map((w) => `"${w}"`).join(' ') : null;
};

// A leading "-" would make MongoDB treat the word as an exclusion.
const cleanQuery = (query) => query.trim().replace(/(^|\s)-+/g, '$1').trim();

export const presentDestination = (record, stripHtml) => (stripHtml
  ? { ...record, abstract: stripTags(record.abstract), description: stripTags(record.description) }
  : record);

const pageMeta = (size, totalElements, number) => ({
  page: { size, totalElements, totalPages: Math.ceil(totalElements / size), number },
});

// Lists destinations in MySwitzerland's response shape: { data, meta: { page } },
// in MySwitzerland's own order, or by text relevance when searching.
export async function listDestinations({
  lang = 'en', page = 0, hitsPerPage = MAX_HITS_PER_PAGE, facets, search, stripHtml = false,
} = {}) {
  const size = Math.min(Math.max(toInt(hitsPerPage, MAX_HITS_PER_PAGE), 1), MAX_HITS_PER_PAGE);
  const number = Math.max(toInt(page, 0), 0);
  const skip = number * size;

  const filter = { lang, location: { $exists: true } };
  const classes = parseFacets(facets);
  if (classes.length) filter.classes = { $in: classes };

  const query = typeof search === 'string' ? cleanQuery(search) : '';
  if (query) {
    const run = async (phrase) => {
      const textFilter = { ...filter, $text: { $search: phrase, $language: textLangFor(lang) } };
      const [docs, total] = await Promise.all([
        MysDestination.find(textFilter, { record: 1, score: { $meta: 'textScore' } })
          .sort({ score: { $meta: 'textScore' }, rank: 1 })
          .skip(skip).limit(size).lean(),
        MysDestination.countDocuments(textFilter),
      ]);
      return { docs, total };
    };
    const strict = requireAllWords(query);
    let result = strict ? await run(strict) : null;
    if (!result || result.total === 0) result = await run(query);
    return {
      data: result.docs.map((d) => presentDestination(d.record, stripHtml)),
      meta: pageMeta(size, result.total, number),
    };
  }

  const [docs, total] = await Promise.all([
    MysDestination.find(filter, { record: 1 }).sort({ rank: 1 }).skip(skip).limit(size).lean(),
    MysDestination.countDocuments(filter),
  ]);
  return {
    data: docs.map((d) => presentDestination(d.record, stripHtml)),
    meta: pageMeta(size, total, number),
  };
}

export async function findDestination(identifier, lang = 'en') {
  const doc = await MysDestination.findOne({ identifier, lang }, { record: 1 }).lean();
  return doc?.record ?? null;
}

// Identifiers of destinations that have a description of at least `minDescription`
// characters in this language, in list order. The sitemap lists only these.
export async function listDestinationIds({ lang = 'en', minDescription = 0 } = {}) {
  const min = Math.max(toInt(minDescription, 0), 0);
  const docs = await MysDestination.find(
    { lang, location: { $exists: true }, descriptionLength: { $gte: min } },
    { identifier: 1 },
  ).sort({ rank: 1 }).lean();
  return docs.map((d) => d.identifier);
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Place name → destination records in `lang`, for the AI assistant. The name may
// be in any language ("Luzern", "Zürich", "Genf"): the match runs on the
// normalized name of every language's record, and the hits are returned in `lang`.
// Exact name first, then names starting with it, then text search.
export async function lookupDestinationsByName(query, { lang = 'en', limit = 5 } = {}) {
  const key = normalizeKey(query);
  if (!key) return [];
  const usable = { location: { $exists: true } };

  const inLang = async (identifiers) => (identifiers.length
    ? MysDestination.find({ ...usable, lang, identifier: { $in: identifiers } }, { record: 1 })
      .sort({ rank: 1 }).limit(limit).lean()
    : []);
  const identifiersWhere = async (nameFilter) => [...new Set(
    (await MysDestination.find({ ...usable, ...nameFilter }, { identifier: 1 })
      .sort({ rank: 1 }).limit(200).lean()).map((d) => d.identifier),
  )];

  let docs = await inLang(await identifiersWhere({ nameKey: key }));
  if (!docs.length) {
    docs = await inLang(await identifiersWhere({ nameKey: { $regex: `^${escapeRegex(key)}` } }));
  }
  if (docs.length) return docs.map((d) => d.record);

  const { data } = await listDestinations({ lang, search: query, hitsPerPage: limit });
  return data;
}
