import { describe, expect, it } from "vitest";
import { sanitizeNextPath } from "@/lib/auth/redirect";

describe("sanitizeNextPath", () => {
  it("passes through same-site absolute paths", () => {
    expect(sanitizeNextPath("/account/orders")).toBe("/account/orders");
  });

  it("keeps every path the site actually sends through ?next", () => {
    for (const path of [
      "/account",
      "/account/orders",
      "/account/orders/2b6c1c1e-0d7a-4f43-9d1a-3c1f5a3e9b10",
      "/account/settings",
      "/wishlist",
      "/products/belle-ring-gold",
      "/checkout?x=1#y",
      "/shop?category=bracelets&sort=price-asc",
      "/account/",
    ]) {
      expect(sanitizeNextPath(path)).toBe(path);
    }
  });

  it("returns the normalised form of an equivalent path", () => {
    // Same destination the browser would have resolved before the change.
    expect(sanitizeNextPath("/shop?q=gold ring")).toBe("/shop?q=gold%20ring");
    expect(sanitizeNextPath("/products/café")).toBe("/products/caf%C3%A9");
    expect(sanitizeNextPath("/account/orders/../settings")).toBe("/account/settings");
  });

  it("is idempotent, so re-sanitising a sanitised value changes nothing", () => {
    for (const raw of ["/checkout?x=1#y", "/shop?q=gold ring", "/products/café", "/.//evil.example"]) {
      const once = sanitizeNextPath(raw);
      expect(sanitizeNextPath(once)).toBe(once);
    }
  });

  it("falls back for null / undefined / empty input", () => {
    expect(sanitizeNextPath(null)).toBe("/account");
    expect(sanitizeNextPath(undefined)).toBe("/account");
    expect(sanitizeNextPath("")).toBe("/account");
  });

  it("blocks protocol-relative and absolute URLs (open-redirect guard)", () => {
    expect(sanitizeNextPath("//evil.com")).toBe("/account");
    expect(sanitizeNextPath("//evil.example")).toBe("/account");
    expect(sanitizeNextPath("https://evil.com")).toBe("/account");
    expect(sanitizeNextPath("https://evil.example")).toBe("/account");
    expect(sanitizeNextPath("/\\evil.com")).toBe("/account");
    expect(sanitizeNextPath("/\\evil.example")).toBe("/account");
    expect(sanitizeNextPath("javascript:alert(1)")).toBe("/account");
    expect(sanitizeNextPath("evil.example")).toBe("/account");
  });

  it("blocks tab / newline / CR tricks that URL parsers strip (SEC-12)", () => {
    // What searchParams hands us for ?next=/%09/evil.example etc.
    expect(sanitizeNextPath("/\t/evil.example")).toBe("/account");
    expect(sanitizeNextPath("/\n/evil.example")).toBe("/account");
    expect(sanitizeNextPath("/\r/evil.example")).toBe("/account");
    expect(sanitizeNextPath("\t//evil.example")).toBe("/account");
  });

  it("blocks every other control character and DEL", () => {
    expect(sanitizeNextPath("/account\u0000")).toBe("/account");
    expect(sanitizeNextPath("/acc\u001fount")).toBe("/account");
    expect(sanitizeNextPath("/acc\u007fount")).toBe("/account");
  });

  it("blocks dot segments that normalise into a protocol-relative path", () => {
    expect(sanitizeNextPath("/.//evil.example")).toBe("/account");
    expect(sanitizeNextPath("/a/..//evil.example")).toBe("/account");
    expect(sanitizeNextPath("/%2e//evil.example")).toBe("/account");
    expect(sanitizeNextPath("/%2E%2E//evil.example")).toBe("/account");
  });

  it("never returns anything that resolves off-site", () => {
    const hostile = [
      "/\t/evil.example",
      "/.//evil.example",
      "//evil.example",
      "/\\evil.example",
      "https://evil.example",
      "javascript:alert(1)",
      "/%09/evil.example",
      "/%5Cevil.example",
    ];
    for (const raw of hostile) {
      const out = sanitizeNextPath(raw);
      expect(new URL(out, "https://charmistry.co.za").origin).toBe("https://charmistry.co.za");
    }
  });

  it("honours a custom fallback", () => {
    expect(sanitizeNextPath(null, "/login")).toBe("/login");
    expect(sanitizeNextPath("/\t/evil.example", "/login")).toBe("/login");
  });
});
