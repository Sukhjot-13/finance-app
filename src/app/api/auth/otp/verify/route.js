// src/app/api/auth/otp/verify/route.js
import { randomUUID } from "crypto";
import bcrypt from "bcryptjs";
import User from "@/models/user.model";
import { sendError, sendSuccess } from "@/lib/server-utils";
import {
  generateAccessToken,
  generateRefreshToken,
  purgeExpiredRefreshTokens,
  hashToken,
} from "@/lib/auth";
import { cookies } from "next/headers";
import dbConnect from "@/lib/mongodb";
import { recordHitAndCount, resetKey, getClientIp } from "@/lib/rate-limit";
import { logServerError, withManagerLogs } from "@/lib/manager/server";

// Brute-force protection, backed by MongoDB so it is shared across
// instances and survives restarts. 5 failed attempts per email inside a
// sliding 15-minute window locks that email out for the remainder of it.
// Additionally, 25 failed attempts per IP prevents distributed spraying.
const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_MAX_ATTEMPTS = 5;
const VERIFY_IP_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_IP_MAX_ATTEMPTS = 25;

// bcrypt hash of a throwaway string. Compared against when no real OTP
// exists so the endpoint's timing is identical either way.
const DUMMY_HASH =
  "$2b$10$k01Lo54J/UL7JlMkAOoXv.rmp/VE03sYCLi0rKBHa7.KQT.duddqa";

/**
 * Finds a user by email. New accounts are always stored lowercased; the
 * exact-match fallback keeps legacy mixed-case signups reachable.
 */
async function findUserByEmail(email) {
  const normalized = email.trim().toLowerCase();
  let user = await User.findOne({ email: normalized });
  if (!user && email !== normalized) {
    user = await User.findOne({ email });
  }
  return user;
}

async function handlePOST(req) {
  // Parse inside try: a malformed body must be a controlled 400, never an
  // unhandled throw that surfaces as a framework 500.
  let email;
  let otp;
  let remember;
  try {
    ({ email, otp, remember } = await req.json());
  } catch {
    return sendError("Invalid request body.", 400);
  }

  if (!email || !otp) {
    return sendError("Email and OTP are required.", 400);
  }

  try {
    await dbConnect();

    const attemptKey = `otp-verify:${String(email).trim().toLowerCase()}`;
    const ipKey = `otp-verify-ip:${getClientIp(req)}`;
    // Record-then-count (atomic against bursts): the attempt is already
    // recorded before the lockout decision, so no extra recordHit is needed
    // on the failure path below.
    const [emailRes, ipRes] = await Promise.all([
      recordHitAndCount(attemptKey, VERIFY_WINDOW_MS, VERIFY_MAX_ATTEMPTS),
      recordHitAndCount(ipKey, VERIFY_IP_WINDOW_MS, VERIFY_IP_MAX_ATTEMPTS),
    ]);

    // Reject cheaply while locked out — identical message as any other
    // failure so attackers learn nothing extra.
    if (!emailRes.allowed || !ipRes.allowed) {
      return sendError(
        "Too many failed attempts. Please try again later.",
        429
      );
    }

    const user = await findUserByEmail(email);

    // One uniform failure message for "no pending OTP", "expired", and
    // "wrong code" — differences would let callers probe which emails exist.
    let failureMessage = null;
    let compareTarget = user && user.otp ? user.otp : DUMMY_HASH;

    if (!user || !user.otp || !user.otpExpires) {
      failureMessage = "Invalid or expired code. Please request a new one.";
    } else if (new Date() > user.otpExpires) {
      failureMessage = "Invalid or expired code. Please request a new one.";
    }

    // Always run a bcrypt comparison — against a dummy hash when no real
    // OTP exists — so response timing can't reveal which emails have a
    // pending login code.
    const isMatch = await bcrypt.compare(String(otp), compareTarget);
    if (!failureMessage && !isMatch) {
      failureMessage = "Invalid or expired code. Please request a new one.";
    }

    if (failureMessage) {
      // Already recorded by recordHitAndCount above — just return.
      return sendError(failureMessage, 400);
    }

    // Success — clear OTP fields and BOTH failure histories (email AND IP:
    // without the IP reset, users behind shared NAT/CGNAT would inherit
    // strangers' failures and keep 429ing after a correct OTP).
    user.otp = undefined;
    user.otpExpires = undefined;
    resetKey(attemptKey).catch(() => {});
    resetKey(ipKey).catch(() => {});

    // Generate tokens ("Remember this device" defaults to 30 days;
    // explicitly unchecking uses a 15-day refresh window like ResumeBuilder).
    const rememberMe = remember !== false;
    const refreshExpiresIn = rememberMe ? "30d" : "15d";
    const refreshMaxAgeSeconds = rememberMe ? 30 * 24 * 60 * 60 : 15 * 24 * 60 * 60;
    const accessToken = generateAccessToken(user._id);
    const refreshToken = generateRefreshToken(user._id, refreshExpiresIn);

    // Store the HASHED refresh token in the database (a DB leak must not
    // expose live session tokens).
    user.refreshTokens.push({ token: hashToken(refreshToken) });
    await user.save();

    // TTL indexes don't work on subdocument arrays — prune stale sessions
    await purgeExpiredRefreshTokens(user._id);

    // Check-on-login recurring engine: materialize due occurrences into
    // Transactions. Best-effort — a failure here must never block login.
    try {
      const { materializeDueRules } = await import("@/lib/recurring");
      await materializeDueRules(user._id);
    } catch (error) {
      console.error("Recurring materialization on login failed:", error.message);
      logServerError("Recurring materialization on login failed", error, { route: "POST /api/auth/otp/verify" });
    }

    // Set cookies. sameSite "lax" (not "strict"): strict cookies are NOT
    // sent on top-level navigations from other sites, so following an
    // external link to the app looked like a logged-out visit and bounced
    // users to /login. Lax still withholds cookies from cross-site POSTs,
    // so CSRF protection for mutating endpoints is unaffected.
    const cookieStore = await cookies();
    cookieStore.set("accessToken", accessToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      maxAge: 15 * 60, // 15 minutes
      path: "/",
      sameSite: "lax",
    });

    cookieStore.set("refreshToken", refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      maxAge: refreshMaxAgeSeconds,
      path: "/",
      sameSite: "lax",
    });

    // New = no name AND onboarding never completed (skip counts as done),
    // so "Skip for now" users go straight to the dashboard on later logins.
    const isNewUser = !user.accountName && !user.onboarded;

    return sendSuccess({
      message: "Login successful.",
      isNewUser,
      user: {
        id: user._id,
        email: user.email,
        accountName: user.accountName,
      },
    });
  } catch (error) {
    // Message + request id only. This handler sees OTP-related failures and
    // the raw object can carry request payload material in SDK errors.
    console.error(
      `OTP verify failed [requestId=${randomUUID()}]:`,
      typeof error?.message === "string" ? error.message : "unknown error"
    );
    logServerError("OTP verify failed", error, { route: "POST /api/auth/otp/verify" });
    return sendError("An internal server error occurred.", 500);
  }
}

// Every verb below is wrapped so the request gets a trace-scoped child
// logger, a completion entry with the status it actually produced, and a
// flush scheduled with `after()` once the response completes.
export const POST = withManagerLogs(handlePOST);
