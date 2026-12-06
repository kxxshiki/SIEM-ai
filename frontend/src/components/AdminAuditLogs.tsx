import { useState } from "react";
import { CalendarDays, Search } from "lucide-react";
import type { AdminAuditEvent } from "@/lib/authApi";
import { formatDateTime, parseServerDate } from "@/lib/utils";

const actions: Record<string, [label: string, module: string, status: string]> = {
  login: ["Signed in", "Authentication", "Success"],
  login_failed: ["Sign-in failed", "Authentication", "Failed"],
  logout: ["Signed out", "Authentication", "Success"],
  oauth_login: ["Signed in with a connected account", "Authentication", "Success"],
  oauth_linked: ["Connected an account", "Authentication", "Success"],
  login_recovery_verified: ["Verified sign-in recovery", "Authentication", "Success"],
  password_reset: ["Reset password", "Authentication", "Success"],
  password_changed: ["Changed password", "Authentication", "Success"],
  password_change_requested: ["Requested a password change", "Authentication", "Recorded"],
  session_revoked: ["Revoked a session", "Authentication", "Success"],
  username_changed: ["Changed username", "User Management", "Success"],
  admin_account_created: ["Created administrator", "User Management", "Success"],
  user_active: ["Activated user", "User Management", "Success"],
  user_disabled: ["Suspended user", "User Management", "Success"],
  user_deleted: ["Deleted user", "User Management", "Success"],
  user_approved: ["Approved user", "User Management", "Success"],
  user_rejected: ["Rejected user", "User Management", "Success"],
  analyst_converted_to_user: ["Converted analyst to user", "User Management", "Success"],
  upload_logs: ["Uploaded logs", "Log Management", "Success"],
  delete_log_upload: ["Deleted log upload", "Log Management", "Success"],
};

const statusStyles: Record<string, string> = {
  Success: "bg-emerald-500/15 text-emerald-300",
  Failed: "bg-red-500/15 text-red-300",
  Recorded: "bg-white/10 text-zinc-300",
};
const field = "h-10 rounded-lg border border-white/15 bg-[#242326] px-3 text-sm text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary";
const panel = "min-w-0 rounded-2xl border border-white/15 bg-gradient-to-br from-[#252426] to-[#1a191c] p-5 shadow-xl";

function localDate(timestamp: string | null) {
  if (!timestamp) return "";
  const date = parseServerDate(timestamp);
  return Number.isNaN(date.getTime()) ? "" :
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export default function AdminAuditLogs({ events, hasError }: { events?: AdminAuditEvent[]; hasError: boolean }) {
  const [search, setSearch] = useState("");
  const [module, setModule] = useState("");
  const [status, setStatus] = useState("");
  const [date, setDate] = useState("");

  const activity = (events ?? []).map((event) => {
    const fallback = event.action.replace(/_/g, " ");
    const [label, module, status] = actions[event.action] ??
      [fallback, event.action.startsWith("alert_") ? "Security Alerts" : "Other Activity", "Recorded"];
    return { ...event, label, module, status };
  });
  const modules = [...new Set(activity.map((event) => event.module))].sort();
  const query = search.trim().toLowerCase();
  const filtered = activity.filter((event) =>
    (!module || event.module === module) && (!status || event.status === status) &&
    (!date || localDate(event.timestamp) === date) &&
    [event.user, event.action, event.label, event.module, event.target, event.status]
      .some((value) => value?.toLowerCase().includes(query)),
  );
  const authentication = filtered.filter((event) => event.module === "Authentication").slice(0, 8);
  const empty = hasError ? "Audit activity could not be loaded." : !events ? "Loading audit activity…" :
    !events.length ? "No recorded activity yet." : "No audit logs match these filters.";

  return (
    <section aria-labelledby="admin-audit-title" className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <h2 id="admin-audit-title" className="text-2xl font-bold tracking-tight">Security &amp; Admin Audit Logs</h2>
        <div className="grid w-full gap-2 sm:grid-cols-2 lg:w-auto lg:grid-cols-[minmax(10rem,1fr)_auto_auto_auto]">
          <label className="relative self-end">
            <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-3 size-4 text-zinc-400" />
            <input aria-label="Search logs" placeholder="Search logs…" className={`${field} w-full pl-9`}
                   value={search} onChange={(event) => setSearch(event.target.value)} />
          </label>
          <label className="grid gap-1 text-xs text-zinc-400">Filter by Module
            <select className={field} value={module} onChange={(event) => setModule(event.target.value)}>
              <option value="">All modules</option>
              {modules.map((name) => <option key={name}>{name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-xs text-zinc-400">Filter by Status
            <select className={field} value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">All statuses</option>
              {Object.keys(statusStyles).map((name) => <option key={name}>{name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-xs text-zinc-400">
            <span className="flex items-center gap-1.5"><CalendarDays aria-hidden="true" className="size-3.5" /> Date</span>
            <input type="date" className={field} value={date} onChange={(event) => setDate(event.target.value)} />
          </label>
        </div>
      </header>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(17rem,0.36fr)]">
        <div className={panel}>
          <h3 id="audit-table-title" className="mb-4 text-lg font-semibold">Audit Log</h3>
          <div className="overflow-x-auto">
            <table aria-labelledby="audit-table-title" className="w-full min-w-[37rem] text-left text-sm">
              <thead className="border-b border-white/20 text-zinc-200">
                <tr>{["Timestamp", "Admin/User", "Action", "Module", "Target", "Status"].map((heading) =>
                  <th scope="col" key={heading} className="py-3 pr-4 font-semibold">{heading}</th>,
                )}</tr>
              </thead>
              <tbody>
                {filtered.map((event) => (
                  <tr key={event.id} className="border-b border-white/10 last:border-0 hover:bg-white/[0.04]">
                    <td className="whitespace-nowrap py-3 pr-4 text-zinc-400"><time dateTime={event.timestamp ?? undefined}>{formatDateTime(event.timestamp)}</time></td>
                    <td className="break-all py-3 pr-4 font-medium">{event.user}</td>
                    <td className="py-3 pr-4">{event.label}</td>
                    <td className="py-3 pr-4 text-zinc-300">{event.module}</td>
                    <td className="max-w-52 break-all py-3 pr-4 text-zinc-300">{event.target || "—"}</td>
                    <td className="py-3"><span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ${statusStyles[event.status]}`}>
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />{event.status}
                    </span></td>
                  </tr>
                ))}
                {!filtered.length && <tr><td colSpan={6} className="py-10 text-center text-zinc-400">{empty}</td></tr>}
              </tbody>
            </table>
          </div>
        </div>

        <aside aria-labelledby="audit-trail-title" className={panel}>
          <h3 id="audit-trail-title" className="mb-5 text-lg font-semibold">Authentication Audit Trail</h3>
          {authentication.length ? (
            <ol className="ml-2 space-y-5 border-l border-white/20">
              {authentication.map((event) => (
                <li key={event.id} className="relative pl-5 text-sm">
                  <span aria-hidden="true" className={`absolute -left-[5px] top-1.5 size-2.5 rounded-full ring-4 ring-[#222124] ${event.status === "Failed" ? "bg-red-400" : event.status === "Success" ? "bg-emerald-400" : "bg-zinc-400"}`} />
                  <time dateTime={event.timestamp ?? undefined} className="text-xs text-zinc-400">{formatDateTime(event.timestamp)}</time>
                  <p className="mt-1 font-medium">{event.label}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <span className="break-all text-xs text-zinc-400">{event.user}</span>
                    <span className={`rounded-full px-2 py-0.5 text-xs ${statusStyles[event.status]}`}>{event.status}</span>
                  </div>
                </li>
              ))}
            </ol>
          ) : <p className="text-sm text-zinc-400">{filtered.length ? "No authentication activity matches these filters." : empty}</p>}
        </aside>
      </div>
    </section>
  );
}
