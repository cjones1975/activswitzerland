import axios from 'axios';
import { mysApiKey } from './mysApiKey.js';
import { listAttractions } from './attractionStore.js';
import { lookupDestinationsByName, findDestination, presentDestination } from './destinationStore.js';
import { isMirrored, stripTags } from './mysCommon.js';

// Whether the local copy of a resource is ready; a database error counts as "not yet".
const mirrored = (resourceId) => isMirrored(resourceId).catch(() => false);

// Standalone, tool-appropriate MySwitzerland calls for the AI chat agent — deliberately not a
// refactor of controllers/myswitzerland.js's existing endpoints (those pass through page/
// hitsPerPage/translate/facets params the frontend already depends on; touching their behavior
// isn't worth the risk for what the AI tool actually needs: a name → id/geo lookup, a single
// destination by id, and a short attractions list). Same MYS_ENDPOINT/mysApiKey(), same
// invalid-geo filtering as the controller's `stripInvalidGeo` — the AI shouldn't be handed a
// destination it can't then look up weather/hikes for.
const hasValidGeo = (record) => {
  const lat = Number(record?.geo?.latitude);
  const lon = Number(record?.geo?.longitude);
  return !Number.isNaN(lat) && !Number.isNaN(lon) && lat !== 0 && lon !== 0;
};

function mysConfig(path, params) {
  return {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}${path}`,
    params,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json',
    },
  };
}

// Resolves a free-text place name ("Zermatt") to the handful of best-matching destinations,
// each carrying id + geo — the AI's linchpin call, since every other tool needs coordinates or
// an id, not a name. Answered from the local copy once it exists: the name may be in any
// language ("Luzern", "Zürich"); results are the records in `lang`. Without a local copy
// it falls back to MySwitzerland's own search.
export async function searchDestinationsByName(query, lang = 'en') {
  if (await mirrored('destinations')) {
    const records = await lookupDestinationsByName(query, { lang, limit: 5 });
    return records.map(d => ({
      id: d.identifier, name: d.name, geo: d.geo, abstract: stripTags(d.abstract),
    }));
  }
  const response = await axios(mysConfig('/v1/destinations/', {
    lang, query, hitsPerPage: 5, expand: true, striphtml: true,
  }));
  const data = (response.data?.data ?? []).filter(hasValidGeo);
  return data.map(d => ({
    id: d.identifier, name: d.name, geo: d.geo, abstract: d.abstract,
  }));
}

export async function fetchDestinationById(id, lang = 'en') {
  if (await mirrored('destinations')) {
    const stored = await findDestination(id, lang);
    if (stored) return presentDestination(stored, true);
  }
  const response = await axios(mysConfig(`/v1/destinations/${id}`, {
    lang, expand: true, striphtml: true,
  }));
  return response.data?.data ?? null;
}

// Full raw attraction records (same shape frontend/src/app/models/attraction.ts's `Attraction`
// expects), from the local copy (utils/mirrorSync.js) rather than MySwitzerland, so the
// AI tool uses no API quota. Trimmed for the model in aiTools.js's summarizeForModel, not here,
// so the untrimmed result stays available if a future card needs to open the real
// attraction-detail drawer. Like the live call it replaces, no season filter.
export async function fetchAttractionsForPlace(placeId, lang = 'en') {
  const { data } = await listAttractions({
    lang, placeId, hitsPerPage: 8, seasonal: false, stripHtml: true,
  });
  return data;
}
