import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  env: null as Record<string, unknown> | null,
}));

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!H.env) throw new Error("not running on Workers");
    return { env: H.env };
  },
}));

import {
  clientIp,
  isRateLimited,
  rateLimitKeyForIp,
  rateLimitedResponse,
} from "@/lib/rate-limit";

function req(ip?: string) {
  return new Request("https://charmistry.co.za/api/checkout", {
    method: "POST",
    headers: ip === undefined ? {} : { "cf-connecting-ip": ip },
  });
}

function binding(result: { success: boolean } | Error) {
  return {
    limit: vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    }),
  };
}

beforeEach(() => {
  H.env = null;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("clientIp", () => {
  it("reads the address Cloudflare reported", () => {
    expect(clientIp(req(" 196.25.1.2 "))).toBe("196.25.1.2");
  });

  it("is null without one (local dev, tests)", () => {
    expect(clientIp(req())).toBeNull();
    expect(clientIp(req("  "))).toBeNull();
  });
});

describe("rateLimitKeyForIp", () => {
  it("keeps IPv4 addresses whole", () => {
    expect(rateLimitKeyForIp("196.25.1.2")).toBe("196.25.1.2");
  });

  it("groups IPv6 by /64, however the address is written", () => {
    const full = rateLimitKeyForIp("2001:0db8:85a3:0000:0000:8a2e:0370:7334");
    expect(full).toBe("2001:db8:85a3:0::/64");
    expect(rateLimitKeyForIp("2001:db8:85a3::8a2e:370:7334")).toBe(full);
    expect(rateLimitKeyForIp("2001:DB8:85A3:0:ffff:1:2:3")).toBe(full);
    expect(rateLimitKeyForIp("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(rateLimitKeyForIp("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitKeyForIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("uses anything unparseable verbatim", () => {
    expect(rateLimitKeyForIp("::ffff:196.25.1.2")).toBe("::ffff:196.25.1.2");
    expect(rateLimitKeyForIp("1::2::3")).toBe("1::2::3");
    expect(rateLimitKeyForIp("zz:1:2:3:4:5:6:7")).toBe("zz:1:2:3:4:5:6:7");
    expect(rateLimitKeyForIp("1:2:3")).toBe("1:2:3");
  });
});

describe("isRateLimited", () => {
  it("allows everything outside the Workers runtime", async () => {
    expect(await isRateLimited("RL_CHECKOUT", req("196.25.1.2"))).toBe(false);
  });

  it("allows when the binding isn't configured", async () => {
    H.env = { RL_SUBSCRIBE: binding({ success: false }) };
    expect(await isRateLimited("RL_CHECKOUT", req("196.25.1.2"))).toBe(false);
  });

  it("allows, without counting, when there is no client IP", async () => {
    const rl = binding({ success: false });
    H.env = { RL_CHECKOUT: rl };
    expect(await isRateLimited("RL_CHECKOUT", req())).toBe(false);
    expect(rl.limit).not.toHaveBeenCalled();
  });

  it("limits only when the binding says the client is over", async () => {
    const over = binding({ success: false });
    H.env = { RL_CHECKOUT: over };
    expect(await isRateLimited("RL_CHECKOUT", req("2001:db8::1"))).toBe(true);
    expect(over.limit).toHaveBeenCalledWith({ key: "2001:db8:0:0::/64" });

    H.env = { RL_CHECKOUT: binding({ success: true }) };
    expect(await isRateLimited("RL_CHECKOUT", req("196.25.1.2"))).toBe(false);
  });

  it("allows when the binding fails", async () => {
    H.env = { RL_CHECKOUT: binding(new Error("binding down")) };
    expect(await isRateLimited("RL_CHECKOUT", req("196.25.1.2"))).toBe(false);
  });
});

describe("rateLimitedResponse", () => {
  it("is a 429 asking the client to wait a minute", async () => {
    const res = rateLimitedResponse();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
  });
});
