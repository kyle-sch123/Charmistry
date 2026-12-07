/**
 * POST /api/subscribe after the 2026-12-07 security audit (SEC-05 / SEC-11).
 *
 * What changed: a per-IP rate limit in front of everything, and a 500 that no
 * longer echoes Resend's error message. What must NOT change, because the
 * sign-up form shows it to the shopper: the welcome code in the success
 * response and the 409 for an address that's already signed up.
 *
 * Resend and the service-role client are replaced by recorders; the real rate
 * limiter runs against a stand-in for the Workers runtime.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => {
  const state = {
    existing: null as { code: string } | null,
    insertError: null as { code?: string; message?: string } | null,
    inserted: [] as Record<string, unknown>[],
    tables: [] as string[],
    contactResult: { data: { id: "contact-1" }, error: null } as { data: unknown; error: unknown },
    contacts: [] as unknown[],
    emails: [] as unknown[],
    resendClients: 0,
    env: null as Record<string, unknown> | null,
  };
  const client = {
    from(table: string) {
      state.tables.push(table);
      const query = {
        select: () => query,
        eq: () => query,
        limit: () => query,
        maybeSingle: async () => ({ data: state.existing, error: null }),
        insert: async (row: Record<string, unknown>) => {
          if (state.insertError) return { error: state.insertError };
          state.inserted.push(row);
          return { error: null };
        },
      };
      return query;
    },
  };
  return { state, client };
});

vi.mock("@/lib/supabase-server", () => ({ createServerSupabase: () => H.client }));
vi.mock("resend", () => ({
  Resend: class {
    constructor() {
      H.state.resendClients++;
    }
    contacts = {
      create: async (args: unknown) => {
        H.state.contacts.push(args);
        return H.state.contactResult;
      },
    };
    emails = {
      send: async (args: unknown) => {
        H.state.emails.push(args);
        return { data: { id: "email-1" }, error: null };
      },
    };
  },
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!H.state.env) throw new Error("not running on Workers");
    return { env: H.state.env };
  },
}));

import { POST } from "./route";

const IP = { "cf-connecting-ip": "196.25.1.2" };

async function subscribe(email: string, headers: Record<string, string> = {}) {
  const res = await POST(
    new Request("http://test.local/api/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ email }),
    }),
  );
  return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("RESEND_AUDIENCE_ID", "aud_test");
  vi.stubEnv("RESEND_FROM_EMAIL", "club@charmistry.test");
  H.state.existing = null;
  H.state.insertError = null;
  H.state.inserted = [];
  H.state.tables = [];
  H.state.contactResult = { data: { id: "contact-1" }, error: null };
  H.state.contacts = [];
  H.state.emails = [];
  H.state.resendClients = 0;
  H.state.env = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/subscribe — rate limit (SEC-05)", () => {
  it("turns away an address over its limit before touching Resend or the database", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    H.state.env = { RL_SUBSCRIBE: { limit } };

    const { status, headers, json } = await subscribe("thandi@example.com", IP);

    expect(status).toBe(429);
    expect(headers.get("Retry-After")).toBe("60");
    expect(json).toEqual({ error: "rate_limited" });
    expect(limit).toHaveBeenCalledWith({ key: "196.25.1.2" });
    expect(H.state.resendClients).toBe(0);
    expect(H.state.contacts).toHaveLength(0);
    expect(H.state.emails).toHaveLength(0);
    expect(H.state.tables).toHaveLength(0);
  });

  it("signs up exactly as before when under the limit or when the limiter can't decide", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    H.state.env = { RL_SUBSCRIBE: { limit: async () => ({ success: true }) } };
    const underLimit = await subscribe("thandi@example.com", IP);
    H.state.env = {
      RL_SUBSCRIBE: {
        limit: async () => {
          throw new Error("binding unavailable");
        },
      },
    };
    const bindingDown = await subscribe("lerato@example.com", IP);
    H.state.env = { RL_SUBSCRIBE: { limit: async () => ({ success: false }) } };
    const noClientIp = await subscribe("bea@example.com");

    for (const result of [underLimit, bindingDown, noClientIp]) {
      expect(result.status).toBe(200);
      expect(result.json.success).toBe(true);
      expect(result.json.discountCode).toMatch(/^CHARM-[A-Z2-9]{6}$/);
    }
    expect(H.state.emails).toHaveLength(3);
  });
});

describe("POST /api/subscribe — what the form shows is unchanged (SEC-11)", () => {
  it("returns the welcome code on success, and stores and emails that same code", async () => {
    const { status, json } = await subscribe("Thandi@Example.com");

    expect(status).toBe(200);
    expect(json).toEqual({ success: true, discountCode: expect.stringMatching(/^CHARM-/) });
    expect(H.state.inserted).toEqual([
      expect.objectContaining({ code: json.discountCode, email: "thandi@example.com", max_uses: 1 }),
    ]);
    expect((H.state.emails[0] as { html: string }).html).toContain(json.discountCode as string);
  });

  it("still answers 409 for an address that already has a code", async () => {
    H.state.existing = { code: "CHARM-AAAAAA" };

    const { status, json } = await subscribe("thandi@example.com");

    expect(status).toBe(409);
    expect(json).toEqual({ error: "already_subscribed" });
    expect(H.state.contacts).toHaveLength(0);
  });

  it("still answers 409 when Resend already has the contact", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    H.state.contactResult = { data: null, error: { name: "validation_error", message: "Contact already exists" } };

    const { status, json } = await subscribe("thandi@example.com");

    expect(status).toBe(409);
    expect(json).toEqual({ error: "already_subscribed" });
    expect(H.state.inserted).toHaveLength(0);
  });

  it("keeps Resend's error message out of the 500 and in the server log", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    H.state.contactResult = {
      data: null,
      error: { name: "restricted_api_key", message: "This API key is restricted to only send emails", statusCode: 401 },
    };

    const { status, json } = await subscribe("thandi@example.com");

    expect(status).toBe(500);
    expect(json).toEqual({ error: "service_error" });
    expect(error).toHaveBeenCalledWith(
      "Resend contacts error:",
      expect.objectContaining({ message: "This API key is restricted to only send emails" }),
    );
    expect(H.state.inserted).toHaveLength(0);
  });
});
