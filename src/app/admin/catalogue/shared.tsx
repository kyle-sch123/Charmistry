/**
 * Shared client types + form primitives for the /admin/catalogue tool.
 * Mirrors the look of FulfilClient's AdminField (uppercase micro-labels,
 * ink/paper tokens) so both admin tools feel like one surface.
 *
 * Also home to the admin session helpers every admin tool (catalogue,
 * fulfilment, analytics) uses to sign in.
 */

"use client";

import type { BadgeType, MetalType } from "@/types";
import { isAdjustableSize } from "@/lib/utils";

// ---- Admin session ----------------------------------------------------------
//
// The admin key is no longer kept in the browser (security audit SEC-06):
// localStorage is readable by every script on the origin, including the
// storefront's third-party tags. The key is traded once for an httpOnly
// session cookie (POST /api/admin/session) that no script can read, and admin
// requests rely on that cookie, which the browser attaches to same-origin
// fetches by itself.

export const KEY_STORAGE = "charmistry-admin-key";

/**
 * What KEY_STORAGE holds once this browser has a session, in place of the key.
 * Not a secret. It tells the admin pages a session cookie was set (they can't
 * see the httpOnly cookie itself), and it keeps this browser marked as staff
 * for the first-party tracker, which records nothing in a browser with
 * anything under KEY_STORAGE (STAFF_KEY in lib/analytics/types), exactly as
 * the stored key did.
 */
export const SESSION_MARKER = "cookie-session";

export const KEY_REJECTED_MESSAGE = "That key was rejected. Enter the current admin key.";
export const TOO_MANY_ATTEMPTS_MESSAGE = "Too many attempts. Wait a minute, then try again.";

const SESSION_URL = "/api/admin/session";

/** What KEY_STORAGE holds: SESSION_MARKER, a key left there by the old client, or null. */
export function readStoredCredential(): string | null {
  try {
    return window.localStorage.getItem(KEY_STORAGE);
  } catch {
    return null; // storage blocked (private mode)
  }
}

function writeStoredCredential(value: string | null): void {
  try {
    if (value) window.localStorage.setItem(KEY_STORAGE, value);
    else window.localStorage.removeItem(KEY_STORAGE);
  } catch {
    // storage blocked: the session cookie still works for this visit
  }
}

/** Record that this browser has a session (never the key itself). */
export function rememberSession(): void {
  writeStoredCredential(SESSION_MARKER);
}

/** Forget the session marker, or a key the old client left. What a 401 always did. */
export function forgetSession(): void {
  writeStoredCredential(null);
}

/** True for a key the old client left in storage: anything there but the marker. */
export function isLegacyKey(stored: string | null): stored is string {
  return !!stored && stored !== SESSION_MARKER;
}

/**
 * The fetch options for an admin API call. Normally `init` untouched: the
 * session cookie rides along by itself. Only when `credential` is an actual
 * key (a key the old client left, on its last visit, or the fallback in
 * openAdminSession) is it sent as `x-admin-key`, as every request used to.
 */
export function withAdminAuth(credential: string | null, init?: RequestInit): RequestInit {
  if (!credential || credential === SESSION_MARKER) return init ?? {};
  const headers = new Headers(init?.headers);
  headers.set("x-admin-key", credential);
  return { ...init, headers };
}

export type SessionOutcome =
  /** The cookie is set and the browser sends it back. */
  | "ok"
  /** Wrong key (401). */
  | "rejected"
  /** Too many failed attempts from this connection (429). */
  | "rate_limited"
  /** No session: network or server error, or the browser didn't keep the cookie. */
  | "unavailable";

/**
 * Trade `key` for a session cookie, then check the browser really sends it
 * back: it won't if cookies are blocked, or over plain http when a Secure
 * cookie from https already exists. On "unavailable" the caller falls back to
 * sending the key as a header, held in memory for this page only, so the admin
 * keeps working whatever goes wrong here.
 */
export async function openAdminSession(key: string): Promise<SessionOutcome> {
  try {
    const res = await fetch(SESSION_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
      cache: "no-store",
    });
    if (res.status === 401) return "rejected";
    if (res.status === 429) return "rate_limited";
    if (!res.ok) return "unavailable";
    const check = await fetch(SESSION_URL, { cache: "no-store" });
    return check.ok ? "ok" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * Moves a key the old client left in storage onto a session cookie and puts
 * SESSION_MARKER in its place, so the owner never re-enters it. The page that
 * finds the key keeps sending it as a header until the next load (nothing
 * refetches or flickers); every later load uses the cookie. A rejected key is
 * removed, as a 401 always did. On any other failure the key stays and the
 * page works exactly as before, so the next load simply tries again.
 */
export async function migrateLegacyKey(key: string): Promise<SessionOutcome> {
  const outcome = await openAdminSession(key);
  // Only replace what was read: a 401 meanwhile, or another tab, may have changed it.
  if (readStoredCredential() === key) {
    if (outcome === "ok") rememberSession();
    else if (outcome === "rejected") forgetSession();
  }
  return outcome;
}

/**
 * Keeps an active session alive: the server re-issues the cookie for another
 * 180 days. Fire-and-forget. If the session is gone, the page's own requests
 * get the 401 that brings back the key prompt.
 */
export function renewAdminSession(): void {
  try {
    void fetch(SESSION_URL, { cache: "no-store" }).catch(() => undefined);
  } catch {
    // a renewal must never break the page
  }
}

export const METAL_OPTIONS: { value: MetalType; label: string }[] = [
  { value: "gold", label: "Gold" },
  { value: "silver", label: "Silver" },
  { value: "rose_gold", label: "Rose Gold" },
  { value: "white_gold", label: "White Gold" },
  { value: "platinum", label: "Platinum" },
];

export const BADGE_OPTIONS: { value: BadgeType; label: string }[] = [
  { value: "NEW", label: "New" },
  { value: "BESTSELLER", label: "Bestseller" },
  { value: "LIMITED", label: "Limited" },
];

export interface AdminCategory {
  id: string;
  name: string;
  slug: string;
  product_count?: number;
}

export interface AdminVariant {
  id: string;
  slug: string;
  metal: MetalType | null;
  badge: BadgeType | null;
  price: number;
  quantity: number;
  in_stock: boolean;
  size: string | number | null;
  /** This variant's own gallery (per-metal), primary first. */
  images: string[];
  /** The row's live photo (products.image_url) — cart / search / OG. */
  image_url: string | null;
  /** True on the one variant that represents the piece on the shop grid. */
  shop_featured: boolean;
  /** True when this variant is kept off the shop's browse surfaces entirely
   *  (its product page still works). Toggled per row in VariantRow. */
  shop_hidden: boolean;
}

export interface AdminPiece {
  key: string;
  name: string;
  category_id: string | null;
  categoryName: string | null;
  description: string | null;
  material: string | null;
  /** First available image across variants — for the collapsed row only. */
  thumbnail: string | null;
  variants: AdminVariant[];
}

/** Human-readable size label — mirrors ProductDetail.formatSize sentinels. */
export function sizeLabel(size: string | number | null | undefined): string | null {
  if (size === null || size === undefined || String(size).trim() === "") return null;
  const raw = String(size).trim();
  if (isAdjustableSize(raw)) return "Adjustable";
  if (raw === "-1" || raw === "-1.0") return "Box 9×10cm";
  if (/^\d+(\.\d+)?$/.test(raw)) return `${raw}cm`;
  return raw;
}

// ---- Form primitives ------------------------------------------------------

export const labelCls =
  "block text-[10px] tracking-[0.2em] uppercase text-ink/55 font-body mb-1.5";
export const inputCls =
  "w-full border border-ink/15 bg-paper px-3 py-2.5 text-sm font-body focus:outline-none focus:border-ink transition-colors";

export function AdminField({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  return (
    <label className="block">
      <span className={labelCls}>{label}</span>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={inputCls}
      />
    </label>
  );
}

export function AdminTextarea({
  label,
  value,
  onChange,
  rows = 3,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
}) {
  return (
    <label className="block">
      <span className={labelCls}>{label}</span>
      <textarea
        value={value}
        rows={rows}
        onChange={(e) => onChange(e.target.value)}
        className={`${inputCls} resize-y`}
      />
    </label>
  );
}

export function AdminSelect<T extends string>({
  label,
  value,
  onChange,
  options,
  placeholder = "—",
}: {
  label: string;
  value: T | "";
  onChange: (v: T | "") => void;
  options: { value: T; label: string }[];
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className={labelCls}>{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as T | "")}
        className={`${inputCls} cursor-pointer`}
      >
        <option value="">{placeholder}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
