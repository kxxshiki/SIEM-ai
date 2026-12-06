import { useMemo, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/utils";
import { useCachedQuery } from "@/lib/queryCache";
import {
  approveUser, convertAnalystToUser, createAdminAccount, listAnalystRoleCandidates,
  listAdminAuditLog, listManagedUsers, listPendingUsers, rejectUser, setManagedUserStatus, toProblem,
  type AdminAuditEvent, type AnalystRoleCandidate, type ManagedUser, type PendingUser,
} from "@/lib/authApi";

const badge = (status: string) => status === "active" ? "bg-emerald-500/15 text-emerald-400"
  : status === "awaiting_approval" ? "bg-amber-500/15 text-amber-300"
    : status === "rejected" || status === "disabled" ? "bg-red-500/15 text-red-300"
      : "bg-slate-500/15 text-slate-300";

export default function Approvals() {
  const { data: pending, error, refresh: refreshPending } = useCachedQuery<PendingUser[]>("pending-users", listPendingUsers, { pollMs: 15000 });
  const { data: directory, error: directoryError, refresh: refreshDirectory } = useCachedQuery<ManagedUser[]>("managed-users", listManagedUsers, { pollMs: 30000 });
  const { data: auditEvents, error: auditError } = useCachedQuery<AdminAuditEvent[]>("admin-audit-log", listAdminAuditLog, { pollMs: 30000 });
  const { data: candidates, error: candidatesError, refresh: refreshCandidates } = useCachedQuery<AnalystRoleCandidate[]>("analyst-role-review", listAnalystRoleCandidates, { pollMs: 30000 });
  const [actionError, setActionError] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [showAdminForm, setShowAdminForm] = useState(false);
  const [adminForm, setAdminForm] = useState({ username: "", email: "", password: "", confirm_password: "" });

  const filtered = useMemo(() => (directory ?? []).filter((u) => {
    const text = `${u.username} ${u.full_name ?? ""} ${u.email}`.toLowerCase();
    return text.includes(search.toLowerCase()) && (roleFilter === "all" || u.role === roleFilter)
      && (statusFilter === "all" || u.status === statusFilter);
  }), [directory, search, roleFilter, statusFilter]);
  const stats = [
    ["Total users", directory?.length ?? 0, "text-sky-300"],
    ["Active users", directory?.filter((u) => u.status === "active").length ?? 0, "text-emerald-300"],
    ["Suspended users", directory?.filter((u) => u.status === "disabled" || u.status === "rejected").length ?? 0, "text-rose-300"],
    ["Pending approvals", pending?.length ?? 0, "text-amber-300"],
  ] as const;

  async function reload() { await Promise.all([refreshPending(), refreshDirectory(), refreshCandidates()]); }
  const act = async (u: PendingUser, kind: "approve" | "reject") => {
    if (kind === "reject" && !window.confirm(`Reject ${u.username}? They will not be able to sign in.`)) return;
    setBusyId(u.id); setActionError("");
    try { if (kind === "approve") await approveUser(u.id); else await rejectUser(u.id); await reload(); }
    catch (err) { setActionError(toProblem(err).message); }
    finally { setBusyId(null); }
  };
  const convert = async (candidate: AnalystRoleCandidate) => {
    if (!window.confirm(`Convert ${candidate.username} to a regular user? Their sessions will be signed out.`)) return;
    setBusyId(candidate.id); setActionError("");
    try { await convertAnalystToUser(candidate.id); await reload(); }
    catch (err) { setActionError(toProblem(err).message); }
    finally { setBusyId(null); }
  };
  async function statusAction(user: ManagedUser) {
    const next = user.status === "active" ? "disabled" : "active";
    if (next === "disabled" && !window.confirm(`Suspend ${user.username} and sign out active sessions?`)) return;
    setBusyId(user.id); setActionError("");
    try { await setManagedUserStatus(user.id, next); await reload(); }
    catch (err) { setActionError(toProblem(err).message); }
    finally { setBusyId(null); }
  }
  async function submitAdmin(event: FormEvent) {
    event.preventDefault(); setActionError(""); setBusyId(-1);
    try {
      await createAdminAccount(adminForm); setAdminForm({ username: "", email: "", password: "", confirm_password: "" });
      setShowAdminForm(false); await reload();
    } catch (err) { setActionError(toProblem(err).message); }
    finally { setBusyId(null); }
  }

  const message = actionError || (error ? toProblem(error, "Could not load pending approvals.").message : "")
    || (directoryError ? toProblem(directoryError, "Could not load the user directory.").message : "");

  return <div className="space-y-5">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><p className="text-xs font-semibold uppercase tracking-[.2em] text-primary">Admin Portal</p><h1 className="mt-1 text-2xl font-bold tracking-tight">User Management</h1><p className="text-sm text-muted-foreground">Manage accounts, access status, and administrator approvals.</p></div>
      <Button onClick={() => setShowAdminForm((v) => !v)}>{showAdminForm ? "Close" : "Add Admin"}</Button>
    </header>

    {message && <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-500">{message}</div>}
    {showAdminForm && <form onSubmit={(event) => void submitAdmin(event)} className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
      <div className="sm:col-span-2"><h2 className="font-semibold">Create administrator account</h2><p className="text-xs text-muted-foreground">Credentials are hashed by the server. Admin role assignment is restricted to this admin-only action.</p></div>
      <label className="space-y-1 text-sm">Username<input className="mt-1 block w-full rounded-md border bg-background px-3 py-2" value={adminForm.username} onChange={(e) => setAdminForm({ ...adminForm, username: e.target.value })} minLength={3} maxLength={32} required /></label>
      <label className="space-y-1 text-sm">Email<input className="mt-1 block w-full rounded-md border bg-background px-3 py-2" type="email" value={adminForm.email} onChange={(e) => setAdminForm({ ...adminForm, email: e.target.value })} required /></label>
      <label className="space-y-1 text-sm">Password<input className="mt-1 block w-full rounded-md border bg-background px-3 py-2" type="password" autoComplete="new-password" value={adminForm.password} onChange={(e) => setAdminForm({ ...adminForm, password: e.target.value })} minLength={12} maxLength={128} required /></label>
      <label className="space-y-1 text-sm">Confirm password<input className="mt-1 block w-full rounded-md border bg-background px-3 py-2" type="password" autoComplete="new-password" value={adminForm.confirm_password} onChange={(e) => setAdminForm({ ...adminForm, confirm_password: e.target.value })} minLength={12} maxLength={128} required /></label>
      <div className="sm:col-span-2"><Button type="submit" disabled={busyId === -1}>{busyId === -1 ? "Creating…" : "Create admin"}</Button></div>
    </form>}

    <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{stats.map(([label, value, color]) => <div key={label} className="rounded-xl border bg-card px-4 py-3"><p className="text-sm text-muted-foreground">{label}</p><p className={`mt-1 text-2xl font-bold ${color}`}>{value}</p></div>)}</section>

    <section className="space-y-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-semibold">User Directory</h2><p className="text-xs text-muted-foreground">Search accounts and manage access.</p></div>
        <div className="flex flex-wrap gap-2"><input aria-label="Search users" placeholder="Search name or email" className="rounded-md border bg-background px-3 py-2 text-sm" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select aria-label="Filter by role" className="rounded-md border bg-background px-3 py-2 text-sm" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)}><option value="all">All roles</option><option value="user">User</option><option value="analyst">Analyst</option><option value="admin">Admin</option></select>
          <select aria-label="Filter by status" className="rounded-md border bg-background px-3 py-2 text-sm" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}><option value="all">All statuses</option><option value="active">Active</option><option value="awaiting_approval">Pending approval</option><option value="disabled">Suspended</option><option value="rejected">Rejected</option></select>
        </div>
      </div>
      <div className="overflow-x-auto"><table className="w-full min-w-[780px] text-left text-sm"><thead><tr className="border-b text-xs uppercase tracking-wide text-muted-foreground"><th className="p-3">User</th><th className="p-3">Role</th><th className="p-3">Status</th><th className="p-3">Email verified</th><th className="p-3">Registered</th><th className="p-3">Action</th></tr></thead>
        <tbody>{filtered.map((u) => <tr key={u.id} className="border-b last:border-0"><td className="p-3"><div className="font-medium">{u.full_name || u.username}</div><div className="text-xs text-muted-foreground">{u.username} · {u.email}</div></td><td className="p-3 capitalize">{u.role}</td><td className="p-3"><span className={`rounded-full px-2 py-1 text-xs ${badge(u.status)}`}>{u.status.replace(/_/g, " ")}</span></td><td className="p-3">{u.email_verified_at ? "Verified" : "Unverified"}</td><td className="p-3">{u.created_at ? formatDateTime(u.created_at) : "—"}</td><td className="p-3">{u.role === "admin" ? <span className="text-xs text-muted-foreground">Protected admin</span> : u.status === "awaiting_approval" || u.status === "pending" ? <span className="text-xs text-muted-foreground">Review below</span> : u.status === "rejected" ? <span className="text-xs text-muted-foreground">Rejected</span> : <Button size="sm" variant="outline" disabled={busyId === u.id} onClick={() => void statusAction(u)}>{u.status === "active" ? "Suspend" : "Activate"}</Button>}</td></tr>)}
        {directory && filtered.length === 0 && <tr><td colSpan={6} className="p-8 text-center text-muted-foreground">No accounts match these filters.</td></tr>}
        {!directory && !directoryError && <tr><td colSpan={6} className="p-8 text-center text-muted-foreground">Loading users…</td></tr>}</tbody></table></div>
    </section>

    <section className="grid gap-4 xl:grid-cols-2">
      <div className="space-y-3 rounded-xl border bg-card p-4"><div><h2 className="text-lg font-semibold">Analyst Approval</h2><p className="text-sm text-muted-foreground">Review verified registrations before granting access.</p></div>
        {pending?.length === 0 && <p className="rounded-lg border p-5 text-center text-sm text-muted-foreground">No users are waiting for approval.</p>}
        {pending?.map((u) => <div key={u.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"><div className="min-w-0 text-sm"><p className="font-semibold">{u.username}{u.full_name ? ` · ${u.full_name}` : ""}</p><p className="truncate text-muted-foreground">{u.email}</p><p className="text-xs text-muted-foreground">Registered {u.created_at ? formatDateTime(u.created_at) : "—"}</p></div><div className="flex gap-2"><Button size="sm" disabled={busyId === u.id} onClick={() => void act(u, "approve")}>Approve</Button><Button size="sm" variant="outline" disabled={busyId === u.id} onClick={() => void act(u, "reject")}>Reject</Button></div></div>)}
        {Boolean(error) && <p className="text-sm text-muted-foreground">Approvals could not be loaded.</p>}
      </div>
      <div className="space-y-3 rounded-xl border bg-card p-4"><div><h2 className="text-lg font-semibold">Analyst Role Review</h2><p className="text-sm text-muted-foreground">Existing verified analyst accounts can be converted after review.</p></div>
        {Boolean(candidatesError) && <p className="text-sm text-red-500">{toProblem(candidatesError).message}</p>}
        {candidates?.length === 0 && <p className="rounded-lg border p-5 text-center text-sm text-muted-foreground">No analyst accounts need review.</p>}
        {candidates?.map((c) => <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"><div className="text-sm"><p className="font-semibold">{c.username}{c.full_name ? ` · ${c.full_name}` : ""}</p><p className="text-muted-foreground">{c.email}</p></div><Button size="sm" variant="outline" disabled={busyId === c.id} onClick={() => void convert(c)}>Convert to user</Button></div>)}
      </div>
    </section>

    <section className="space-y-3 rounded-xl border bg-card p-4"><div><h2 className="text-lg font-semibold">Audit Log</h2><p className="text-sm text-muted-foreground">Recent account and administrator activity.</p></div>
      {Boolean(auditError) && <p className="text-sm text-muted-foreground">Audit activity could not be loaded.</p>}
      {!auditEvents && !auditError && <p className="text-sm text-muted-foreground">Loading activity…</p>}
      {auditEvents?.length === 0 && <p className="text-sm text-muted-foreground">No recorded activity yet.</p>}
      {auditEvents?.map((event) => <div key={event.id} className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-sm last:border-0"><div><p className="font-medium">{event.action.replace(/_/g, " ")}</p><p className="text-xs text-muted-foreground">{event.user}{event.target ? ` · ${event.target}` : ""}</p></div><time className="text-xs text-muted-foreground">{event.timestamp ? formatDateTime(event.timestamp) : ""}</time></div>)}
    </section>
  </div>;
}
