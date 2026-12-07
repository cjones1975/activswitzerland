// Runs the MySwitzerland attraction sync once (utils/attractionSync.js), e.g.
// after a deploy or to refresh before the next monthly run. Uses ~147 requests
// of the day's MySwitzerland quota. Respects the lock, so it won't overlap a
// scheduled run.
//
// On the server:
//   docker exec activswitzerland_backend node src/scripts/syncAttractions.js
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { installMysCallLog } from '../utils/mysCallLog.js';
import { runAttractionSync } from '../utils/attractionSync.js';

dotenv.config({ path: './config/.env' });
installMysCallLog();

await mongoose.connect(process.env.MONGO_URI);
const result = await runAttractionSync();
console.log(JSON.stringify(result, null, 2));
await mongoose.disconnect();
process.exit(result.ok ? 0 : 1);
