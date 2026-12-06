import { Activity, Ban, BarChart3, ChevronRight, FileClock, Inbox, Link2, List, Mail, MapPin, ScanSearch, ShieldAlert } from "lucide-react";
import { NavLink, Navigate, useLocation, useOutletContext } from "react-router-dom";
import type { useSpamAlerts } from "@/components/SpamAlertNotice";
import { cn, formatDateTime } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

const sections = [
  { id: "overview", label: "Spam Overview", icon: Activity },
  { id: "email-monitoring", label: "Email Monitoring", icon: Mail },
  { id: "spam-analysis", label: "Spam Analysis", icon: ScanSearch },
  { id: "ip-tracking", label: "IP Address Tracking", icon: MapPin },
  { id: "spam-logs", label: "Spam Logs", icon: List },
  { id: "spam-alerts", label: "Spam Alerts", icon: ShieldAlert },
  { id: "url-analysis", label: "URL Analysis", icon: Link2 },
  { id: "blocked-senders", label: "Blocked Sender List", icon: Ban },
  { id: "spam-analytics", label: "Spam Analytics", icon: BarChart3 },
  { id: "reports", label: "Reports & History", icon: FileClock },
];

const sectionDescriptions: Record<string, string> = {
  overview: "Spam metrics, trends, and recent activity will appear here when real spam events are available.",
  "email-monitoring": "Monitored email events will appear here after spam data is ingested.",
  "spam-analysis": "Spam classifications and detection signals will appear here when there are events to analyze.",
  "ip-tracking": "IP addresses identified in spam events will appear here.",
  "spam-logs": "Spam detection logs will appear here after data is ingested.",
  "spam-alerts": "Unresolved spam alerts will appear here when they are generated.",
  "url-analysis": "URLs found in spam events will appear here.",
  "blocked-senders": "Blocked senders will appear here when sender data is available.",
  "spam-analytics": "Spam analytics and charts will appear here when enough real data is available.",
  reports: "Generated spam reports will appear here when report data is available.",
};

function EmptyState({ section }: { section: string }) {
  return (
    <Card className="border-border/80 bg-card/70 shadow-none backdrop-blur-md">
      <CardContent className="flex min-h-72 flex-col items-center justify-center p-8 text-center">
        <div className="mb-4 rounded-2xl bg-primary/10 p-4 text-primary"><Inbox size={25} aria-hidden="true" /></div>
        <h2 className="text-lg font-semibold">{section === "spam-alerts" ? "No open spam alerts" : "No spam data yet"}</h2>
        <p className="mt-2 max-w-lg text-sm leading-relaxed text-muted-foreground">
          {sectionDescriptions[section] ?? sectionDescriptions.overview}
        </p>
        <p className="mt-3 text-xs text-muted-foreground">
          Upload spam log files or connect a live spam log source to populate this section.
        </p>
      </CardContent>
    </Card>
  );
}

function OverviewSections({ alertCount }: { alertCount: number }) {
  return (
    <div className="grid auto-rows-fr gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {sections.filter((section) => section.id !== "overview").map(({ id, label, icon: Icon }) => (
        <NavLink key={id} to={`/spam/${id}`} className="block rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Card className="flex h-full flex-col border-border/80 bg-card/70 shadow-lg shadow-primary/5 backdrop-blur-md hover:bg-card/90">
            <CardHeader className="flex-row items-center gap-3 space-y-0 pb-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/15 text-brand-purple"><Icon size={19} aria-hidden="true" /></span>
              <CardTitle className="min-w-0 flex-1 text-base leading-snug">{label}</CardTitle>
              <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-muted-foreground" />
            </CardHeader>
            <CardContent className="text-sm leading-relaxed text-muted-foreground">
              {id === "spam-alerts" && alertCount > 0
                ? `${alertCount} open spam ${alertCount === 1 ? "alert" : "alerts"} to review.`
                : sectionDescriptions[id]}
            </CardContent>
          </Card>
        </NavLink>
      ))}
    </div>
  );
}

export default function Spam() {
  const location = useLocation();
  const spam = useOutletContext<ReturnType<typeof useSpamAlerts> | undefined>();
  const selectedAlert = new URLSearchParams(location.search).get("alert");
  const path = location.pathname.replace(/\/$/, "");
  if (path === "/spam") return <Navigate to="/spam/overview" replace />;

  const requestedSection = path.split("/").at(-1) ?? "overview";
  const section = sections.some((item) => item.id === requestedSection) ? requestedSection : "overview";
  const title = sections.find((item) => item.id === section)?.label ?? "Spam Overview";

  return (
    <div className="space-y-5">
      <header>
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>Security</span><ChevronRight size={14} aria-hidden="true" /><span className="text-brand-purple">Spam protection</span>
        </div>
        <h1 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">{title}</h1>
      </header>
      <div className="grid items-start gap-4 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-5">
        <aside className="rounded-2xl border border-border/80 bg-card/70 p-2 shadow-lg shadow-primary/5 backdrop-blur-md sm:p-3 lg:sticky lg:top-20">
          <nav className="grid grid-cols-2 gap-1 sm:grid-cols-3 lg:grid-cols-1" aria-label="Spam sections">
            {sections.map(({ id, label, icon: Icon }) => (
              <NavLink
                key={id}
                to={`/spam/${id}`}
                className={({ isActive }) => cn(
                  "flex min-h-11 items-center gap-2 rounded-lg border border-transparent px-2.5 py-2 text-sm font-medium leading-snug transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:gap-3 lg:px-3 lg:text-base",
                  isActive ? "border-primary/25 bg-primary/15 text-brand-purple" : "text-foreground/80 hover:bg-accent/70 hover:text-foreground"
                )}
              >
                <Icon size={18} aria-hidden="true" className="shrink-0" /><span>{label}</span>
              </NavLink>
            ))}
          </nav>
        </aside>
        <section aria-label={title} className="min-w-0">
          {section === "overview" ? <OverviewSections alertCount={spam?.alerts.length ?? 0} /> : section === "spam-alerts" && spam?.alerts.length ? (
            <ul aria-label="Open spam alerts" className="space-y-4">
              {spam.alerts.map((alert) => (
                <li key={alert.id}>
                  <Card className={cn("border-border/80 bg-card/70 backdrop-blur-md", String(alert.id) === selectedAlert && "border-amber-400/70 ring-1 ring-amber-400/30")}>
                    <CardHeader className="flex-row items-start gap-3 space-y-0 pb-3">
                      <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-amber-500/15 text-amber-300"><ShieldAlert size={19} aria-hidden="true" /></span>
                      <div className="min-w-0 flex-1">
                        <CardTitle className="break-words text-lg leading-snug">{alert.alert_type}</CardTitle>
                        <p className="mt-1 text-sm text-muted-foreground">#{alert.id}</p>
                      </div>
                      <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-sm capitalize text-amber-300">{alert.severity}</span>
                    </CardHeader>
                    <CardContent className="space-y-3 text-sm">
                      {alert.description && <p className="break-words leading-relaxed">{alert.description}</p>}
                      <p className="flex flex-wrap gap-x-4 gap-y-1 border-t border-border/80 pt-3 text-muted-foreground">
                        <time dateTime={alert.created_at}>{formatDateTime(alert.created_at)}</time>
                        {alert.ip_address && <span>Source IP {alert.ip_address}</span>}
                        <span>{alert.status.replace(/_/g, " ")}</span>
                      </p>
                    </CardContent>
                  </Card>
                </li>
              ))}
            </ul>
          ) : section === "spam-alerts" && (spam?.loading || spam?.error) ? (
            <Card className="bg-card/70 backdrop-blur-md"><p className="p-5 text-sm text-muted-foreground" role={spam.error ? "alert" : "status"}>{spam.error ? "Could not load spam alerts." : "Loading spam alerts…"}</p></Card>
          ) : <EmptyState section={section} />}
        </section>
      </div>
    </div>
  );
}
