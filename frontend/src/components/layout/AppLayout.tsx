import { Suspense, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  Bell, BrainCircuit, CheckCircle2, FileText, LayoutDashboard, LogOut, Menu,
  MessageSquare, Network, Shield, ShieldCheck, Upload, UserCheck, MailWarning,
  Settings, type LucideIcon,
} from "lucide-react";
import Brand from "@/components/Brand";
import PageSkeleton from "@/components/PageSkeleton";
import SpamAlertNotice, { useSpamAlerts } from "@/components/SpamAlertNotice";
import { useAuth } from "@/context/AuthContext";
import { cn } from "@/lib/utils";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end: boolean;
}

const USER_NAV_ITEMS: NavItem[] = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/alerts", label: "Security Alerts", icon: Bell, end: false },
  { to: "/upload-logs", label: "Upload Logs", icon: Upload, end: false },
  { to: "/spam", label: "Spam", icon: MailWarning, end: false },
  { to: "/reports", label: "Reports", icon: FileText, end: false },
  { to: "/threat-graph", label: "Graph Visualisation", icon: Network, end: false },
  { to: "/settings", label: "Account Preference", icon: Settings, end: false },
  { to: "/feedback", label: "Feedback", icon: MessageSquare, end: false },
  { to: "/notifications", label: "Notification", icon: Bell, end: false },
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
  const [open, setOpen] = useState(false);
  const { user, logout, showWelcome, dismissWelcome } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const isSpamPage = location.pathname.startsWith("/spam");
  const navItems = user?.role === "admin"
    ? [{ ...STAFF_NAV_ITEMS[0], to: "/admin/dashboard", end: false },
      { to: "/admin/approvals", label: "User Management", icon: UserCheck, end: false },
      { ...STAFF_NAV_ITEMS[1] },
      { ...STAFF_NAV_ITEMS[2], to: "/admin/security-alerts" },
      { to: "/spam/spam-alerts", label: "Spam Alerts", icon: MailWarning, end: false },
      ...STAFF_NAV_ITEMS.slice(3),
      { to: "/admin/settings", label: "System Settings", icon: Settings, end: false },
      ]
    : user?.role === "analyst" ? STAFF_NAV_ITEMS : USER_NAV_ITEMS;
  const spam = useSpamAlerts(user);

  const handleLogout = () => {
    logout();
    navigate("/login");
  };

  return (
    <div className="min-h-screen">
      {/* Top bar */}
      <header className="fixed inset-x-0 top-0 z-40 flex h-14 items-center gap-3 border-b bg-card/95 px-4">
        <button
          type="button"
          aria-label="Toggle menu"
          onClick={() => setOpen((o) => !o)}
          className="rounded-md p-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Menu size={20} />
        </button>

        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-primary to-brand-purple">
            <Shield size={15} className="text-white" />
          </div>
          <Brand className="text-[15px]" />
        </div>

        <div className="flex-1" />

        <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-500 opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-green-500" />
          </span>
          Live
        </div>

        <div className="flex items-center gap-2 rounded-md border bg-background px-2.5 py-1">
          <div className="flex h-6 w-6 items-center justify-center rounded-full bg-gradient-to-br from-primary to-brand-purple text-[11px] font-bold text-white">
            {user?.username?.[0]?.toUpperCase()}
          </div>
          <span className="hidden text-sm font-medium sm:inline">{user?.username}</span>
          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-primary">
            {user?.role}
          </span>
        </div>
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
              onClick={() => setOpen(false)}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-colors",
                  isActive
                    ? "bg-primary/10 font-semibold text-primary"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                )
              }
            >
              <Icon size={16} aria-hidden="true" />
              {label}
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
        <div className={cn("mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6", isSpamPage && "max-w-none px-0 py-0")}>
          <Suspense fallback={<PageSkeleton />}>
            <Outlet context={spam} />
          </Suspense>
        </div>
      </main>

      {!showWelcome && spam.unread.length > 0 && (
        <SpamAlertNotice count={spam.unread.length} onReview={() => {
          const latest = spam.unread[0];
          spam.acknowledge();
          navigate(`/spam/spam-alerts?alert=${latest.id}`);
        }} />
      )}

      {showWelcome && (
        <div className="fixed inset-0 z-[100] grid place-items-center bg-slate-950/80 p-5 backdrop-blur-lg">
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
            <div className="rounded-2xl border border-purple-400/20 bg-[#0b1020]/95 px-7 py-8 shadow-[0_24px_80px_rgba(0,0,0,0.55)] sm:px-10">
              <p className="text-xs font-bold uppercase tracking-[0.24em] text-cyan-300">SIEM AI · Welcome</p>
              <h1 id="welcome-title" className="mt-4 text-3xl font-bold tracking-tight text-white sm:text-4xl">
                Secured the spot
              </h1>
              <p id="welcome-description" className="mx-auto mt-4 max-w-md text-base leading-relaxed text-slate-300 sm:text-lg">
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
