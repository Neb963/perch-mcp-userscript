// ZIP timestamps are local calendar fields. Using a UTC instant would
// produce different bytes when the same release is built in another zone.
export const releaseZipOptions = {level: 9, mtime: new Date(2000, 0, 1)} as const;
