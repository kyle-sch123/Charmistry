/**
 * Email link verification via token_hash — the landing for the customised
 * Magic Link template ({{ .SiteURL }}/auth/confirm?token_hash=...&type=email).
 *
 * Unlike the PKCE ?code path in /auth/callback, a token_hash verifies in any
 * browser, so this works when the email is opened on a different device from
 * the one that requested it.
 */

import { NextResponse } from "next/server";
import type { EmailOtpType } from "@supabase/supabase-js";
import { createAuthServerClient } from "@/lib/auth/server";
import { ensureProfileAndClaimOrders } from "@/lib/account";
import { sanitizeNextPath } from "@/lib/auth/redirect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Every type a Supabase email link can carry (signup, invite, magic link,
// recovery, email change, and the generic `email`), so no template the
// dashboard might use stops working. Anything else is not handed to
// verifyOtp; it takes the same error redirect as a failed verification.
const EMAIL_OTP_TYPES = [
  "signup",
  "invite",
  "magiclink",
  "recovery",
  "email_change",
  "email",
] as const satisfies readonly EmailOtpType[];

function isEmailOtpType(
  value: string | null,
): value is (typeof EMAIL_OTP_TYPES)[number] {
  return (
    value !== null && (EMAIL_OTP_TYPES as readonly string[]).includes(value)
  );
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const tokenHash = url.searchParams.get("token_hash");
  const rawType = url.searchParams.get("type");
  const type = isEmailOtpType(rawType) ? rawType : null;
  const next = sanitizeNextPath(url.searchParams.get("next"));

  if (tokenHash && rawType !== null && !type) {
    console.error(
      "[auth/confirm] unsupported type:",
      JSON.stringify(rawType.slice(0, 32)),
    );
  }

  if (tokenHash && type) {
    const supabase = await createAuthServerClient();
    const { data, error } = await supabase.auth.verifyOtp({
      type,
      token_hash: tokenHash,
    });
    if (!error && data.user) {
      await ensureProfileAndClaimOrders(data.user);
      return NextResponse.redirect(new URL(next, url.origin));
    }
    console.error("[auth/confirm] verifyOtp failed:", error?.message);
  }

  return NextResponse.redirect(new URL("/login?error=auth", url.origin));
}
