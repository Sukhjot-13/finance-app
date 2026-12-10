// app/(auth)/login/page.js
"use client";

import { useState, useEffect, useRef, useCallback, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { PiggyBank, Mail } from "lucide-react";
import {
  OTP_LENGTH,
  otpDigits,
  isOtpComplete,
  sanitizeBoxInput,
  setOtpBox,
  clearOtpBoxBefore,
} from "@/lib/otpInput";

const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_S = 30;
const OTP_EXPIRY_MS = 10 * 60 * 1000;

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function LoginForm() {
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState(1); // 1 for email, 2 for OTP
  const [otpSentAt, setOtpSentAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [checkingSession, setCheckingSession] = useState(true);
  const [resendIn, setResendIn] = useState(0);
  const [remember, setRemember] = useState(true);
  const [attempts, setAttempts] = useState(0);
  const [lockedOut, setLockedOut] = useState(false);
  const [shake, setShake] = useState(0);
  const [magicLink, setMagicLink] = useState(false);
  const router = useRouter();
  const searchParams = useSearchParams();
  // Auto-submit (6th digit, paste, or magic link) can fire twice before React
  // flushes `loading` — a ref guard makes verification strictly single-flight
  // so a fast typist can't double-spend rate-limit quota or double-navigate.
  const verifyingRef = useRef(false);
  const magicConsumedRef = useRef(false);
  const boxRefs = useRef([]);

  const codeExpired = step === 2 && otpSentAt > 0 && now - otpSentAt > OTP_EXPIRY_MS;
  const otpComplete = isOtpComplete(otp);

  // Cooldown ticker for the resend button on step 2.
  useEffect(() => {
    if (resendIn <= 0) return undefined;
    const timer = setInterval(() => setResendIn((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(timer);
  }, [resendIn]);

  // Expiry countdown ticker (only while a code is live on step 2).
  useEffect(() => {
    if (step !== 2 || codeExpired) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(timer);
  }, [step, now, codeExpired]);

  // Reset shake trigger after animation finishes so subsequent errors re-shake.
  useEffect(() => {
    if (shake === 0) return undefined;
    const timer = setTimeout(() => setShake(0), 500);
    return () => clearTimeout(timer);
  }, [shake]);

  // A logout whose SERVER-side revoke failed (but which did clear this
  // device's cookie) stashes a warning here on its way to /login. Without it
  // the user has no idea their other devices are still signed in.
  useEffect(() => {
    try {
      const stored = window.sessionStorage.getItem("fintrack:logoutWarning");
      if (stored) {
        window.sessionStorage.removeItem("fintrack:logoutWarning");
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setWarning(stored);
      }
    } catch {
      // Storage unavailable — nothing to surface.
    }
  }, []);

  useEffect(() => {
    const checkSession = async () => {
      try {
        let res = await fetch("/api/user");
        if (!res.ok && res.status === 401) {
          const refreshRes = await fetch("/api/auth/refresh", {
            method: "POST",
          });
          if (refreshRes.ok) {
            res = await fetch("/api/user");
          }
        }
        if (res.ok) {
          router.replace("/dashboard");
          return;
        }
      } catch {
      }
      setCheckingSession(false);
    };
    checkSession();
  }, [router]);

  const handleVerifyOtp = useCallback(
    async (code) => {
      const digits = otpDigits(code);
      if (verifyingRef.current || digits.length !== OTP_LENGTH) return;
      verifyingRef.current = true;
      setLoading(true);
      setError("");
      try {
        const res = await fetch("/api/auth/otp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, otp: digits, remember }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          // replace (not push): post-auth Back must not return to the OTP screen.
          if (data.isNewUser) {
            router.replace("/welcome");
          } else {
            router.replace("/dashboard");
          }
          return;
        }

        const msg = data.error || data.message || "Invalid or expired code.";
        if (res.status === 429) {
          setLockedOut(true);
          setError(msg);
        } else {
          const nextAttempt = Math.min(attempts + 1, MAX_OTP_ATTEMPTS);
          setAttempts(nextAttempt);
          setError(`${msg} — attempt ${nextAttempt} of ${MAX_OTP_ATTEMPTS}`);
        }
        setOtp("");
        setShake((s) => s + 1);
        setTimeout(() => boxRefs.current[0]?.focus(), 50);
      } catch (err) {
        setError(err.message || "Failed to verify code. Please try again.");
      } finally {
        setLoading(false);
        verifyingRef.current = false;
      }
    },
    [email, remember, router, attempts]
  );

  // Magic link: /login?email=…&code=…… — pre-fill and verify once (matches ResumeBuilder)
  useEffect(() => {
    if (checkingSession || magicConsumedRef.current) return;
    const linkEmail = searchParams?.get("email");
    const linkCode = otpDigits(searchParams?.get("code"));
    if (linkEmail && linkCode.length === OTP_LENGTH) {
      magicConsumedRef.current = true;
      const ts = Date.now();
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMagicLink(true);
      setEmail(linkEmail);
      setStep(2);
      setOtpSentAt(ts);
      setNow(ts);
      setAttempts(0);
      setLockedOut(false);
      setOtp(linkCode);
      router.replace("/login");
    }
  }, [checkingSession, searchParams, router]);

  // Auto-submit the moment a complete 6-digit code is present (typed, pasted, magic link)
  useEffect(() => {
    if (step === 2 && otpComplete && !loading && !codeExpired && !lockedOut) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      handleVerifyOtp(otp);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otp, step]);

  if (checkingSession) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen bg-zinc-950 text-zinc-100">
        <div className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-emerald-500 to-teal-400 flex items-center justify-center text-zinc-950 shadow-lg shadow-emerald-500/20 animate-pulse">
          <PiggyBank className="w-7 h-7" />
        </div>
      </div>
    );
  }

  const handleSendOtp = async (e) => {
    e?.preventDefault();
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/auth/otp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || "Failed to send OTP. Please try again.");
      }
      const ts = Date.now();
      setStep(2);
      setOtp("");
      setOtpSentAt(ts);
      setNow(ts);
      setAttempts(0);
      setLockedOut(false);
      setMagicLink(false);
      setResendIn(RESEND_COOLDOWN_S);
      setTimeout(() => boxRefs.current[0]?.focus(), 50);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (resendIn > 0 || loading) return;
    await handleSendOtp();
  };

  const focusBox = (index) => boxRefs.current[index]?.focus();

  const handleBoxChange = (index, value) => {
    const digits = otpDigits(value);
    // Support browsers/autofill/tests that insert multiple digits into box 0
    if (digits.length > 1) {
      const clipped = digits.slice(0, OTP_LENGTH);
      setOtp(clipped);
      focusBox(Math.min(clipped.length, OTP_LENGTH - 1));
      return;
    }
    const digit = sanitizeBoxInput(value);
    if (!digit && value !== "") return;
    setOtp(setOtpBox(otp, index, digit));
    if (digit && index < OTP_LENGTH - 1) focusBox(index + 1);
  };

  const handleBoxKeyDown = (index, e) => {
    if (e.key === "Backspace" && !otp[index]?.trim() && index > 0) {
      e.preventDefault();
      setOtp(clearOtpBoxBefore(otp, index));
      focusBox(index - 1);
    }
  };

  const handlePaste = (e) => {
    const digits = otpDigits(e.clipboardData?.getData("text")).slice(0, OTP_LENGTH);
    if (!digits) return;
    e.preventDefault();
    setOtp(digits);
    focusBox(Math.min(digits.length, OTP_LENGTH - 1));
  };

  return (
    <div className="flex items-center justify-center min-h-screen bg-zinc-950 p-4 relative overflow-hidden text-zinc-100 selection:bg-emerald-500/30 selection:text-emerald-300">
      {/* Background ambient lighting */}
      <div className="absolute -top-40 left-1/2 -translate-x-1/2 w-[500px] h-[500px] bg-emerald-500/10 blur-[130px] rounded-full pointer-events-none" />
      <div className="absolute -bottom-40 right-10 w-[400px] h-[400px] bg-teal-500/10 blur-[120px] rounded-full pointer-events-none" />

      <div className="w-full max-w-md space-y-6 relative z-10">
        <div className="text-center">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-emerald-400 to-teal-500 flex items-center justify-center text-zinc-950 mx-auto shadow-xl shadow-emerald-500/20 mb-4">
            <PiggyBank size={30} className="stroke-[2.5]" />
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-zinc-100">
            Sign In to FinTrack
          </h1>
          <p className="mt-2 text-xs sm:text-sm text-zinc-400">
            {step === 1
              ? "Sign in with a secure one-time passcode sent to your email."
              : magicLink
                ? `Signing you in via email link for ${email}.`
                : `We sent a 6-digit code to ${email}.`}
          </p>
        </div>

        <div className="bg-zinc-900/85 border border-zinc-800/90 p-6 sm:p-8 rounded-3xl shadow-2xl backdrop-blur-xl space-y-5 relative overflow-hidden">
          {/* Subtle accent bar on top of the card */}
          <div className="absolute top-0 inset-x-0 h-1 bg-gradient-to-r from-emerald-500 via-teal-400 to-transparent" />

          {error && (
            <div className="text-xs text-center text-rose-300 bg-rose-500/10 border border-rose-500/20 p-3 rounded-xl font-medium">
              {error}
            </div>
          )}

          {warning && (
            <div
              role="status"
              className="text-xs text-center text-amber-200 bg-amber-500/10 border border-amber-500/20 p-3 rounded-xl font-medium"
            >
              {warning}
            </div>
          )}

          {step === 1 ? (
            <form className="space-y-4" onSubmit={handleSendOtp}>
              <div>
                <label htmlFor="email" className="sr-only">
                  Email address
                </label>
                <div className="relative">
                  <Mail
                    size={16}
                    className="absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-500"
                  />
                  <input
                    id="email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full pl-10 pr-4 py-3 bg-zinc-950 border border-zinc-800 rounded-xl text-sm text-zinc-100 placeholder-zinc-500 focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/40 transition-all shadow-inner"
                    placeholder="Email address"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2.5 text-xs text-zinc-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={(e) => setRemember(e.target.checked)}
                  className="w-4 h-4 rounded border-zinc-700 bg-zinc-950 text-emerald-500 focus:ring-emerald-500/40 cursor-pointer"
                />
                <span>Remember this device for 30 days</span>
              </label>
              <button
                type="submit"
                disabled={loading}
                className="w-full flex justify-center items-center py-3 px-4 rounded-xl text-sm font-bold text-zinc-950 bg-gradient-to-r from-emerald-400 to-teal-500 hover:from-emerald-300 hover:to-teal-400 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed shadow-lg shadow-emerald-500/20 active:scale-[0.98] transition-all"
              >
                {loading ? "Sending..." : "Send Code"}
              </button>
            </form>
          ) : (
            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                handleVerifyOtp(otp);
              }}
              id="otp-form"
            >
              <div>
                <label
                  htmlFor="otp-0"
                  className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-3 text-center"
                >
                  Enter Verification Code
                </label>
                <div
                  key={shake}
                  className={
                    shake
                      ? "animate-shake flex justify-center gap-2"
                      : "flex justify-center gap-2"
                  }
                  onPaste={handlePaste}
                >
                  {Array.from({ length: OTP_LENGTH }).map((_, i) => (
                    <input
                      key={i}
                      id={`otp-${i}`}
                      ref={(el) => {
                        boxRefs.current[i] = el;
                      }}
                      type="text"
                      inputMode="numeric"
                      autoComplete={i === 0 ? "one-time-code" : "off"}
                      value={otp[i]?.trim() || ""}
                      onChange={(e) => handleBoxChange(i, e.target.value)}
                      onKeyDown={(e) => handleBoxKeyDown(i, e)}
                      disabled={loading || lockedOut || codeExpired}
                      maxLength={i === 0 ? OTP_LENGTH : 1}
                      aria-label={`Digit ${i + 1}`}
                      className="w-11 h-13 sm:w-12 sm:h-14 px-0 py-3 text-center font-mono text-xl font-bold text-emerald-400 bg-zinc-950 border border-zinc-800 rounded-xl focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/40 transition-all shadow-inner disabled:opacity-50"
                    />
                  ))}
                </div>
                <p
                  className={`text-xs mt-3 text-center font-mono ${
                    codeExpired
                      ? "text-rose-400 font-semibold"
                      : "text-zinc-500"
                  }`}
                >
                  {codeExpired
                    ? "Code expired — request a new one below"
                    : `Code expires in ${formatCountdown(
                        otpSentAt + OTP_EXPIRY_MS - now
                      )}`}
                </p>
              </div>
              <button
                type="submit"
                disabled={loading || !otpComplete || lockedOut || codeExpired}
                className="w-full flex justify-center items-center py-3 px-4 rounded-xl text-sm font-bold text-zinc-950 bg-gradient-to-r from-emerald-400 to-teal-500 hover:from-emerald-300 hover:to-teal-400 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed shadow-lg shadow-emerald-500/20 active:scale-[0.98] transition-all"
              >
                {loading ? "Verifying..." : "Verify & Sign In"}
              </button>
              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  onClick={handleResend}
                  disabled={resendIn > 0 || loading}
                  className="w-full text-xs font-semibold text-center text-emerald-400 hover:text-emerald-300 disabled:text-zinc-600 disabled:cursor-not-allowed transition-colors"
                >
                  {resendIn > 0
                    ? `Resend code in ${resendIn}s`
                    : "Resend code"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setStep(1);
                    setError("");
                    setOtp("");
                    setResendIn(0);
                    setAttempts(0);
                    setLockedOut(false);
                    setMagicLink(false);
                  }}
                  className="w-full text-xs text-center text-zinc-500 hover:text-zinc-300 transition-colors"
                >
                  Use a different email
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex flex-col items-center justify-center min-h-screen bg-zinc-950 text-zinc-100">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-emerald-500 to-teal-400 flex items-center justify-center text-zinc-950 shadow-lg shadow-emerald-500/20 animate-pulse">
            <PiggyBank className="w-7 h-7" />
          </div>
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
