import { beforeEach, describe, expect, it, vi } from "vitest";

// A fake auth client whose code exchange always succeeds, so these tests pin
// down where a signed-in visitor is sent afterwards.
const H = vi.hoisted(() => ({
  exchange: vi.fn(),
  ensure: vi.fn(async () => {}),
}));

vi.mock("@/lib/auth/server", () => ({
  createAuthServerClient: async () => ({
    auth: { exchangeCodeForSession: H.exchange },
  }),
}));
vi.mock("@/lib/account", () => ({ ensureProfileAndClaimOrders: H.ensure }));

import { GET } from "./route";

const SITE = "https://charmistry.co.za";

function callback(query: string) {
  return GET(new Request(`${SITE}/auth/callback?${query}`));
}

beforeEach(() => {
  H.exchange.mockReset();
  H.exchange.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /auth/callback", () => {
  it("redirects to the requested same-site path after sign-in", async () => {
    for (const next of [
      "/account",
      "/account/orders/2b6c1c1e-0d7a-4f43-9d1a-3c1f5a3e9b10",
      "/wishlist",
      "/products/belle-ring-gold",
    ]) {
      const res = await callback(`code=c&next=${encodeURIComponent(next)}`);
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toBe(`${SITE}${next}`);
    }
  });

  it("keeps a query string and fragment on the target", async () => {
    const res = await callback(`code=c&next=${encodeURIComponent("/checkout?x=1#y")}`);
    expect(res.headers.get("location")).toBe(`${SITE}/checkout?x=1#y`);
  });

  it("refuses off-site targets, including tab/newline tricks (SEC-12)", async () => {
    for (const next of [
      "/%09/evil.example",
      "/%0A/evil.example",
      "/%0D/evil.example",
      "//evil.example",
      "/%5Cevil.example",
      "/.//evil.example",
      "https://evil.example",
      "javascript:alert(1)",
    ]) {
      const res = await callback(`code=c&next=${next}`);
      expect(new URL(res.headers.get("location")!).origin).toBe(SITE);
    }
    const tab = await callback("code=c&next=/%09/evil.example");
    expect(tab.headers.get("location")).toBe(`${SITE}/account`);
  });

  it("keeps the error path for a missing or failed code", async () => {
    expect((await callback("next=/account")).headers.get("location")).toBe(`${SITE}/login?error=auth`);
    H.exchange.mockResolvedValue({ data: { user: null }, error: { message: "bad code" } });
    expect((await callback("code=c")).headers.get("location")).toBe(`${SITE}/login?error=auth`);
  });
});
