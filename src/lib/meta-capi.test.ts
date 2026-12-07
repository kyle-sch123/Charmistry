import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackMetaPurchase } from "./meta-capi";

const customer = { email: "Thandi@Example.com", first_name: "Thandi", city: "Cape Town", country: "ZA" };
const purchase = {
  eventId: "c1111111-1111-4111-8111-111111111111",
  eventTime: 1764000000,
  value: 600,
  currency: "ZAR",
  contents: [{ id: "p1", quantity: 1, item_price: 600 }],
  contentIds: ["p1"],
  numItems: 1,
  orderId: "c1111111-1111-4111-8111-111111111111",
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_FB_PIXEL_ID", "123456");
  vi.stubEnv("META_CAPI_ACCESS_TOKEN", "token");
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function sentUserData(): Record<string, unknown> {
  const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
  return JSON.parse(init.body as string).data[0].user_data;
}

describe("trackMetaPurchase", () => {
  it("sends hashed PII only when there is no browser context", async () => {
    await trackMetaPurchase(customer, purchase);
    const ud = sentUserData();
    expect(Array.isArray(ud.em)).toBe(true);
    expect(ud).not.toHaveProperty("fbp");
    expect(ud).not.toHaveProperty("client_ip_address");
  });

  it("adds the browser ids unhashed, and never an IP address", async () => {
    await trackMetaPurchase(customer, purchase, {
      fbp: "fb.1.1732000000000.123",
      fbc: "fb.1.1732000000000.IwAR0AbC",
      clientUserAgent: "Mozilla/5.0",
    });
    const ud = sentUserData();
    expect(ud.fbp).toBe("fb.1.1732000000000.123");
    expect(ud.fbc).toBe("fb.1.1732000000000.IwAR0AbC");
    expect(ud.client_user_agent).toBe("Mozilla/5.0");
    expect(ud).not.toHaveProperty("client_ip_address");
  });
});

describe("trackMetaPurchase: the access token never reaches an error message (SEC-22)", () => {
  // Characters URL-encoding changes, so both spellings of the token are checked.
  const TOKEN = "EAAB/secret+token=";

  beforeEach(() => vi.stubEnv("META_CAPI_ACCESS_TOKEN", TOKEN));

  async function failure(): Promise<Error> {
    const err = await trackMetaPurchase(customer, purchase).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    return err as Error;
  }

  it("still sends the token the documented way, as the access_token query parameter", async () => {
    await trackMetaPurchase(customer, purchase);
    const url = new URL((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(`${url.origin}${url.pathname}`).toBe("https://graph.facebook.com/v21.0/123456/events");
    expect(url.searchParams.get("access_token")).toBe(TOKEN);
  });

  it("redacts the token when the request fails and the error quotes the URL", async () => {
    fetchMock.mockImplementationOnce(async (url: string) => {
      throw Object.assign(new TypeError(`fetch failed: ${url}`), {
        cause: new Error(`connect ECONNREFUSED ${url}`),
      });
    });

    const err = await failure();

    expect(err.message).toContain("Meta CAPI Purchase request failed: TypeError: fetch failed");
    expect(err.message).toContain("[redacted]");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain(encodeURIComponent(TOKEN));
    // The original error (whose cause also quotes the URL) isn't carried along.
    expect(err).not.toHaveProperty("cause");
  });

  it("redacts the token from a non-2xx answer that echoes it back", async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(`{"error":{"message":"Malformed access token ${TOKEN} (${encodeURIComponent(TOKEN)})"}}`, {
          status: 400,
          statusText: "Bad Request",
        }),
    );

    const err = await failure();

    expect(err.message).toContain("Meta CAPI Purchase failed: 400 Bad Request");
    expect(err.message).toContain("Malformed access token [redacted]");
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain(encodeURIComponent(TOKEN));
  });
});
