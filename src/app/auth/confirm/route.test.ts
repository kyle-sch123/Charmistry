import { beforeEach, describe, expect, it, vi } from "vitest";

// A fake auth client: verifyOtp succeeds for any token, so these tests are
// about what the route lets through to it and where it redirects afterwards.
const H = vi.hoisted(() => ({
  verifyOtp: vi.fn(),
  ensure: vi.fn(async () => {}),
}));

vi.mock("@/lib/auth/server", () => ({
  createAuthServerClient: async () => ({ auth: { verifyOtp: H.verifyOtp } }),
}));
vi.mock("@/lib/account", () => ({ ensureProfileAndClaimOrders: H.ensure }));

import { GET } from "./route";

const SITE = "https://charmistry.co.za";

function confirm(query: string) {
  return GET(new Request(`${SITE}/auth/confirm?${query}`));
}

beforeEach(() => {
  H.verifyOtp.mockReset();
  H.verifyOtp.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
  H.ensure.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /auth/confirm", () => {
  it.each(["signup", "invite", "magiclink", "recovery", "email_change", "email"])(
    "accepts the Supabase email link type %s",
    async (type) => {
      const res = await confirm(`token_hash=abc&type=${type}&next=/account/orders`);
      expect(H.verifyOtp).toHaveBeenCalledWith({ type, token_hash: "abc" });
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe(`${SITE}/account/orders`);
    },
  );

  it("sends an unknown type down the existing error path without verifying", async () => {
    for (const type of ["sms", "phone_change", "EMAIL", "email ", "x".repeat(200)]) {
      const res = await confirm(`token_hash=abc&type=${encodeURIComponent(type)}`);
      expect(res.headers.get("location")).toBe(`${SITE}/login?error=auth`);
    }
    expect(H.verifyOtp).not.toHaveBeenCalled();
    expect(H.ensure).not.toHaveBeenCalled();
  });

  it("keeps the existing behaviour for a missing type or token", async () => {
    expect((await confirm("token_hash=abc")).headers.get("location")).toBe(`${SITE}/login?error=auth`);
    expect((await confirm("type=email")).headers.get("location")).toBe(`${SITE}/login?error=auth`);
    expect(H.verifyOtp).not.toHaveBeenCalled();
  });

  it("still takes the error path when verification fails", async () => {
    H.verifyOtp.mockResolvedValue({ data: { user: null }, error: { message: "expired" } });
    const res = await confirm("token_hash=abc&type=email");
    expect(res.headers.get("location")).toBe(`${SITE}/login?error=auth`);
  });

  it("defaults to /account and refuses off-site ?next targets", async () => {
    expect((await confirm("token_hash=abc&type=email")).headers.get("location")).toBe(`${SITE}/account`);
    for (const next of ["/%09/evil.example", "/%0A/evil.example", "//evil.example", "/.//evil.example", "https://evil.example"]) {
      const res = await confirm(`token_hash=abc&type=email&next=${next}`);
      expect(res.headers.get("location")).toBe(`${SITE}/account`);
    }
  });
});
