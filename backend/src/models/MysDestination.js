import mongoose from 'mongoose';

// Local copy of MySwitzerland's destinations, one document per destination per
// language, refreshed monthly by utils/mirrorSync.js. The destination endpoints,
// the sitemap and the AI tools read from here instead of calling MySwitzerland.
// See context/features/mys-destinations-local-mirror-spec.md.
const MysDestinationSchema = new mongoose.Schema({
  identifier: { type: String, required: true },
  lang: { type: String, required: true },
  // The record exactly as MySwitzerland returned it (expand=true, striphtml=false).
  record: { type: mongoose.Schema.Types.Mixed, required: true },
  // GeoJSON Point [lon, lat]. Left out when the record has no usable geo, which keeps
  // it out of lists and search while /destinations/:id can still serve it.
  location: {
    type: { type: String, enum: ['Point'] },
    coordinates: { type: [Number], default: undefined },
  },
  // Every classification value as "<name>:<value>", e.g. "placetypes:cities".
  classes: { type: [String], default: [] },
  // Position in MySwitzerland's list order.
  rank: { type: Number, default: Number.MAX_SAFE_INTEGER },
  // Characters in the plain-text description; the sitemap lists destinations that have one.
  descriptionLength: { type: Number, default: 0 },
  // Name lowercased with diacritics and punctuation removed, for the AI name lookup.
  nameKey: { type: String, default: '' },
  nameText: { type: String, default: '' },
  abstractText: { type: String, default: '' },
  bodyText: { type: String, default: '' },
  textLang: { type: String, default: 'none' },
  syncRun: { type: String },
  syncedAt: { type: Date },
}, { minimize: false, versionKey: false });

MysDestinationSchema.index({ identifier: 1, lang: 1 }, { unique: true });
MysDestinationSchema.index({ nameKey: 1 });
MysDestinationSchema.index({ lang: 1, rank: 1 });
MysDestinationSchema.index({ lang: 1, classes: 1 });
MysDestinationSchema.index({ location: '2dsphere' }, { sparse: true });
MysDestinationSchema.index({ syncRun: 1 });
// A name match must outrank a place that merely mentions the name. language_override
// points at textLang so each document is stemmed in its own language.
MysDestinationSchema.index(
  { nameText: 'text', abstractText: 'text', bodyText: 'text' },
  { weights: { nameText: 10, abstractText: 3, bodyText: 1 }, language_override: 'textLang', default_language: 'none' },
);

export default mongoose.model('MysDestination', MysDestinationSchema, 'mys_destinations');
