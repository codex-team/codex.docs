/**
 * Top-level paths used by the application itself.
 * They are handled before page aliases, so a page with such uri could not be opened by its public url.
 *
 * Add a path here when a new top-level route or static folder appears in server.ts or in routes/index.ts
 */
const RESERVED_URIS = new Set([
  'api', // API routes
  'auth', // login page
  'dist', // built frontend assets, public/dist
  'favicon', // static folder with downloaded favicon
  'uploads', // static folder for the local uploads driver
]);

/**
 * Check if uri is used by the application itself and can not be given to a page
 *
 * @param {string} uri - uri to check, case is ignored because express routes are case-insensitive
 * @returns {boolean}
 */
export default function isReservedUri(uri: string): boolean {
  return RESERVED_URIS.has(uri.toLowerCase());
}
