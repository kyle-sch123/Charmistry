import { describe, expect, it } from "vitest";
import { isUnsafeTrackingUrl, trackingHref } from "@/lib/tracking-url";

describe("isUnsafeTrackingUrl (admin input, SEC-22)", () => {
  it.each([
    "javascript:alert(1)",
    "  JavaScript:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
  ])("refuses %j", (value) => {
    expect(isUnsafeTrackingUrl(value)).toBe(true);
  });

  it.each([
    "https://www.thecourierguy.co.za/track?waybill=ABC123",
    "http://tracking.example.co.za/123",
    "www.courier.co.za/track?x=1",
    "TCG123456789",
    "123456",
  ])("keeps %j as typed", (value) => {
    expect(isUnsafeTrackingUrl(value)).toBe(false);
  });
});

describe("trackingHref (customer order page, SEC-22)", () => {
  it("renders http(s) links", () => {
    expect(trackingHref("https://track.example.co.za/x?y=1")).toBe(
      "https://track.example.co.za/x?y=1",
    );
    expect(trackingHref("  http://track.example.co.za  ")).toBe("http://track.example.co.za/");
  });

  it("upgrades a bare hostname to https", () => {
    expect(trackingHref("www.courier.co.za/track?x=1")).toBe(
      "https://www.courier.co.za/track?x=1",
    );
    expect(trackingHref("courier.co.za")).toBe("https://courier.co.za/");
  });

  it.each([
    null,
    undefined,
    "",
    "   ",
    "123456",
    "TCG123456789",
    "free text with spaces",
    "javascript:alert(1)",
    "data:text/html,hi",
    "mailto:someone@example.com",
    "ftp://files.example.com/x",
    "//evil.example.com",
    "localhost:3000",
  ])("renders no link for %j", (value) => {
    expect(trackingHref(value)).toBeNull();
  });
});
