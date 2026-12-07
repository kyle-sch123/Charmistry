/**
 * Instagram feed, Graph API route (security audit SEC-22): the access token
 * still travels in the request URL, as Instagram documents, but a failed fetch
 * must never put it in the logs, and a failure still just means "no posts".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getInstagramPosts } from "./instagram";

// Long-lived Instagram tokens are URL-safe, so the raw token is what the URL carries.
const TOKEN = "IGQWRsecret_Token-123";

beforeEach(() => {
  vi.stubEnv("INSTAGRAM_FEED_URL", "");
  vi.stubEnv("INSTAGRAM_ACCESS_TOKEN", TOKEN);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("getInstagramPosts (Graph API token)", () => {
  it("still asks graph.instagram.com with the token as access_token, and maps the posts", async () => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "1", media_type: "IMAGE", media_url: "https://cdn.example/1.jpg", permalink: "https://www.instagram.com/p/1/" },
            ],
          }),
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const posts = await getInstagramPosts();

    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.host).toBe("graph.instagram.com");
    expect(url.searchParams.get("access_token")).toBe(TOKEN);
    expect(posts).toEqual([
      { id: "1", image: "https://cdn.example/1.jpg", permalink: "https://www.instagram.com/p/1/", caption: undefined },
    ]);
  });

  it("logs a failed fetch without the token and returns no posts", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        throw Object.assign(new TypeError(`fetch failed: ${url}`), {
          cause: new Error(`getaddrinfo ENOTFOUND ${url}`),
        });
      }),
    );

    expect(await getInstagramPosts()).toEqual([]);

    expect(error).toHaveBeenCalledTimes(1);
    const args = error.mock.calls[0];
    // Strings only: the raw error object (and its cause, which quotes the URL) is never logged.
    for (const arg of args) expect(typeof arg).toBe("string");
    const logged = args.join(" ");
    expect(logged).toContain("Instagram feed fetch failed: TypeError: fetch failed");
    expect(logged).toContain("[redacted]");
    expect(logged).not.toContain(TOKEN);
  });

  it("logs only the status of a non-OK answer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`bad token ${TOKEN}`, { status: 400 })));

    expect(await getInstagramPosts()).toEqual([]);

    expect(error.mock.calls).toEqual([["Instagram feed responded 400"]]);
  });
});
