/**
 * The single isMedia parser. The source chunk download's Content-Disposition
 * header carries an IsMedia flag:
 *   true  -> compressed media data
 *   false -> encrypted content data
 * It must be echoed back as the ?isMedia= query param on upload, or the
 * receiving environment corrupts the chunk while decoding it.
 *
 * Pure: no imports, so it compiles standalone for `npm run test:local`.
 */
export function parseIsMedia(contentDisposition: string | null | undefined): boolean {
  return /ismedia\s*=\s*true/i.test(contentDisposition || "");
}
