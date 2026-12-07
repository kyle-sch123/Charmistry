import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// A fake @supabase/ssr server client. getClaims() reports the session state
// and, like a real token refresh, writes one session cookie through setAll
// with the library's defaults spread under our cookieOptions.
type Options = {
  cookieOptions?: Record<string, unknown>;
  cookies: {
    setAll: (
      c: { name: string; value: string; options: Record<string, unknown> }[],
    ) => void;
  };
};

const H = vi.hoisted(() => ({
  options: [] as Options[],
  signedIn: false,
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: (_url: string, _key: string, options: Options) => {
    H.options.push(options);
    return {
      auth: {
        getClaims: async () => {
          options.cookies.setAll([
            {
              name: "sb-test-auth-token",
              value: "refreshed",
              options: {
                path: "/",
                sameSite: "lax",
                httpOnly: false,
                maxAge: 400 * 24 * 60 * 60,
                ...options.cookieOptions,
              },
            },
          ]);
          return { data: H.signedIn ? { claims: { sub: "u1" } } : null };
        },
      },
    };
  },
}));

import { updateSession } from "@/lib/auth/middleware";

function request(url: string, forwardedProto?: string) {
  return new NextRequest(url, {
    headers: forwardedProto ? { "x-forwarded-proto": forwardedProto } : {},
  });
}

function sessionCookie(res: Response): string {
  const cookie = res.headers
    .getSetCookie()
    .find((c) => c.startsWith("sb-test-auth-token="));
  expect(cookie).toBeDefined();
  return cookie!;
}

beforeEach(() => {
  H.options = [];
  H.signedIn = false;
});

describe("updateSession cookie options (SEC-04)", () => {
  it.each([
    ["an https URL with a matching proxy header", "https://charmistry.co.za/account", "https"],
    ["an https URL with no proxy header", "https://charmistry.co.za/account", undefined],
    ["a forwarded list whose first hop is https", "https://charmistry.co.za/account", "https, http"],
  ])("sets Secure for %s", async (_label, url, proto) => {
    const res = await updateSession(request(url, proto));
    expect(H.options[0].cookieOptions).toEqual({ secure: true });
    expect(sessionCookie(res)).toMatch(/;\s*Secure/i);
  });

  it.each([
    ["a plain-http visitor", "http://charmistry.co.za/account", undefined],
    ["an https URL the proxy says arrived over http", "https://charmistry.co.za/account", "http"],
    ["an http URL the proxy calls https", "http://charmistry.co.za/account", "https"],
    ["local dev", "http://localhost:3000/account", "http"],
  ])("leaves the options exactly as before for %s", async (_label, url, proto) => {
    const res = await updateSession(request(url, proto));
    expect(H.options[0]).not.toHaveProperty("cookieOptions");
    expect(sessionCookie(res)).not.toMatch(/Secure/i);
  });

  it("lets Cloudflare's cf-visitor veto Secure on a plain-http visit", async () => {
    const res = await updateSession(
      new NextRequest("https://charmistry.co.za/account", {
        headers: { "x-forwarded-proto": "https", "cf-visitor": '{"scheme":"http"}' },
      }),
    );
    expect(H.options[0]).not.toHaveProperty("cookieOptions");
    expect(sessionCookie(res)).not.toMatch(/Secure/i);
  });

  it("still sets Secure when cf-visitor agrees it was https", async () => {
    const res = await updateSession(
      new NextRequest("https://charmistry.co.za/account", {
        headers: { "cf-visitor": '{"scheme":"https"}' },
      }),
    );
    expect(H.options[0].cookieOptions).toEqual({ secure: true });
    expect(sessionCookie(res)).toMatch(/;\s*Secure/i);
  });
});

describe("updateSession guards (unchanged behaviour)", () => {
  it("sends a signed-out visitor from /account to /login with ?next", async () => {
    const res = await updateSession(request("https://charmistry.co.za/account/orders", "https"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      "https://charmistry.co.za/login?next=%2Faccount%2Forders",
    );
    // The refreshed cookie rides along on the redirect, Secure intact.
    expect(sessionCookie(res)).toMatch(/;\s*Secure/i);
  });

  it("sends a signed-in visitor from /login to a sanitised ?next", async () => {
    H.signedIn = true;
    const ok = await updateSession(
      request("https://charmistry.co.za/login?next=%2Faccount%2Fwishlist", "https"),
    );
    expect(ok.headers.get("location")).toBe("https://charmistry.co.za/account/wishlist");

    for (const next of ["/%09/evil.example", "//evil.example", "/.//evil.example"]) {
      const res = await updateSession(request(`https://charmistry.co.za/login?next=${next}`, "https"));
      expect(res.headers.get("location")).toBe("https://charmistry.co.za/account");
    }
  });

  it("lets everything else through untouched", async () => {
    H.signedIn = true;
    const res = await updateSession(request("https://charmistry.co.za/account", "https"));
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
