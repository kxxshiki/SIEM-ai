import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, Mail, Shield } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { changePasswordWithCurrent, changeUsername, toProblem } from "@/lib/authApi";

export default function AccountInformation() {
  const auth = useAuth();
  const { user, refreshUser } = auth;
  const [emailError, setEmailError] = useState(false);
  useEffect(() => {
    if (!user || user.email) return;
    let active = true;
    void refreshUser().then((ok) => { if (active && !ok) setEmailError(true); });
    return () => { active = false; };
  }, [user?.username, user?.email, refreshUser]);
  const navigate = useNavigate();
  const [username, setUsername] = useState(user?.username ?? "");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      const result = await changeUsername({ username, current_password: password });
      auth.updateUsername(result); setPassword(""); setMessage("Username updated securely.");
    } catch (err) { setError(toProblem(err).message); }
    finally { setBusy(false); }
  }
  async function submitPassword(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      await changePasswordWithCurrent({ current_password: currentPassword, new_password: newPassword, confirm_password: confirmPassword });
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
      auth.logout(); navigate(user?.role === "admin" ? "/admin/login" : "/login", { replace: true });
    } catch (err) { setError(toProblem(err).message); }
    finally { setBusy(false); }
  }
  return (
    <section className="mx-auto max-w-xl space-y-5">
      <Link to="/settings" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft size={16} /> Account preferences</Link>
      <header><h1 className="text-2xl font-bold">Your information and permissions</h1><p className="mt-1 text-sm text-muted-foreground">Account details and access are managed securely by SIEM.</p></header>
      <div className="divide-y rounded-2xl border bg-card px-5 shadow-lg">
        <div className="flex items-center gap-3 py-4"><Mail size={18} className="text-primary" /><div><p className="text-xs text-muted-foreground">Registered email</p><p className="font-medium">{user?.email ?? (emailError ? "Could not load registered email" : "Loading registered email?")}</p>{!user?.email && emailError && <Button variant="ghost" size="sm" onClick={() => {
          setEmailError(false);
          void refreshUser().then((ok) => setEmailError(!ok));
        }}>Retry</Button>}</div></div>
        <div className="flex items-center gap-3 py-4"><Shield size={18} className="text-primary" /><div><p className="text-xs text-muted-foreground">Access role</p><p className="font-medium capitalize">{user?.role ?? "Not available"}</p></div></div>
      </div>
      <form onSubmit={(event) => void submit(event)} className="space-y-3 rounded-2xl border bg-card p-5 shadow-lg">
        <h2 className="font-semibold">Change username</h2>
        <label className="block space-y-1 text-sm">New username<Input value={username} onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={32} required /></label>
        <label className="block space-y-1 text-sm">Confirm with current password<Input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}{message && <p role="status" className="text-sm text-emerald-500">{message}</p>}
        <Button type="submit" disabled={busy}>{busy ? "Updating…" : "Update username"}</Button>
      </form>
      <form onSubmit={(event) => void submitPassword(event)} className="space-y-3 rounded-2xl border bg-card p-5 shadow-lg">
        <h2 className="font-semibold">Change password</h2>
        <label className="block space-y-1 text-sm">Current password<Input type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} required /></label>
        <label className="block space-y-1 text-sm">New password<Input type="password" autoComplete="new-password" minLength={12} maxLength={128} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} required /></label>
        <label className="block space-y-1 text-sm">Confirm new password<Input type="password" autoComplete="new-password" minLength={12} maxLength={128} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} required /></label>
        <p className="text-xs text-muted-foreground">Use at least 12 characters, including uppercase, lowercase, a number, and a symbol. You will be signed out on all devices.</p>
        <Button type="submit" disabled={busy}>{busy ? "Updating…" : "Update password"}</Button>
      </form>
      <p className="text-sm text-muted-foreground">Passwords can be changed through Password and Security. Role and data permissions are managed by an administrator.</p>
    </section>
  );
}
