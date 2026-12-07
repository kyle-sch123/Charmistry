import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Records the options getAuthBrowserClient() passes to @supabase/ssr. How the
// library merges cookieOptions with its defaults is covered in server.test.ts
// (both clients share that code path).
const H = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock("@supabase/ssr", () => ({
  createBrowserClient: (...args: unknown[]) => {
    H.calls.push(args);
    return {};
  },
}));

import { getAuthBrowserClient } from "@/lib/auth/client";

function optionsPassed(): unknown {
  getAuthBrowserClient();
  return H.calls.at(-1)?.[2];
}

beforeEach(() => {
  H.calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getAuthBrowserClient cookie options (SEC-04)", () => {
  it("marks cookies Secure on an https page", () => {
    vi.stubGlobal("window", { location: { protocol: "https:" } });
    expect(optionsPassed()).toEqual({ cookieOptions: { secure: true } });
  });

  it("passes no options at all on an http page, exactly as before", () => {
    vi.stubGlobal("window", { location: { protocol: "http:" } });
    expect(optionsPassed()).toBeUndefined();
  });

  it("passes no options when there is no window to read", () => {
    expect(typeof window).toBe("undefined");
    expect(optionsPassed()).toBeUndefined();
  });
});
