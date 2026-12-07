import express from 'express';
import { getDestinations, getDestinationsByGeobBox, getDestination, getAttractions, getAttraction, searchAttractions, searchDestinations } from '../controllers/myswitzerland.js';
import { cacheResponse } from '../middleware/cache.js';

const router = express.Router();

router.get('/destinations', cacheResponse(), getDestinations);
router.get('/destinationsbygeobbox', cacheResponse(), getDestinationsByGeobBox);
router.get('/destinations/:id', cacheResponse(), getDestination);
// Attraction lists and search are served from the local copy (utils/attractionSync.js),
// so they make no MySwitzerland calls and need no Redis cache. The detail route keeps it:
// an attraction added since the last sync falls back to a live call.
router.get('/attractions', getAttractions);
router.get('/attractions/:id', cacheResponse(), getAttraction);
router.get('/searchattractions', searchAttractions);
router.get('/searchdestinations', cacheResponse(), searchDestinations);


export default router;