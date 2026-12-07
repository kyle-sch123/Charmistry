import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildPaymentRequest,
  itnMerchantMismatch,
  parseItnBody,
  payfastSignature,
  verifyItnSignature,
  verifyItnSignatureAllFields,
  verifyItnSignatureFromRawBody,
} from "@/lib/payfast";

describe("payfastSignature", () => {
  it("is a deterministic 32-char lowercase md5 hex", () => {
    const data = { merchant_id: "10000100", amount: "100.00" };
    const sig = payfastSignature(data, null);
    expect(sig).toMatch(/^[0-9a-f]{32}$/);
    expect(payfastSignature(data, null)).toBe(sig);
  });

  it("skips the signature field and empty values", () => {
    const withEmpties = payfastSignature(
      { merchant_id: "10000100", cell_number: "", signature: "ignore-me" },
      null,
    );
    const without = payfastSignature({ merchant_id: "10000100" }, null);
    expect(withEmpties).toBe(without);
  });

  it("changes when a passphrase is applied", () => {
    const data = { merchant_id: "10000100", amount: "100.00" };
    expect(payfastSignature(data, "s3cr3t")).not.toBe(payfastSignature(data, null));
  });

  it("url-encodes spaces as '+' (PHP urlencode semantics)", () => {
    // Independent known-answer check: the documented payload is `item_name=A+B`.
    const expected = crypto.createHash("md5").update("item_name=A+B").digest("hex");
    expect(payfastSignature({ item_name: "A B" }, null)).toBe(expected);
  });

  it("appends the encoded passphrase to the payload", () => {
    const expected = crypto
      .createHash("md5")
      .update("merchant_id=10000100&passphrase=pass+phrase")
      .digest("hex");
    expect(payfastSignature({ merchant_id: "10000100" }, "pass phrase")).toBe(expected);
  });
});

describe("parseItnBody", () => {
  it("splits fields from the signature", () => {
    const { fields, signature } = parseItnBody(
      "m_payment_id=abc&amount_gross=100.00&signature=deadbeef",
    );
    expect(signature).toBe("deadbeef");
    expect(fields).toEqual({ m_payment_id: "abc", amount_gross: "100.00" });
    expect(fields).not.toHaveProperty("signature");
  });

  it("returns an empty signature when absent", () => {
    expect(parseItnBody("m_payment_id=abc").signature).toBe("");
  });
});

describe("buildPaymentRequest", () => {
  const baseInput = {
    orderId: "order-1",
    amountZar: 199.5,
    email: "buyer@example.com",
    firstName: "Bob",
    lastName: "Smith",
    itemName: "Silver charm",
    returnUrl: "https://shop.test/return",
    cancelUrl: "https://shop.test/cancel",
    notifyUrl: "https://shop.test/notify",
  };

  beforeEach(() => {
    process.env.PAYFAST_MERCHANT_ID = "10000100";
    process.env.PAYFAST_MERCHANT_KEY = "46f0cd694581a";
    process.env.PAYFAST_SANDBOX = "true";
    delete process.env.PAYFAST_PASSPHRASE;
  });

  afterEach(() => {
    delete process.env.PAYFAST_MERCHANT_ID;
    delete process.env.PAYFAST_MERCHANT_KEY;
    delete process.env.PAYFAST_SANDBOX;
  });

  it("targets the sandbox process URL and includes a signature", () => {
    const { paymentUrl, formData } = buildPaymentRequest(baseInput);
    expect(paymentUrl).toBe("https://sandbox.payfast.co.za/eng/process");
    expect(formData.signature).toMatch(/^[0-9a-f]{32}$/);
  });

  it("formats the amount to two decimals", () => {
    expect(buildPaymentRequest(baseInput).formData.amount).toBe("199.50");
  });

  it("drops an absent optional phone number", () => {
    expect(buildPaymentRequest(baseInput).formData).not.toHaveProperty("cell_number");
  });

  it("truncates item_name to PayFast's 100-char limit", () => {
    const { formData } = buildPaymentRequest({ ...baseInput, itemName: "x".repeat(150) });
    expect(formData.item_name).toHaveLength(100);
  });
});

describe("verifyItnSignature", () => {
  const fields = { m_payment_id: "abc", amount_gross: "100.00" };

  beforeEach(() => {
    process.env.PAYFAST_MERCHANT_ID = "10000100";
    process.env.PAYFAST_MERCHANT_KEY = "46f0cd694581a";
    process.env.PAYFAST_PASSPHRASE = "test-passphrase";
  });

  afterEach(() => {
    delete process.env.PAYFAST_MERCHANT_ID;
    delete process.env.PAYFAST_MERCHANT_KEY;
    delete process.env.PAYFAST_PASSPHRASE;
  });

  it("accepts a signature generated with the configured passphrase", () => {
    const good = payfastSignature(fields, "test-passphrase");
    expect(verifyItnSignature(fields, good)).toBe(true);
  });

  it("rejects a forged signature", () => {
    expect(verifyItnSignature(fields, "0".repeat(32))).toBe(false);
  });
});

describe("itnMerchantMismatch (SEC-03)", () => {
  beforeEach(() => {
    process.env.PAYFAST_MERCHANT_ID = "10000100";
    process.env.PAYFAST_MERCHANT_KEY = "46f0cd694581a";
  });

  afterEach(() => {
    delete process.env.PAYFAST_MERCHANT_ID;
    delete process.env.PAYFAST_MERCHANT_KEY;
  });

  it("accepts an ITN for our merchant id, ignoring surrounding spaces", () => {
    expect(itnMerchantMismatch({ merchant_id: "10000100" })).toBe(false);
    expect(itnMerchantMismatch({ merchant_id: " 10000100 " })).toBe(false);
  });

  it("flags an ITN for another merchant", () => {
    expect(itnMerchantMismatch({ merchant_id: "10000999" })).toBe(true);
  });

  it("does not flag an ITN without a merchant id (fail-safe)", () => {
    expect(itnMerchantMismatch({ m_payment_id: "abc" })).toBe(false);
    expect(itnMerchantMismatch({ merchant_id: "" })).toBe(false);
  });
});

describe("ITN signature candidates (SEC-03, logged only)", () => {
  // Shaped like a real ITN: PayFast posts every field, blanks included, in a
  // fixed order, with the signature last.
  const before =
    "m_payment_id=abc&pf_payment_id=1089250&payment_status=COMPLETE" +
    "&item_name=Silver+charm+%28gold%29&item_description=&amount_gross=100.00" +
    "&name_first=Thandi&email_address=thandi%40example.com&merchant_id=10000100";
  const md5 = (s: string) => crypto.createHash("md5").update(s).digest("hex");

  beforeEach(() => {
    process.env.PAYFAST_MERCHANT_ID = "10000100";
    process.env.PAYFAST_MERCHANT_KEY = "46f0cd694581a";
    process.env.PAYFAST_PASSPHRASE = "test passphrase";
  });

  afterEach(() => {
    delete process.env.PAYFAST_MERCHANT_ID;
    delete process.env.PAYFAST_MERCHANT_KEY;
    delete process.env.PAYFAST_PASSPHRASE;
  });

  it("raw body: accepts PayFast's signature over the body as posted", () => {
    const sig = md5(`${before}&passphrase=test+passphrase`);
    expect(verifyItnSignatureFromRawBody(`${before}&signature=${sig}`)).toBe(true);
    expect(verifyItnSignatureFromRawBody(`${before}&signature=${sig.toUpperCase()}`)).toBe(true);
  });

  it("raw body: rejects a tampered body, a wrong or malformed signature, or none", () => {
    const sig = md5(`${before}&passphrase=test+passphrase`);
    const tampered = before.replace("amount_gross=100.00", "amount_gross=1.00");
    expect(verifyItnSignatureFromRawBody(`${tampered}&signature=${sig}`)).toBe(false);
    expect(verifyItnSignatureFromRawBody(`${before}&signature=${"0".repeat(32)}`)).toBe(false);
    expect(verifyItnSignatureFromRawBody(`${before}&signature=not-a-hash`)).toBe(false);
    expect(verifyItnSignatureFromRawBody(before)).toBe(false);
  });

  it("raw body: signs without a passphrase when none is configured", () => {
    delete process.env.PAYFAST_PASSPHRASE;
    expect(verifyItnSignatureFromRawBody(`${before}&signature=${md5(before)}`)).toBe(true);
  });

  it("all fields: matches the raw-body signature, blank fields included", () => {
    const sig = md5(`${before}&passphrase=test+passphrase`);
    const { fields, signature } = parseItnBody(`${before}&signature=${sig}`);
    expect(verifyItnSignatureAllFields(fields, signature)).toBe(true);
    expect(verifyItnSignatureAllFields({ ...fields, amount_gross: "1.00" }, signature)).toBe(false);
    expect(verifyItnSignatureAllFields(fields, "nope")).toBe(false);
  });

  it("leaves the enforced check and the payment-request signature unchanged", () => {
    // The original check skips blank fields, so it does not match this ITN's
    // signature: exactly why the candidates are logged before any switch.
    const sig = md5(`${before}&passphrase=test+passphrase`);
    const { fields } = parseItnBody(`${before}&signature=${sig}`);
    expect(verifyItnSignature(fields, sig)).toBe(false);
    expect(verifyItnSignature(fields, payfastSignature(fields, "test passphrase"))).toBe(true);
    // Trimming still applies to the payment request, as before.
    expect(payfastSignature({ item_name: " A B " }, null)).toBe(md5("item_name=A+B"));
  });
});
