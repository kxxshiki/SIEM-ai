import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Bell, FileCheck2, Filter, ShieldAlert, ShieldCheck, Sparkles } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { api } from "@/lib/api";
import { useCachedQuery } from "@/lib/queryCache";
import { cn, formatDateTime, parseServerDate } from "@/lib/utils";
import type { AlertListResponse, UploadHistoryItem } from "@/types";

const tabs = ["All", "Unread", "Security", "System"] as const;
const styles = {
  alert: { Icon: ShieldAlert, color: "border-rose-400/25 bg-rose-500/15 text-rose-300" },
  upload: { Icon: FileCheck2, color: "border-emerald-400/25 bg-emerald-500/15 text-emerald-300" },
  investigation: { Icon: Sparkles, color: "border-violet-400/25 bg-violet-500/15 text-violet-300" },
  resolved: { Icon: ShieldCheck, color: "border-sky-400/25 bg-sky-500/15 text-sky-300" },
};

interface Notice {
  id: string;
  kind: keyof typeof styles;
  category: "Security" | "System";
  title: string;
  description: string;
  timestamp: string;
  to: string;
  action: string;
  severity?: string;
}

async function fetchNotifications(): Promise<Notice[]> {
  const [alertsResponse, uploadsResponse] = await Promise.all([
    api.get<AlertListResponse>("/alerts", { params: { limit: 100 } }),
    api.get<UploadHistoryItem[]>("/logs/uploads"),
  ]);
  const notices = alertsResponse.data.alerts.flatMap((alert): Notice[] => {
    const to = `/alerts?alert=${alert.id}`;
    const events: Notice[] = [{
      id: `alert:${alert.id}`, kind: "alert", category: "Security",
      title: alert.alert_type, description: alert.description || "A security alert was generated from your logs.",
      timestamp: alert.created_at, to, action: "View alert", severity: alert.severity.toLowerCase(),
    }];
    if (alert.investigated_at && alert.investigation_result) {
      events.push({
        id: `investigation:${alert.id}:${alert.investigated_at}`, kind: "investigation", category: "Security",
        title: "Investigation completed", description: `Findings are available for ${alert.alert_type}.`,
        timestamp: alert.investigated_at, to, action: "View investigation",
      });
    }
    if (alert.status === "RESOLVED" && alert.resolved_at) {
      events.push({
        id: `resolved:${alert.id}:${alert.resolved_at}`, kind: "resolved", category: "Security",
        title: "Security alert resolved", description: `${alert.alert_type} was marked resolved.`,
        timestamp: alert.resolved_at, to, action: "View alert",
      });
    }
    return events;
  });
  for (const upload of uploadsResponse.data) {
    if (upload.status !== "completed" && upload.status !== "failed") continue;
    const failed = upload.status === "failed";
    const name = upload.filename || "Uploaded file";
    notices.push({
      id: `upload:${upload.id}:${upload.status}`, kind: failed ? "alert" : "upload", category: "System",
      title: failed ? "Log analysis failed" : "Log analysis completed",
      description: failed
        ? `${name} could not be processed.`
        : `${name} · ${upload.logs_parsed.toLocaleString()} logs processed · ${upload.alerts_created.toLocaleString()} alerts created.`,
      timestamp: upload.created_at, to: "/upload-logs#uploaded-files", action: "View uploads",
    });
  }
  return notices.sort((a, b) => parseServerDate(b.timestamp).getTime() - parseServerDate(a.timestamp).getTime());
}

function readIds(key: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function relativeTime(timestamp: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - parseServerDate(timestamp).getTime()) / 1000));
  if (!Number.isFinite(seconds)) return formatDateTime(timestamp);
  if (seconds < 60) return "Just now";
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (seconds < 3600) return format.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return format.format(-Math.floor(seconds / 3600), "hour");
  return format.format(-Math.floor(seconds / 86400), "day");
}

export default function Notifications() {
  const { user } = useAuth();
  return <NotificationFeed key={user?.username} storageKey={`siem-notification-reads:${user?.username}`} />;
}

function NotificationFeed({ storageKey }: { storageKey: string }) {
  const { data, error, refresh } = useCachedQuery(storageKey, fetchNotifications, { pollMs: 10000 });
  const [read, setRead] = useState(() => readIds(storageKey));
  const [tab, setTab] = useState<(typeof tabs)[number]>("All");
  const [severity, setSeverity] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const notices = data ?? [];
  const unread = notices.filter((notice) => !read.includes(notice.id));
  const visible = notices.filter((notice) =>
    (tab === "All" || (tab === "Unread" ? !read.includes(notice.id) : notice.category === tab)) &&
    (!severity || notice.severity === severity),
  );

  function markRead(ids: string[]) {
    const next = [...new Set([...ids, ...read])].slice(0, 1000);
    setRead(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Keep the current view usable when browser storage is unavailable.
    }
  }

  return (
    <section aria-labelledby="notifications-title" className="mx-auto max-w-4xl rounded-2xl border border-border/80 bg-card/70 text-foreground shadow-xl shadow-primary/10 backdrop-blur-md">
      <header className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 sm:px-6">
        <h1 id="notifications-title" className="flex items-center gap-2.5 text-xl font-semibold">
          <Bell size={21} aria-hidden="true" className="text-brand-purple" /> Notifications
        </h1>
        {unread.length > 0 && <span className="rounded-full bg-red-500/15 px-2.5 py-1 text-xs font-semibold text-red-300">{unread.length} unread</span>}
      </header>
      <div className="relative mx-5 mt-3 flex flex-wrap items-center justify-between gap-2 border-b border-border/80 sm:mx-6">
        <div aria-label="Notification category" className="flex flex-wrap gap-x-4">
          {tabs.map((name) => (
            <button key={name} type="button" aria-pressed={tab === name} onClick={() => setTab(name)}
                    className={cn("border-b-2 px-1 pb-3 pt-2 text-sm transition-colors",
                      tab === name ? "border-primary font-semibold text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
              {name}
            </button>
          ))}
        </div>
        <button type="button" aria-label="Filter by severity" aria-expanded={showFilter} onClick={() => setShowFilter((open) => !open)}
                className={cn("rounded-md p-2 hover:bg-accent/70", severity ? "text-brand-purple" : "text-muted-foreground")}>
          <Filter size={17} aria-hidden="true" />
        </button>
        {showFilter && (
          <label className="absolute right-0 top-full z-10 mt-2 grid gap-2 rounded-lg border border-border bg-card/95 p-3 text-xs shadow-lg backdrop-blur-md">
            Severity
            <select className="rounded-md border border-border bg-background/80 px-3 py-2 text-sm" value={severity}
                    onChange={(event) => { setSeverity(event.target.value); setShowFilter(false); }}>
              <option value="">All severities</option>
              {["critical", "high", "medium", "low"].map((value) => <option key={value} value={value}>{value[0].toUpperCase() + value.slice(1)}</option>)}
            </select>
          </label>
        )}
      </div>

      {Boolean(error) && <div role="alert" className="mx-5 mt-4 rounded-lg border border-rose-400/20 px-3 py-2 text-sm text-rose-200">
        Could not load notifications. <button type="button" onClick={() => void refresh()} className="font-semibold underline">Try again</button>
      </div>}
      {!data && !error && <p role="status" className="px-6 py-10 text-center text-sm text-muted-foreground">Loading notifications…</p>}
      {data && !visible.length && <p className="px-6 py-12 text-center text-sm text-muted-foreground">
        {notices.length ? "No notifications match these filters." : "No notifications yet."}
      </p>}

      <ul aria-label="Notifications" className="mx-5 divide-y divide-border/80 sm:mx-6">
        {visible.map((notice) => {
          const { Icon, color } = styles[notice.kind];
          const isUnread = !read.includes(notice.id);
          return (
            <li key={notice.id} className="flex items-start gap-3 py-6 sm:gap-4">
              <span aria-hidden="true" className={cn("grid size-11 shrink-0 place-items-center rounded-xl border", color)}><Icon size={21} /></span>
              <div className="min-w-0 flex-1">
                <h2 className="break-words font-semibold">{notice.title}</h2>
                <p className="mt-1 break-words text-sm leading-relaxed text-foreground/85">{notice.description}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {notice.severity && <span className={cn("font-medium capitalize", ["critical", "high"].includes(notice.severity) ? "text-red-300" : "text-amber-200")}>{notice.severity}</span>}
                  <time dateTime={notice.timestamp} title={formatDateTime(notice.timestamp)}>
                    {notice.category === "System" ? "Submitted " : ""}{relativeTime(notice.timestamp)}
                  </time>
                </div>
                <Link to={notice.to} onClick={() => markRead([notice.id])} className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-brand-purple hover:underline">
                  {notice.action} <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </div>
              {isUnread && <span className="mt-2 size-2.5 shrink-0 rounded-full bg-brand-purple"><span className="sr-only">Unread</span></span>}
            </li>
          );
        })}
      </ul>

      {notices.length > 0 && <footer className="mx-5 flex justify-center border-t border-border/80 py-3 sm:mx-6">
        <button type="button" onClick={() => markRead(unread.map((notice) => notice.id))} disabled={!unread.length}
                className="rounded-md px-3 py-2 text-sm font-medium text-foreground hover:bg-accent/70 disabled:text-muted-foreground disabled:hover:bg-transparent">
          Mark all as read
        </button>
      </footer>}
    </section>
  );
}
