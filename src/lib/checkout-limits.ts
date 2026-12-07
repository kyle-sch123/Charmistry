/**
 * Per-field length caps for checkout (security audit SEC-09), shared by
 * /api/checkout (which rejects anything longer) and the checkout form (which
 * sets the same maxLength, so a shopper can never type past them).
 *
 * They are several times longer than any real name or address (the longest
 * stored address line is under 100 characters), so they only stop payloads
 * meant to bloat the orders table. Migration 016 adds looser database CHECKs
 * as a backstop.
 */
export const CHECKOUT_FIELD_LIMITS = {
  email: 254,
  firstName: 100,
  lastName: 100,
  phone: 32,
  addressLine1: 200,
  addressLine2: 200,
  city: 100,
  postalCode: 16,
  country: 56,
} as const;
