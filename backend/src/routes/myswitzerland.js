import express from 'express';
import {
  getDestinations, getDestinationsByGeobBox, getDestination, getDestinationIds, searchDestinations,
  getAttractions, getAttraction, searchAttractions,
} from '../controllers/myswitzerland.js';
import { cacheResponse, cacheUnlessMirrored } from '../middleware/cache.js';

const router = express.Router();

// Destination and attraction lists and search are served from the local copy
// (utils/mirrorSync.js) once a sync has finished, so they make no MySwitzerland calls and
// skip Redis. Until then they call MySwitzerland behind the Redis cache.
// The detail routes keep Redis: an item added since the last sync falls back to a live call.
// The geo-box route isn't used by the frontend and stays live + cached.
router.get('/destinations', cacheUnlessMirrored('destinations'), getDestinations);
router.get('/destinationsbygeobbox', cacheResponse(), getDestinationsByGeobBox);
router.get('/destinations/:id', cacheResponse(), getDestination);
router.get('/destinationids', getDestinationIds);
router.get('/attractions', cacheUnlessMirrored('attractions'), getAttractions);
router.get('/attractions/:id', cacheResponse(), getAttraction);
router.get('/searchattractions', cacheUnlessMirrored('attractions'), searchAttractions);
router.get('/searchdestinations', cacheUnlessMirrored('destinations'), searchDestinations);


export default router;
