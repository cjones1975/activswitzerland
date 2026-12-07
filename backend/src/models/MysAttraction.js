import mongoose from 'mongoose';

// Local copy of MySwitzerland's attractions, one document per attraction per
// language, refreshed monthly by utils/attractionSync.js. The attraction
// endpoints and the AI tools read from here instead of calling MySwitzerland,
// so visitor and crawler traffic uses no API quota.
// See context/features/mys-attractions-local-mirror-spec.md.
const MysAttractionSchema = new mongoose.Schema({
  identifier: { type: String, required: true },
  lang: { type: String, required: true },
  // The record exactly as MySwitzerland returned it (expand=true, striphtml=false);
  // this is what the API hands to the frontend.
  record: { type: mongoose.Schema.Types.Mixed, required: true },
  // GeoJSON Point [lon, lat]. Left out when the record has no usable geo, which
  // keeps it out of every list while /attractions/:id can still serve it.
  location: {
    type: { type: String, enum: ['Point'] },
    coordinates: { type: [Number], default: undefined },
  },
  seasons: { type: [String], default: [] },
  geoLocations: { type: [String], default: [] },
  placeId: { type: String },
  // Position in MySwitzerland's unfiltered list order, for queries without a
  // distance to sort by.
  rank: { type: Number, default: Number.MAX_SAFE_INTEGER },
  searchText: { type: String, default: '' },
  textLang: { type: String, default: 'none' },
  syncRun: { type: String },
  syncedAt: { type: Date },
}, { minimize: false, versionKey: false });

MysAttractionSchema.index({ identifier: 1, lang: 1 }, { unique: true });
MysAttractionSchema.index({ location: '2dsphere' }, { sparse: true });
MysAttractionSchema.index({ lang: 1, placeId: 1 });
MysAttractionSchema.index({ lang: 1, rank: 1 });
MysAttractionSchema.index({ syncRun: 1 });
// language_override points at textLang so MongoDB stems each document in its
// own language; the default override field ("language") is left unused.
MysAttractionSchema.index(
  { searchText: 'text' },
  { language_override: 'textLang', default_language: 'none' },
);

export default mongoose.model('MysAttraction', MysAttractionSchema, 'mys_attractions');
