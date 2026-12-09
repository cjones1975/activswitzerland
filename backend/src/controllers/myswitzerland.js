import axios from 'axios';
import ErrorResponse from '../utils/errorResponse.js';
import asyncHandler from '../middleware/async.js';
import { mysApiKey } from '../utils/mysApiKey.js';
import { listAttractions, findAttraction, storeRecord, getCurrentSeason } from '../utils/attractionStore.js';
import {
  listDestinations, findDestination, listDestinationIds, presentDestination, storeRecord as storeDestination,
} from '../utils/destinationStore.js';
import { isMirrored, queryString } from '../utils/mysCommon.js';

// MySwitzerland occasionally returns destinations/attractions with missing or
// placeholder (0,0) coordinates. Anything depending on lat/lon downstream
// (map pins, nearby search, weather) breaks for these, so they're filtered
// out of list responses here rather than patched at every read site.
const hasValidGeo = (record) => {
  const lat = Number(record?.geo?.latitude);
  const lon = Number(record?.geo?.longitude);
  return !Number.isNaN(lat) && !Number.isNaN(lon) && lat !== 0 && lon !== 0;
};

const stripInvalidGeo = (response) => {
  if (Array.isArray(response.data?.data)) {
    response.data.data = response.data.data.filter(hasValidGeo);
  }
};

// MySwitzerland's terms require a named copyright holder for any image we
// display. Response shape differs between list endpoints (data is an array)
// and single-record endpoints (data is one object), so both are handled here.
const hasNamedCopyright = (img) => typeof img?.copyrightHolder === 'string' && img.copyrightHolder.trim().length > 0;

const stripNonCompliantImages = (record) => {
  if (Array.isArray(record?.image)) {
    record.image = record.image.filter(hasNamedCopyright);
  }
};

// Filtering disabled: accepted the risk of showing images without a named
// copyrightHolder, used in the same context as myswitzerland.ch itself.
// Uncomment the body below to re-enable stripping non-compliant images.
const stripNonCompliantImagesFromResponse = (response) => {
  // const data = response.data?.data;
  // if (Array.isArray(data)) {
  //   data.forEach(stripNonCompliantImages);
  // } else if (data) {
  //   stripNonCompliantImages(data);
  // }
};

// Upstream 404 (unknown id) passes through as-is. Rate limiting (429), upstream
// 5xx and network failures become 503 so callers — the cache middleware's
// failure/stale handling and the SSR destination page — can tell "MySwitzerland
// is temporarily unavailable" apart from a genuine bug (500).
const upstreamStatus = (error) => {
  const status = error.response?.status;
  if (status === 404) return 404;
  if (status === undefined || status === 429 || status >= 500) return 503;
  return 500;
};

// @desc    GET destinations
// @route   GET /api/v1/destinations
// @access  Public
const getDestinationsLive = asyncHandler(async (req, res, next) => {
  const config = {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/destinations/?lang=${req.query.language}&page=${req.query.page}&hitsPerPage=${req.query.hitsPerPage}&facet.filter=${encodeURIComponent(req.query.facets)}&facets.translate=${req.query.translate}&expand=true&striphtml=${req.query.stripHtml}&top=${req.query.top}`,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json'
    },
  };
  try {
    let response = await axios(config);
    if (!response.data) {
      return next(new ErrorResponse(`No destination data found`, 404));
    }
    stripInvalidGeo(response);
    stripNonCompliantImagesFromResponse(response);
    res.status(200).json({ success: true, data: response.data });
  } catch (error) {
    console.error(error);
    next(
      new ErrorResponse(`An error occurred during the request: ${error}`, upstreamStatus(error))
    );
  }
});

// @desc    GET destinations by GEO box
// @route   GET /api/v1/destinationsByGeobBox
// @access  Public
export const getDestinationsByGeobBox = asyncHandler(async (req, res, next) => {
  const config = {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/destinations/?lang=${req.query.language}&page=${req.query.page}&hitsPerPage=${req.query.hitsPerPage}&geo.bbox=${encodeURIComponent(req.query.geobbox)}&facets.translate=${req.query.translate}&expand=true&striphtml=${req.query.stripHtml}&top=${req.query.top}`,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json'
    },
  };
  try {
    let response = await axios(config);
    if (!response.data) {
      return next(new ErrorResponse(`No destination data found`, 404));
    }
    stripInvalidGeo(response);
    stripNonCompliantImagesFromResponse(response);
    res.status(200).json({ success: true, data: response.data });
  } catch (error) {
    console.error(error);
    next(
      new ErrorResponse(`An error occurred during the request: ${error}`, upstreamStatus(error))
    );
  }
});

// @desc    GET destination:id
// @route   GET /api/v1/destination:id
// @access  Public
// Served from the local copy (utils/mirrorSync.js). Only a destination added since
// the last sync calls MySwitzerland, and is then stored locally.
export const getDestination = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const lang = queryString(req.query.language) || 'en';
  const stripHtml = req.query.stripHtml === 'true';

  const stored = await findDestination(id, lang);
  if (stored) {
    return res.status(200).json({ success: true, data: { data: presentDestination(stored, stripHtml) } });
  }

  // Always fetched with markup so the stored copy is complete; stripped on the way out if asked.
  const config = {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/destinations/${encodeURIComponent(id)}?lang=${encodeURIComponent(lang)}&expand=true&striphtml=false`,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json'
    },
  };

  try {
    const response = await axios(config);

    if (!response.data) {
      return next(new ErrorResponse(`No destination data found for id ${id}`, 404));
    }

    const record = response.data.data;
    if (record?.identifier) {
      await storeDestination(record, lang, { syncRun: 'fallback' })
        .catch((error) => console.error(`Storing destination ${id} failed: ${error.message}`));
      response.data.data = presentDestination(record, stripHtml);
    }

    stripNonCompliantImagesFromResponse(response);

    res.status(200).json({
      success: true,
      data: response.data
    });
  } catch (error) {
    console.error(error);

    next(
      new ErrorResponse(
        `An error occurred during the request: ${error.message}`,
        upstreamStatus(error)
      )
    );
  }
});

// @desc    GET destinations matching a free-text search query
// @route   GET /api/v1/searchdestinations
// @access  Public
const searchDestinationsLive = asyncHandler(async (req, res, next) => {
  const config = {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/destinations/?lang=${req.query.language}&page=${req.query.page}&query=${encodeURIComponent(req.query.search)}&hitsPerPage=${req.query.hitsPerPage}&facets.translate=${req.query.translate}&expand=true&striphtml=${req.query.stripHtml}`,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json'
    },
  };
  try {
    let response = await axios(config);
    if (!response.data) {
      return next(new ErrorResponse(`No destination data found`, 404));
    }
    stripInvalidGeo(response);
    stripNonCompliantImagesFromResponse(response);
    res.status(200).json({ success: true, data: response.data });
  } catch (error) {
    console.error(error);
    next(
      new ErrorResponse(`An error occurred during the request: ${error}`, upstreamStatus(error))
    );
  }
});

// Whether the list/search endpoints can answer from the local copy yet. While a
// resource has never finished a sync they keep calling MySwitzerland, so the site
// still works during the first sync (or if it can't finish).
const mirrored = async (resourceId) => {
  try {
    return await isMirrored(resourceId);
  } catch {
    return false;
  }
};

const attractionQuery = (query) => ({
  lang: queryString(query.language) || 'en',
  page: queryString(query.page),
  hitsPerPage: queryString(query.hitsPerPage),
  geoDist: queryString(query['geo.dist']),
  placeId: queryString(query.placeId),
  stripHtml: query.stripHtml === 'true',
});

// @desc    GET destinations
// @route   GET /api/v1/destinations
// @access  Public
// From the local copy once a sync has finished, in MySwitzerland's order; the facet
// filter ("placetypes:cities" or a bracketed list) matches any of its values.
export const getDestinations = asyncHandler(async (req, res, next) => {
  if (!(await mirrored('destinations'))) return getDestinationsLive(req, res, next);
  const data = await listDestinations({
    lang: queryString(req.query.language) || 'en',
    page: queryString(req.query.page),
    hitsPerPage: queryString(req.query.hitsPerPage),
    facets: queryString(req.query.facets),
    stripHtml: req.query.stripHtml === 'true',
  });
  res.status(200).json({ success: true, data });
});

// @desc    GET destinations matching a free-text search query
// @route   GET /api/v1/searchdestinations
// @access  Public
export const searchDestinations = asyncHandler(async (req, res, next) => {
  if (!(await mirrored('destinations'))) return searchDestinationsLive(req, res, next);
  const data = await listDestinations({
    lang: queryString(req.query.language) || 'en',
    page: queryString(req.query.page),
    hitsPerPage: queryString(req.query.hitsPerPage),
    search: queryString(req.query.search),
    stripHtml: req.query.stripHtml === 'true',
  });
  res.status(200).json({ success: true, data });
});

// @desc    GET ids of destinations that have a description (what the sitemap lists)
// @route   GET /api/v1/destinationids
// @access  Public
export const getDestinationIds = asyncHandler(async (req, res) => {
  const ids = await listDestinationIds({
    lang: queryString(req.query.language) || 'en',
    minDescription: queryString(req.query.minDescription),
  });
  res.status(200).json({ success: true, data: { ids } });
});

// @desc    GET attraction by id
// @route   GET /api/v1/attractions/:id
// @access  Public
// Served from the local copy (utils/mirrorSync.js). Only an attraction added
// since the last sync calls MySwitzerland, and is then stored locally.
export const getAttraction = asyncHandler(async (req, res, next) => {
  const { id } = req.params;
  const lang = queryString(req.query.language) || 'en';

  const stored = await findAttraction(id, lang);
  if (stored) {
    return res.status(200).json({ success: true, data: { data: stored } });
  }

  const config = {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/attractions/${encodeURIComponent(id)}?lang=${encodeURIComponent(lang)}&expand=true&striphtml=false`,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json'
    },
  };
  try {
    const response = await axios(config);
    if (!response.data) {
      return next(new ErrorResponse(`No attraction data found for id ${id}`, 404));
    }
    if (response.data.data?.identifier) {
      await storeRecord(response.data.data, lang, { syncRun: 'fallback' })
        .catch((error) => console.error(`Storing attraction ${id} failed: ${error.message}`));
    }
    stripNonCompliantImagesFromResponse(response);
    res.status(200).json({ success: true, data: response.data });
  } catch (error) {
    console.error(error);
    next(new ErrorResponse(`An error occurred during the request: ${error.message}`, upstreamStatus(error)));
  }
});

// @desc    GET attractions
// @route   GET /api/v1/attractions
// @access  Public
// Served from the local copy, in MySwitzerland's response shape: geo.dist is a
// radius search sorted by distance, filtered to the current season or the
// Grand Tour, as the MySwitzerland query this replaces was.
export const getAttractions = asyncHandler(async (req, res, next) => {
  if (!(await mirrored('attractions'))) return getAttractionsLive(req, res, next);
  const data = await listAttractions(attractionQuery(req.query));
  res.status(200).json({ success: true, data });
});

// @desc    GET searched attractions
// @route   GET /api/v1/searchattractions
// @access  Public
// Served from the local copy using MongoDB text search, so ranking can differ
// slightly from MySwitzerland's own search.
export const searchAttractions = asyncHandler(async (req, res, next) => {
  if (!(await mirrored('attractions'))) return searchAttractionsLive(req, res, next);
  const data = await listAttractions({ ...attractionQuery(req.query), search: queryString(req.query.search) });
  res.status(200).json({ success: true, data });
});

// Season facet the live attraction calls send (same rule as the local filter): attractions
// tagged for the current season, plus Grand Tour stops regardless of season.
const seasonFacetParam = () => `&facet.filter=${encodeURIComponent(`[seasons:${getCurrentSeason()},geographicallocations:alonggrandtour]`)}`;

// Live MySwitzerland calls, used until the first attraction sync has finished.
const getAttractionsLive = asyncHandler(async (req, res, next) => {
  const placeIdParam = req.query.placeId ? `&placeId=${encodeURIComponent(req.query.placeId)}` : '';
  const geoDistParam = req.query['geo.dist'] ? `&geo.dist=${encodeURIComponent(req.query['geo.dist'])}` : '';
  const config = {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/attractions/?lang=${req.query.language}&page=${req.query.page}&hitsPerPage=${req.query.hitsPerPage}${placeIdParam}${geoDistParam}&facets.translate=${req.query.translate}&expand=true&striphtml=${req.query.stripHtml}${seasonFacetParam()}`,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json'
    },
  };
  try {
    let response = await axios(config);
    if (!response.data) {
      return next(new ErrorResponse(`No attraction data found`, 404));
    }
    stripInvalidGeo(response);
    stripNonCompliantImagesFromResponse(response);
    res.status(200).json({ success: true, data: response.data });
  } catch (error) {
    console.error(error);
    next(
      new ErrorResponse(`An error occurred during the request: ${error}`, upstreamStatus(error))
    );
  }
});

const searchAttractionsLive = asyncHandler(async (req, res, next) => {
  const placeIdParam = req.query.placeId ? `&placeId=${encodeURIComponent(req.query.placeId)}` : '';
  const geoDistParam = req.query['geo.dist'] ? `&geo.dist=${encodeURIComponent(req.query['geo.dist'])}` : '';
  const config = {
    method: 'get',
    url: `${process.env.MYS_ENDPOINT}/v1/attractions/?lang=${req.query.language}&page=${req.query.page}&query=${encodeURIComponent(req.query.search)}&hitsPerPage=${req.query.hitsPerPage}${placeIdParam}${geoDistParam}&facets.translate=${req.query.translate}&expand=true&striphtml=${req.query.stripHtml}${seasonFacetParam()}`,
    headers: {
      'x-api-key': mysApiKey(),
      accept: 'application/json'
    },
  };
  try {
    let response = await axios(config);
    if (!response.data) {
      return next(new ErrorResponse(`No attraction data found`, 404));
    }
    stripInvalidGeo(response);
    stripNonCompliantImagesFromResponse(response);
    res.status(200).json({ success: true, data: response.data });
  } catch (error) {
    console.error(error);
    next(
      new ErrorResponse(`An error occurred during the request: ${error}`, upstreamStatus(error))
    );
  }
});
