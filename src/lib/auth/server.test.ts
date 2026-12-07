import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real @supabase/ssr, fake Next request scope: the point is to see the cookie
// options the library actually hands to cookieStore.set(), so a regression in
// how our cookieOptions merge with its defaults shows up here.
const H = vi.hoisted(() => ({
  proto: null as string | null,
  visitor: null as string | null,
  headersThrow: false,
  set: [] as { name: string; value: string; options: Record<string, unknown> }[],
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [],
    set: (name: string, value: string, options: Record<string, unknown>) => {
      H.set.push({ name, value, options });
    },
  }),
  headers: async () => {
    if (H.headersThrow) throw new Error("no request scope");
    const h = new Headers(H.proto === null ? {} : { "x-forwarded-proto": H.proto });
    if (H.visitor !== null) h.set("cf-visitor", H.visitor);
    return h;
  },
}));

import { createAuthServerClient } from "@/lib/auth/server";

const SUPABASE_DEFAULTS = {
  path: "/",
  sameSite: "lax",
  httpOnly: false,
  maxAge: 400 * 24 * 60 * 60,
};

/** Starts an OAuth sign-in, which writes the PKCE verifier cookie (no network). */
async function cookieOptionsWritten(): Promise<Record<string, unknown>> {
  const supabase = await createAuthServerClient();
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: "https://charmistry.co.za/auth/callback",
      skipBrowserRedirect: true,
    },
  });
  expect(error).toBeNull();
  const verifier = H.set.find(({ name }) => name.endsWith("-code-verifier"));
  expect(verifier).toBeDefined();
  return verifier!.options;
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-key");
  H.proto = null;
  H.visitor = null;
  H.headersThrow = false;
  H.set = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createAuthServerClient cookie options (SEC-04)", () => {
  it("adds Secure on top of the library defaults when x-forwarded-proto is https", async () => {
    H.proto = "https";
    expect(await cookieOptionsWritten()).toEqual({ ...SUPABASE_DEFAULTS, secure: true });
  });

  it("reads only the first hop of a forwarded list, case-insensitively", async () => {
    H.proto = "HTTPS, http";
    expect(await cookieOptionsWritten()).toEqual({ ...SUPABASE_DEFAULTS, secure: true });
  });

  it.each([
    ["http", "http"],
    ["missing", null],
    ["unexpected", "wss"],
  ])("leaves the options exactly as before when the scheme is %s", async (_label, proto) => {
    H.proto = proto;
    const options = await cookieOptionsWritten();
    expect(options).toEqual(SUPABASE_DEFAULTS);
    expect(options).not.toHaveProperty("secure");
  });

  it("falls back to the old options if the request headers can't be read", async () => {
    H.headersThrow = true;
    const options = await cookieOptionsWritten();
    expect(options).toEqual(SUPABASE_DEFAULTS);
    expect(options).not.toHaveProperty("secure");
  });
});

describe("createAuthServerClient behind Cloudflare (cf-visitor)", () => {
  it("leaves the options as before on a plain-http visit, even if x-forwarded-proto says https", async () => {
    // OpenNext reports every socket as encrypted, so Next can fill in https.
    H.visitor = '{"scheme":"http"}';
    H.proto = "https";
    expect(await cookieOptionsWritten()).toEqual(SUPABASE_DEFAULTS);
  });

  it("adds Secure when Cloudflare saw https, with or without x-forwarded-proto", async () => {
    H.visitor = '{"scheme":"https"}';
    expect(await cookieOptionsWritten()).toEqual({ ...SUPABASE_DEFAULTS, secure: true });
    H.set = [];
    H.proto = "http";
    expect(await cookieOptionsWritten()).toEqual({ ...SUPABASE_DEFAULTS, secure: true });
  });

  it("falls back to x-forwarded-proto when cf-visitor is unreadable", async () => {
    H.visitor = "not json";
    H.proto = "https";
    expect(await cookieOptionsWritten()).toEqual({ ...SUPABASE_DEFAULTS, secure: true });
  });
});
