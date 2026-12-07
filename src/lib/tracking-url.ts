/**
 * Tracking links (security audit SEC-22).
 *
 * The admin fulfilment form stores whatever was typed in the optional tracking
 * URL field, and the customer's order page used to render it straight into an
 * href. Stored values include bare hostnames and plain numbers, so requiring a
 * full https URL on input would reject what the owner normally types. Instead:
 *
 *   - on input, refuse only schemes that can run script (javascript:, data:,
 *     vbscript:) and keep everything else exactly as typed;
 *   - on output, only ever render a link to an http(s) URL, upgrading a bare
 *     hostname like "www.courier.co.za/track?x=1" to https. Anything else
 *     (a plain number, free text) is not rendered as a link at all, which also
 *     fixes the old relative link that went nowhere.
 */

const SCRIPT_SCHEME_RE = /^\s*(javascript|data|vbscript)\s*:/i;
const HAS_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// host.tld[:port][/path|?query|#hash] with no whitespace.
const BARE_HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?([/?#]\S*)?$/i;

/** True when a typed tracking URL must be refused (it could run script). */
export function isUnsafeTrackingUrl(value: string): boolean {
  // Browsers ignore embedded tabs/newlines in schemes, so strip them first.
  return SCRIPT_SCHEME_RE.test(value.replace(/[\u0000-\u001f\u007f]/g, ""));
}

/** The href to render for a stored tracking URL, or null for no link. */
export function trackingHref(stored: string | null | undefined): string | null {
  const value = stored?.trim();
  if (!value || /\s/.test(value)) return null;
  const candidate = HAS_SCHEME_RE.test(value)
    ? value
    : BARE_HOST_RE.test(value)
      ? `https://${value}`
      : null;
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}
