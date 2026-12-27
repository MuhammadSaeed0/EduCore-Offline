/** How SQLite's "SAH pool" keeps the database in the browser's private storage. */
export const poolOptions = {
  name: 'educore',
  initialCapacity: 6,
  // Without this, SQLite answers a failed open by deleting the whole pool, the centre's data with it.
  // An open fails whenever another window, or the page before a quick reload, still holds the files.
  preserveOnInitFailure: true,
  // A failed open may be tried again.
  forceReinitIfPreviouslyFailed: true,
} as const;
