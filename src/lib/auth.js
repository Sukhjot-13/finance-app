// FILE: finance-app/src/lib/auth.js
import jwt from "jsonwebtoken";
import { randomUUID, createHash } from "crypto";
import { cookies } from "next/headers";
import { jwtVerify } from "jose";

// Secrets are read lazily (per call, never at import time) so that
// `next build` — which imports every route — succeeds without env vars
// configured. Any actual auth operation without secrets throws the same
// clear error the old import-time check produced.
function getAccessSecret() {
  const secret = process.env.ACCESS_TOKEN_SECRET;
  if (!secret) {
    throw new Error("Missing JWT secret environment variables.");
  }
  warnAboutWeakSecrets();
  return secret;
}

function getRefreshSecret() {
  const secret = process.env.REFRESH_TOKEN_SECRET;
  if (!secret) {
    throw new Error("Missing JWT secret environment variables.");
  }
  warnAboutWeakSecrets();
  return secret;
}

let secretsWarned = false;

// Fail-fast is not enough: weak or reused secrets silently collapse
// security. Warn loudly in every environment so misconfiguration is seen.
function warnAboutWeakSecrets() {
  if (secretsWarned) return;
  secretsWarned = true;
  const access = process.env.ACCESS_TOKEN_SECRET;
  const refresh = process.env.REFRESH_TOKEN_SECRET;
  if (!access || !refresh) return;
  if (access.length < 32 || refresh.length < 32) {
    console.warn(
      "auth: JWT secret shorter than 32 chars — generate with `openssl rand -base64 32`."
    );
  }
  if (access === refresh) {
    console.warn(
      "auth: ACCESS_TOKEN_SECRET and REFRESH_TOKEN_SECRET are identical — token-domain separation is lost. Use distinct secrets."
    );
  }
}

// Must match the JWT expiresIn for refresh tokens below
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// How long a rotated-away refresh token still authenticates. This absorbs
// multi-tab races and browsers that apply Set-Cookie from fetch responses
// late (e.g. Safari under ITP), so rotation never logs people out. After
// the grace window a presented rotated token is treated as token theft.
export const REFRESH_ROTATION_GRACE_MS = 5 * 60 * 1000;

/**
 * Refresh tokens are stored in MongoDB as SHA-256 hashes — a database leak
 * must not expose usable session tokens. Legacy plaintext entries are still
 * accepted on lookups until they expire naturally.
 */
export const hashToken = (token) =>
  createHash("sha256").update(token).digest("hex");

export const generateAccessToken = (userId) => {
  return jwt.sign({ userId }, getAccessSecret(), { expiresIn: "15m" });
};

export const generateRefreshToken = (userId, expiresIn = "30d") => {
  return jwt.sign({ userId, jti: randomUUID() }, getRefreshSecret(), {
    expiresIn,
  });
};

/**
 * Verifies a JWT token.
 * @param {string} token - The JWT token to verify.
 * @param {string} secret - The secret key to use for verification.
 * @returns {object | null} - The decoded payload or null if invalid.
 */
export function verifyToken(token, secret) {
  try {
    return jwt.verify(token, secret);
  } catch (error) {
    console.error("Token verification failed:", error.message);
    return null;
  }
}

/**
 * A lightweight verifier for the Edge runtime (Middleware).
 * Renamed back to verifyAuth for consistency.
 * It only checks the access token signature and does NOT touch the database.
 */
export const verifyAuth = async () => {
  const cookieStore = await cookies();
  const token = cookieStore.get("accessToken")?.value;

  if (!token) return { user: null };

  try {
    const accessTokenSecret = new TextEncoder().encode(getAccessSecret());
    const { payload } = await jwtVerify(token, accessTokenSecret);
    return { user: { _id: payload.userId } };
  } catch (err) {
    return { user: null };
  }
};

/**
 * A secure verifier for API Routes (Node.js runtime).
 * It checks the access token AND verifies the refresh token exists in the database.
 *
 * Returns { user } on success, or { user: null, error, status } where status
 * distinguishes definitive auth failures (401) from infrastructure trouble
 * (503) — so callers never turn a transient DB outage into a forced logout.
 */
export const verifySession = async () => {
  const User = (await import("@/models/user.model")).default;
  const dbConnect = (await import("./mongodb")).default;

  const cookieStore = await cookies();
  const accessToken = cookieStore.get("accessToken")?.value;
  const refreshToken = cookieStore.get("refreshToken")?.value;

  if (!accessToken || !refreshToken) {
    return { user: null, error: "Missing tokens", status: 401 };
  }

  // Signature/expiry problems are definitive auth failures.
  let decoded;
  try {
    decoded = jwt.verify(accessToken, getAccessSecret());
  } catch {
    return { user: null, error: "Invalid or expired access token", status: 401 };
  }

  try {
    await dbConnect();

    const hashedRefresh = hashToken(refreshToken);
    // NOTE: rotated entries are deliberately still accepted here. The
    // presented ACCESS token (15-minute expiry) bounds the exposure window,
    // and rejecting past-grace rotated tokens at this layer would turn
    // legitimate idle tabs into false "theft" detections (the refresh
    // endpoint revokes ALL sessions on past-grace reuse). Rotation hygiene
    // is enforced by the refresh endpoint + purgeExpiredRefreshTokens.
    const userFromDb = await User.findOne({
      _id: decoded.userId,
      // Match the hash; legacy plaintext entries still work until they
      // expire or get rotated.
      $or: [
        { "refreshTokens.token": hashedRefresh },
        { "refreshTokens.token": refreshToken },
      ],
    });

    if (!userFromDb) {
      return {
        user: null,
        error: "Session invalid. Refresh token not found in DB.",
        status: 401,
      };
    }

    return { user: { _id: decoded.userId } };
  } catch (error) {
    // DB unreachable / timed out etc. — retryable, not an auth failure.
    console.error("verifySession transient error:", error.message);
    return { user: null, error: "Service temporarily unavailable", status: 503 };
  }
};

/**
 * MongoDB TTL indexes do not work on subdocument arrays, so expired refresh
 * tokens would otherwise live forever. Call this on login and on refresh to
 * pull:
 *  - tokens older than the full TTL, and
 *  - rotated-away tokens past the short rotation-grace window.
 *
 * Additionally caps stored sessions at MAX_SESSIONS_PER_USER (oldest first):
 * without a cap, long-lived users accumulate sessions forever and lost or
 * stolen devices never age out.
 */
export const MAX_SESSIONS_PER_USER = 20;
export const purgeExpiredRefreshTokens = async (userId) => {
  const User = (await import("@/models/user.model")).default;
  const ttlCutoff = new Date(Date.now() - REFRESH_TOKEN_TTL_MS);
  const graceCutoff = new Date(Date.now() - REFRESH_ROTATION_GRACE_MS);
  await User.updateOne(
    { _id: userId },
    {
      $pull: {
        refreshTokens: {
          $or: [
            { createdAt: { $lt: ttlCutoff } },
            { rotatedAt: { $exists: true, $ne: null, $lt: graceCutoff } },
          ],
        },
      },
    }
  );
  // Session cap: drop the oldest sessions beyond the cap. Read-then-pull is
  // racy under concurrent logins, but the worst case is one extra session
  // until the next purge — never a security hole, only mild bloat.
  const user = await User.findOne({ _id: userId }, { refreshTokens: 1 });
  const tokens = user?.refreshTokens;
  if (Array.isArray(tokens) && tokens.length > MAX_SESSIONS_PER_USER) {
    const excess = [...tokens]
      .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .slice(0, tokens.length - MAX_SESSIONS_PER_USER)
      .map((t) => t.token);
    if (excess.length > 0) {
      await User.updateOne(
        { _id: userId },
        { $pull: { refreshTokens: { token: { $in: excess } } } }
      );
    }
  }
};
