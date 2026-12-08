import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "@/context/AuthContext";
import AuthShell from "@/components/auth/AuthShell";
import OAuthButtons from "@/components/auth/OAuthButtons";
import PasswordField from "@/components/auth/PasswordField";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { beginEmailLogin, loginAdmin, resendLoginEmailOtp, toProblem, verifyLoginEmailOtp, type LoginChallenge } from "@/lib/authApi";
import { prefetchApp } from "@/lib/prefetch";
import { ShieldCheck } from "lucide-react";

export default function Login({ adminMode = false }: { adminMode?: boolean }) {
   useEffect(() => {
    prefetchApp();
    if (adminMode) void import("@/pages/Approvals");
  }, [adminMode]);

  const { loginWithToken } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const notice = (location.state as { notice?: string } | null)?.notice ?? "";

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [usernameError, setUsernameError] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [challenge, setChallenge] = useState<LoginChallenge | null>(null);
  const [code, setCode] = useState("");
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [resendSeconds, setResendSeconds] = useState(0);
  const busy = useRef(false);

  useEffect(() => {
    if (!challenge) return;
    setSecondsLeft(Math.ceil(challenge.expires_in));
    setResendSeconds(60);
    const timer = window.setInterval(() => {
      setSecondsLeft((s) => Math.max(0, s - 1));
      setResendSeconds((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [challenge]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy.current) return; // blocks double submits

    const name = username.trim();
    const uErr = name ? "" : "Enter your username.";
    const pErr = password ? "" : "Enter your password.";
    setUsernameError(uErr);
    setPasswordError(pErr);
    setError("");
    if (uErr || pErr) {
      document.getElementById(uErr ? "login-username" : "login-password")?.focus();
      return;
    }

    busy.current = true;
    setSubmitting(true);
    try {
      if (adminMode) {
        loginWithToken(await loginAdmin(name, password));
        navigate("/admin/dashboard", { replace: true });
        return;
      }
      const pending = await beginEmailLogin(name, password);
      setChallenge(pending);
      setPassword("");
      // On regular sign in, <PublicOnly> in App.tsx redirects to the dashboard.
    } catch (err) {
      const problem = toProblem(err, "Sign in failed. Please try again.");
      if (problem.status === 401) {
        setError("Incorrect username or password.");
      } else {
        setError(problem.message);
      }
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };

  const handleVerify = async (e: FormEvent) => {
    e.preventDefault();
    if (!challenge || busy.current) return;
    if (!/^\d{6}$/.test(code)) { setError("Enter the 6-digit code sent to your email."); return; }
    busy.current = true;
    setSubmitting(true);
    setError("");
    try {
      const result = await verifyLoginEmailOtp(challenge, code);
      loginWithToken(result);
      navigate("/", { replace: true });
    } catch (err) {
      setError(toProblem(err, "Code verification failed.").message);
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (!challenge || busy.current) return;
    busy.current = true;
    setSubmitting(true);
    setError("");
    try {
      setChallenge(await resendLoginEmailOtp(challenge));
    } catch (err) {
      setError(toProblem(err, "Could not resend the code.").message);
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      title={adminMode ? "Admin Login" : "Back in Action"}
      subtitle={adminMode ? "Sign in with your administrator account." : "Your security dashboard is ready."}
      footer={
        <>
          {adminMode ? <Link to="/login" className="font-semibold text-brand-purple hover:underline">Back to user login</Link> : <>
            New to SentinelSIEM?{" "}
            <Link to="/register" className="font-semibold text-brand-purple hover:underline">Create an account</Link>
          </>}
        </>
      }
    >
      {notice && (
        <div role="status" className="mb-4 rounded-md border border-green-500/30 bg-green-500/10 px-3 py-2 text-sm text-green-700 dark:text-green-400">
          {notice}
        </div>
      )}
      {error && (
        <div role="alert" className="mb-4 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">
          {error}
        </div>
      )}

      {challenge ? <form onSubmit={handleVerify} noValidate className="space-y-4">
        <p className="text-sm text-muted-foreground">Enter the code sent to <strong>{challenge.email_masked}</strong>.</p>
        <div className="space-y-1.5">
          <Label htmlFor="login-otp">6-digit verification code</Label>
          <Input id="login-otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} disabled={submitting} />
        </div>
        <p role="status" className="text-sm text-muted-foreground">Code expires in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")}</p>
        <Button type="submit" className="h-11 w-full text-base font-semibold" disabled={submitting}>{submitting ? "Verifying…" : "Verify and sign in"}</Button>
        <Button type="button" variant="outline" className="w-full" onClick={() => void handleResend()} disabled={submitting || resendSeconds > 0}>{submitting ? "Sending…" : resendSeconds ? `Resend code in ${resendSeconds}s` : "Resend code"}</Button>
        <button type="button" className="w-full text-sm text-muted-foreground hover:underline" onClick={() => { setChallenge(null); setCode(""); setError(""); }}>Back to password</button>
      </form> : <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="login-username">Username</Label>
          <Input
            id="login-username"
            autoComplete={adminMode ? "section-admin username" : "section-user username"}
            autoCapitalize="none"
            spellCheck={false}
            placeholder="Your username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={submitting}
            aria-invalid={usernameError ? true : undefined}
            aria-describedby={usernameError ? "login-username-error" : undefined}
          />
          {usernameError && (
            <p id="login-username-error" role="alert" className="text-xs text-red-600 dark:text-red-400">
              {usernameError}
            </p>
          )}
        </div>

        <PasswordField
          id="login-password"
          label="Password"
          placeholder="Password"
          value={password}
          onChange={setPassword}
          autoComplete={adminMode ? "section-admin current-password" : "section-user current-password"}
          error={passwordError}
          disabled={submitting}
          labelAction={
            <Link to="/forgot-password" className="text-xs font-semibold text-brand-purple hover:underline">
              Forgot Password?
            </Link>
          }
        />

        <Button type="submit" className="h-11 w-full text-base font-semibold" disabled={submitting}>
          {submitting ? "Signing in…" : adminMode ? "Sign in as admin" : "Sign in"}
        </Button>
      </form>}

      {adminMode ? null : <>
        <Link to="/admin/login" className="mt-4 flex h-11 w-full items-center justify-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-4 text-sm font-semibold text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <ShieldCheck size={16} aria-hidden="true" />
          Admin Login
        </Link>
        <OAuthButtons />
      </>}
    </AuthShell>
  );
}
