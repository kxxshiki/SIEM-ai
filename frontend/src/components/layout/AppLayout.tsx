import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Bell, BrainCircuit, CheckCircle2, FileText, LayoutDashboard, LogOut, Menu,
  MessageSquare, Network, Shield, ShieldCheck, Upload, UserCheck, MailWarning,
  RefreshCw, Settings, type LucideIcon,
} from "lucide-react";
import Brand from "@/components/Brand";
import PageSkeleton from "@/components/PageSkeleton";
import ProfileDropdown from "@/components/layout/ProfileDropdown";
import SpamAlertNotice, { useSpamAlerts } from "@/components/SpamAlertNotice";
import NotificationPopup from "@/components/NotificationPopup";
import { NotificationProvider, useNotifications } from "@/context/NotificationContext";
import { PortalTimelineProvider, portalSessionKey } from "@/context/PortalTimeline";
import { OperationNotificationProvider } from "@/context/OperationNotificationContext";
import { useOperationNotifications } from "@/context/OperationNotificationContext";
import { useAuth } from "@/context/AuthContext";
import { cn } from "@/lib/utils";
import { portalPreloads, preloadAIAnalysis, preloadReports } from "@/lib/prefetch";
import { startUploadQueue, useUploadQueue } from "@/lib/uploadQueue";
import { PageRefreshContext, type RefreshTask } from "@/lib/pageRefresh";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end: boolean;
}

const USER_NAV_ITEMS: NavItem[] = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/upload-logs", label: "Upload Logs", icon: Upload, end: false },
  { to: "/alerts", label: "Security Alerts", icon: Bell, end: false },
  { to: "/spam", label: "Spam", icon: MailWarning, end: false },
  { to: "/reports", label: "Reports", icon: FileText, end: false },
  { to: "/threat-graph", label: "Graph Visualisation", icon: Network, end: false },
  { to: "/settings", label: "Account Preference", icon: Settings, end: false },
  { to: "/feedback", label: "Feedback", icon: MessageSquare, end: false },
  { to: "/notifications", label: "Notifications", icon: Bell, end: false },
];

const STAFF_NAV_ITEMS: NavItem[] = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/upload-logs", label: "Log Management", icon: Upload, end: false },
  { to: "/alerts", label: "Security Alerts", icon: Bell, end: false },
  { to: "/ai-analysis", label: "AI Analysis", icon: BrainCircuit, end: false },
  { to: "/mitre", label: "MITRE ATT&CK", icon: ShieldCheck, end: false },
  { to: "/detection-rules", label: "Detection Rules", icon: Shield, end: false },
  { to: "/reports", label: "Reports & Analytics", icon: FileText, end: false },
];

export default function AppLayout() {
  const { user } = useAuth();
  const session = portalSessionKey();
  return <PortalTimelineProvider key={session} session={session}>
    <OperationNotificationProvider key={`operations:${session}`}>
      <NotificationProvider key={session} enabled={user?.role === "user" || user?.role === "admin"} session={session}>
        <PortalLayout />
      </NotificationProvider>
    </OperationNotificationProvider>
  </PortalTimelineProvider>;
}

function PortalLayout() {
  const [open, setOpen] = useState(false);
  const { user, logout, showWelcome, dismissWelcome, refreshUser } = useAuth();
  const operationNotice = useOperationNotifications();
  const { unread, markAll } = useNotifications();
  const navigate = useNavigate();
  const { key: locationKey, pathname } = useLocation();
  const refreshTasks = useRef(new Set<RefreshTask>());
  const [refreshState, setRefreshState] = useState<{ key: string; status: "pending" | "failed" }>();
  const registerRefresh = useCallback((task: RefreshTask) => {
    refreshTasks.current.add(task);
    return () => { refreshTasks.current.delete(task); };
  }, []);
  const navItems = user?.role === "admin"
    ? [{ ...STAFF_NAV_ITEMS[0], to: "/admin/dashboard", end: false },
      { to: "/admin/approvals", label: "User Management", icon: UserCheck, end: false },
      { ...STAFF_NAV_ITEMS[1] },
      { ...STAFF_NAV_ITEMS[2], to: "/admin/security-alerts" },
      { to: "/spam/spam-alerts", label: "Spam Alerts", icon: MailWarning, end: false },
      ...STAFF_NAV_ITEMS.slice(3),
      { to: "/admin/feedback", label: "Feedback", icon: MessageSquare, end: false },
      { to: "/admin/settings", label: "System Settings", icon: Settings, end: false },
      ]
    : user?.role === "analyst" ? STAFF_NAV_ITEMS : USER_NAV_ITEMS;
  const spam = useSpamAlerts(user);
  const refreshing = refreshState?.key === locationKey && refreshState.status === "pending";

  async function refreshPage() {
    if (refreshing) return;
    const run = { key: locationKey, status: "pending" } as const;
    setRefreshState(run);
    const tasks = [...refreshTasks.current];
    if (pathname.startsWith("/spam")) tasks.push(spam.refresh);
    if (!tasks.length) tasks.push(refreshUser);
    const results = await Promise.allSettled(tasks.map(async (task) => task()));
    const failed = results.some((result) => result.status === "rejected" || result.value === false);
    setRefreshState((current) => current === run
      ? failed ? { key: locationKey, status: "failed" } : undefined
      : current);
  }
  const transferring = useUploadQueue().filter((file) => file.state === "queued" || file.state === "uploading").length;
  useEffect(() => {
    if (user?.role === "admin") void preloadReports().catch(() => undefined);
    if (user?.role !== "admin" && user?.role !== "analyst") return;
    const timer = window.setTimeout(() => { void preloadAIAnalysis().catch(() => undefined); }, 350);
    return () => window.clearTimeout(timer);
  }, [user?.role]);
  useEffect(() => { startUploadQueue(); }, [user?.username, user?.role]);

  const handleLogout = () => {
    logout();
    navigate("/login");
  };

  return (
    <div className="min-h-screen">
      {/* Top bar */}
      <header className="fixed inset-x-0 top-0 z-[45] flex h-14 items-center gap-3 border-b bg-card px-4">
        <button
          type="button"
          aria-label="Toggle menu"
          onClick={() => setOpen((o) => !o)}
          className="relative rounded-md p-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Menu size={20} />
          {unread > 0 && <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-brand-purple">
            <span className="sr-only">{unread} unread notifications</span>
          </span>}
        </button>

        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-brand-purple">
            <Shield size={15} className="text-white" />
          </div>
          <Brand className="text-[15px]" />
        </div>

        <div className="flex-1" />

        {(user?.role === "user" || (user?.role === "admin" && unread > 0)) && <NavLink
          to={user.role === "admin" ? "/admin/feedback" : "/notifications"}
          onClick={() => { if (user.role === "admin") void markAll(); }}
          aria-label={user.role === "admin" ? "New feedback notifications" : "Notification centre"}
          className={cn("relative rounded-md p-2 hover:bg-accent", unread > 0 ? "bg-primary/10 text-brand-purple" : "text-muted-foreground")}>
          <Bell size={18} aria-hidden="true" />
          {unread > 0 && <span className="absolute right-1 top-1 size-2 rounded-full bg-brand-purple" aria-label={String(unread)} />}
        </NavLink>}

        {user?.role === "admin" && <button type="button" aria-label="Refresh page data"
          aria-busy={refreshing} disabled={refreshing} onClick={() => void refreshPage()}
          className="inline-flex items-center gap-1.5 rounded-md p-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-60">
          <RefreshCw size={16} aria-hidden="true" className={refreshing ? "animate-spin" : ""} />
          <span className="hidden sm:inline">Refresh data</span>
        </button>}

        {transferring > 0 && <NavLink to="/upload-logs" className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs text-primary" aria-label={`View upload queue, ${transferring} files`}>
          <Upload size={14} aria-hidden="true" /><span>{transferring}</span>
        </NavLink>}

        <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-500 opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-green-500" />
          </span>
          Live
        </div>

        {user && (user.role === "admin" || user.role === "user") ? <ProfileDropdown user={user} onSignOut={handleLogout} /> :
        <div className="flex items-center gap-2 rounded-md border bg-card px-2.5 py-1">
          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-gradient-to-br from-primary to-brand-purple text-[11px] font-bold text-white">
            {user?.username?.[0]?.toUpperCase()}
          </div>
          <span className="hidden text-sm font-medium sm:inline">{user?.username}</span>
          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-primary">
            {user?.role}
          </span>
        </div>}
      </header>

      {/* Dark overlay behind the open sidebar */}
      {open && (
        <div
          onClick={() => setOpen(false)}
          className="fixed inset-0 top-14 z-30 bg-black/50"
          aria-hidden="true"
        />
      )}

      {/* Slide-in sidebar */}
      <aside
        className={cn(
          "fixed bottom-0 left-0 top-14 z-40 flex w-64 flex-col border-r bg-card transition-transform duration-200",
          open ? "translate-x-0" : "-translate-x-full"
        )}
      >
        <p className="px-5 pb-2 pt-5 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
          NAVIGATION
        </p>
        <nav className="flex-1 space-y-1 overflow-y-auto px-3">
          {navItems.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              onPointerEnter={() => { void portalPreloads[to]?.().catch(() => undefined); }}
              onFocus={() => { void portalPreloads[to]?.().catch(() => undefined); }}
              onClick={() => {
                setOpen(false);
                if (to === "/admin/feedback" && unread > 0) void markAll();
              }}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-colors",
                  isActive || ((to === "/notifications" || to === "/admin/feedback") && unread > 0)
                    ? "bg-primary/10 font-semibold text-primary"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                )
              }
            >
              <Icon size={16} aria-hidden="true" />
              {label}
              {(to === "/notifications" || to === "/admin/feedback") && unread > 0 && (
                <span className="ml-auto rounded-full bg-primary/20 px-2 py-0.5 text-xs text-brand-purple"
                      aria-label={`${unread} unread notifications`}>{unread}</span>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="border-t p-3">
          <button
            type="button"
            onClick={handleLogout}
            className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-red-500 transition-colors hover:bg-red-500/10"
          >
            <LogOut size={16} />
            Logout
          </button>
        </div>
      </aside>

      {/* Page content */}
      <main className="pt-14">
        <div className={cn("mx-auto w-full min-w-0 px-4 py-6 sm:px-6", user?.role === "analyst" ? "max-w-[1400px]" : "min-h-[calc(100vh-3.5rem)]")}>
          {refreshState?.key === locationKey && refreshState.status === "failed" &&
            <p role="alert" className="mb-3 text-sm text-rose-300">Some page data could not be refreshed. Try again.</p>}
          <PageRefreshContext.Provider value={user?.role === "admin" ? registerRefresh : null}>
            <Suspense fallback={<PageSkeleton />}>
              <Outlet context={spam} />
            </Suspense>
          </PageRefreshContext.Provider>
        </div>
      </main>

      {!showWelcome && !operationNotice.active && user?.role === "user" && <NotificationPopup onOpen={() => setOpen(false)} />}
      {!showWelcome && !operationNotice.active && user?.role === "admin" && spam.unread.length > 0 && (
        <SpamAlertNotice count={spam.unread.length} onReview={() => {
          const latest = spam.unread[0];
          spam.acknowledge();
          navigate(`/spam/spam-alerts?alert=${latest.id}`);
        }} />
      )}

      {showWelcome && (
        <div className="fixed inset-0 z-[100] grid place-items-center bg-black/70 p-5">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="welcome-title"
            aria-describedby="welcome-description"
            className="w-full max-w-xl text-center"
          >
            <div className="mx-auto mb-5 flex h-24 w-24 items-center justify-center rounded-full border-[5px] border-cyan-400 text-cyan-300 shadow-[0_0_42px_rgba(34,211,238,0.28)]">
              <CheckCircle2 size={52} strokeWidth={2.4} aria-hidden="true" />
            </div>
            <div className="rounded-2xl border border-purple-400/20 bg-card px-7 py-8 shadow-[0_24px_80px_rgba(0,0,0,0.55)] sm:px-10">
              <p className="text-xs font-bold uppercase tracking-[0.24em] text-cyan-300">SIEM AI · Welcome</p>
              <h1 id="welcome-title" className="mt-4 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                Secured the spot
              </h1>
              <p id="welcome-description" className="mx-auto mt-4 max-w-md text-base leading-relaxed text-muted-foreground sm:text-lg">
                All systems green. Let&apos;s get to work, Admin.
              </p>
              <button
                type="button"
                onClick={dismissWelcome}
                className="mt-7 inline-flex min-h-12 items-center justify-center rounded-xl bg-gradient-to-r from-cyan-400 to-sky-400 px-8 text-base font-bold text-slate-950 shadow-[0_0_28px_rgba(34,211,238,0.25)] transition hover:-translate-y-0.5 hover:from-cyan-300 hover:to-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-200 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950"
              >
                Enter workspace
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
