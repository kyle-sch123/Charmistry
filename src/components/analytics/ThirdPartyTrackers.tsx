/**
 * Mounts the three third-party tags (Google Analytics, Meta Pixel, Klaviyo)
 * on every route except the admin console.
 *
 * Why: those scripts run with full access to the page and its storage. The
 * admin pages show customer details and drive every admin API, so code the
 * shop doesn't control has no business running there (security audit SEC-06).
 * The test is the one the middleware uses to put a path behind the admin
 * password, so every admin page is tag-free, while the storefront, /checkout
 * and /account keep all three: marketing depends on them.
 *
 * usePathname() resolves during server rendering too, so an admin page's HTML
 * never contains the tags in the first place; they aren't merely removed
 * after hydration. And the admin pages are only ever entered with a full page
 * load (nothing on the storefront links to them), so a tag loaded on a shop
 * page never carries over into an admin document.
 */

"use client";

import { usePathname } from "next/navigation";
import GoogleAnalytics from "./GoogleAnalytics";
import MetaPixel from "./MetaPixel";
import Klaviyo from "./Klaviyo";

/** True for /admin and everything under it, matching src/middleware.ts. */
export function isAdminPath(pathname: string | null): boolean {
  if (!pathname) return false;
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

export default function ThirdPartyTrackers() {
  const pathname = usePathname();
  if (isAdminPath(pathname)) return null;
  return (
    <>
      <GoogleAnalytics />
      <MetaPixel />
      <Klaviyo />
    </>
  );
}
