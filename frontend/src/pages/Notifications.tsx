import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowRight, Bell, FileCheck2, Filter, MessageSquare, ShieldAlert, ShieldCheck, Sparkles } from "lucide-react";
import { useNotifications, type Notice } from "@/context/NotificationContext";
import { api } from "@/lib/api";
import { cn, formatDateTime, parseServerDate } from "@/lib/utils";

const tabs = ["All", "Unread", "Security", "System"] as const;
const styles = {
  alert: { Icon: ShieldAlert, color: "border-rose-400/25 bg-rose-500/15 text-rose-300" },
  upload: { Icon: FileCheck2, color: "border-emerald-400/25 bg-emerald-500/15 text-emerald-300" },
  investigation: { Icon: Sparkles, color: "border-violet-400/25 bg-violet-500/15 text-violet-300" },
  feedback: { Icon: MessageSquare, color: "border-sky-400/25 bg-sky-500/15 text-sky-300" },
  feedback_reply: { Icon: MessageSquare, color: "border-violet-400/25 bg-violet-500/15 text-violet-300" },
  feedback_admin: { Icon: MessageSquare, color: "border-sky-400/25 bg-sky-500/15 text-sky-300" },
  resolved: { Icon: ShieldCheck, color: "border-sky-400/25 bg-sky-500/15 text-sky-300" },
};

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
  const { items, loaded, error, actionError, refresh, unread, markRead, markAll, hasMore, loadingMore, loadMore } = useNotifications();
  const [searchParams] = useSearchParams();
  const requested = Number(searchParams.get("notice"));
  const selectedId = Number.isSafeInteger(requested) && requested > 0 ? requested : undefined;
  const selectedInFeed = items.some((item) => item.id === selectedId);
  const selectedRow = useRef<HTMLLIElement>(null);
  const [extra, setExtra] = useState<Notice>();
  const [selectionError, setSelectionError] = useState(false);
  const [tab, setTab] = useState<(typeof tabs)[number]>("All");
  const [severity, setSeverity] = useState("");
  const [showFilter, setShowFilter] = useState(false);

  useEffect(() => {
    if (!selectedId) return;
    setTab("All");
    setSeverity("");
    setSelectionError(false);
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId || !loaded || selectedInFeed) return;
    const controller = new AbortController();
    api.get<Notice>(`/notifications/${selectedId}`, { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setExtra(data); })
      .catch(() => { if (!controller.signal.aborted) setSelectionError(true); });
    return () => controller.abort();
  }, [selectedId, loaded, selectedInFeed]);

  const hasSelected = selectedInFeed || (extra !== undefined && extra.id === selectedId);
  useEffect(() => {
    if (selectedId && hasSelected) {
      selectedRow.current?.scrollIntoView?.({ block: "nearest" });
      selectedRow.current?.focus({ preventScroll: true });
    }
  }, [selectedId, hasSelected]);

  const notices = !selectedInFeed && extra && extra.id === selectedId ? [extra, ...items] : items;
  const visible = notices.filter((notice) =>
    notice.id === selectedId ||
    ((tab === "All" || (tab === "Unread" ? !notice.read : notice.category === tab)) &&
    (!severity || notice.severity === severity)),
  );

  async function readNotice(id: number) {
    if (await markRead(id)) setExtra((item) => item?.id === id ? { ...item, read: true } : item);
  }

  async function readAllNotices() {
    if (await markAll()) setExtra((item) => item && { ...item, read: true });
  }

  return (
    <section aria-labelledby="notifications-title" className="mx-auto max-w-4xl rounded-2xl border border-border bg-card text-foreground shadow-xl shadow-primary/10">
      <header className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 sm:px-6">
        <h1 id="notifications-title" className="flex items-center gap-2.5 text-xl font-semibold">
          <Bell size={21} aria-hidden="true" className="text-brand-purple" /> Notifications
        </h1>
        {unread > 0 && <span className="rounded-full bg-red-500/15 px-2.5 py-1 text-xs font-semibold text-red-300">{unread} unread</span>}
      </header>
      <div className="relative mx-5 mt-3 flex flex-wrap items-center justify-between gap-2 border-b border-border sm:mx-6">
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
                className={cn("rounded-md p-2 hover:bg-accent", severity ? "text-brand-purple" : "text-muted-foreground")}>
          <Filter size={17} aria-hidden="true" />
        </button>
        {showFilter && (
          <label className="absolute right-0 top-full z-10 mt-2 grid gap-2 rounded-lg border border-border bg-card p-3 text-xs shadow-lg">
            Severity
            <select className="rounded-md border border-border bg-card px-3 py-2 text-sm" value={severity}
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
      {actionError && <p role="alert" className="mx-5 mt-4 text-sm text-rose-200">Could not update notifications. Try again.</p>}
      {selectionError && <p role="alert" className="mx-5 mt-4 text-sm text-rose-200">That notification is unavailable.</p>}
      {!loaded && !error && <p role="status" className="px-6 py-10 text-center text-sm text-muted-foreground">Loading notifications…</p>}
      {loaded && !visible.length && <p className="px-6 py-12 text-center text-sm text-muted-foreground">
        {notices.length ? "No notifications match these filters." : "No notifications yet."}
      </p>}

      <ul aria-label="Notifications" className="mx-5 divide-y divide-border/80 sm:mx-6">
        {visible.map((notice) => {
          const { Icon, color } = styles[notice.kind] ?? styles.upload;
          const isUnread = !notice.read;
          return (
            <li key={notice.id} id={`notification-${notice.id}`} ref={notice.id === selectedId ? selectedRow : undefined}
                tabIndex={notice.id === selectedId ? -1 : undefined}
                className={cn("flex scroll-mt-16 items-start gap-3 py-6 sm:gap-4",
                  notice.id === selectedId && "rounded-xl bg-primary/10 ring-1 ring-inset ring-primary/50 outline-none")}>
              <span aria-hidden="true" className={cn("grid size-11 shrink-0 place-items-center rounded-xl border", color)}><Icon size={21} /></span>
              <div className="min-w-0 flex-1">
                <h2 className="break-words font-semibold">{notice.title}</h2>
                <p className="mt-1 break-words text-sm leading-relaxed text-foreground/85">{notice.description}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {notice.severity && <span className={cn("font-medium capitalize", ["critical", "high"].includes(notice.severity) ? "text-red-300" : "text-amber-200")}>{notice.severity}</span>}
                  <time dateTime={notice.timestamp} title={formatDateTime(notice.timestamp)}>
                    {relativeTime(notice.timestamp)}
                  </time>
                </div>
                <Link to={notice.to} onClick={() => { if (isUnread) void readNotice(notice.id); }} className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-brand-purple hover:underline">
                  {notice.action} <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </div>
              {isUnread && <div className="flex shrink-0 items-center gap-1.5">
                <span className="size-2 rounded-full bg-brand-purple"><span className="sr-only">Unread</span></span>
                <button type="button" onClick={() => void readNotice(notice.id)}
                        aria-label={`Mark ${notice.title} as read`}
                        className="rounded-md px-1.5 py-1 text-xs font-medium text-brand-purple hover:bg-accent">
                  Mark as read
                </button>
              </div>}
            </li>
          );
        })}
      </ul>

      {notices.length > 0 && <footer className="mx-5 flex flex-wrap justify-center gap-2 border-t border-border py-3 sm:mx-6">
        <button type="button" onClick={() => void readAllNotices()} disabled={!unread}
                className="rounded-md px-3 py-2 text-sm font-medium text-foreground hover:bg-accent disabled:text-muted-foreground disabled:hover:bg-transparent">
          Mark all as read
        </button>
        {hasMore && <button type="button" onClick={() => void loadMore()} disabled={loadingMore}
                            className="rounded-md px-3 py-2 text-sm font-medium text-brand-purple hover:bg-accent">
          {loadingMore ? "Loading…" : "Load older notifications"}
        </button>}
      </footer>}
    </section>
  );
}
