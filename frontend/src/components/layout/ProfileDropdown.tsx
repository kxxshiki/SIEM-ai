import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, LogOut, Settings, Shield, UserRound, X } from "lucide-react";
import type { User } from "@/types";
import "./ProfileDropdown.css";

const actions = [
  { to: "/settings/information", title: "My Profile", detail: "Personal information and permissions", Icon: UserRound },
  { to: "/settings", title: "Account Preferences", detail: "Account settings and connections", Icon: Settings },
  { to: "/settings/security", title: "Account Security", detail: "Password and sign-in sessions", Icon: Shield },
];

export default function ProfileDropdown({ user, onSignOut }: { user: User; onSignOut: () => void }) {
  const [mode, setMode] = useState<"hover" | "pinned" | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const name = user.full_name?.trim() || user.username?.trim() || "Account";
  const words = name.split(/\s+/);
  const initials = (words.length > 1 ? `${Array.from(words[0])[0]}${Array.from(words[words.length - 1])[0]}`
    : Array.from(name).slice(0, 2).join("")).toLocaleUpperCase();
  const open = mode !== null;

  function closeAndFocus() {
    setMode(null);
    trigger.current?.focus();
  }

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setMode(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (root.current?.contains(document.activeElement)) {
        event.preventDefault();
        trigger.current?.focus();
      }
      setMode(null);
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div ref={root} className="relative shrink-0"
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") setMode((current) => current === "hover" ? null : current);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setMode(null);
      }}>
      <button ref={trigger} type="button" aria-label="Account profile" aria-expanded={open} aria-controls={panelId}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") setMode((current) => current ?? "hover");
        }}
        onClick={(event) => setMode((current) => current === "pinned" || (current === "hover" && event.detail === 0) ? null : "pinned")}
        className="grid size-9 place-items-center rounded-lg border border-border bg-black transition-colors hover:bg-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        <span aria-hidden="true" className="grid size-7 place-items-center rounded-full bg-neutral-800 text-[11px] font-semibold text-white">{initials}</span>
      </button>

      <div hidden={!open} className="absolute right-0 top-full z-50 w-[min(21rem,calc(100vw-2rem))] pt-2">
        <section id={panelId} aria-label="Account profile" className="profile-dropdown max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-xl border border-white/10 bg-[#080808] text-neutral-100 shadow-2xl shadow-black/60">
          <div className="relative flex gap-3 border-b border-white/10 p-4 pr-11">
            <span aria-hidden="true" className="relative grid size-12 shrink-0 place-items-center rounded-full bg-neutral-800 text-sm font-semibold">
              {initials}<span className="absolute bottom-0 right-0 size-3 rounded-full border-2 border-[#080808] bg-emerald-400" />
            </span>
            <div className="min-w-0">
              <p className="break-words text-base font-semibold leading-tight">{name}</p>
              {user.email && <p className="mt-0.5 break-all text-xs text-neutral-400">{user.email}</p>}
              <span className="mt-2 inline-block rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">{user.role}</span>
              <p className="mt-2 flex items-center gap-1.5 text-xs text-neutral-400">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-emerald-400" /> Active now · Current session
              </p>
            </div>
            <button type="button" aria-label="Close profile dropdown" onClick={closeAndFocus}
              className="absolute right-3 top-3 rounded p-1 text-neutral-400 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
              <X size={17} aria-hidden="true" />
            </button>
          </div>
          <nav aria-label="Account actions" className="divide-y divide-white/10 px-3 py-1">
            {actions.map(({ to, title, detail, Icon }) => (
              <Link key={to} to={to} onClick={() => setMode(null)}
                className="group flex items-center gap-3 rounded px-2 py-3.5 transition-colors hover:bg-white/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary">
                <Icon size={18} aria-hidden="true" className="shrink-0 text-neutral-400" />
                <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{title}</span><span className="block text-xs text-neutral-400">{detail}</span></span>
                <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-neutral-500 group-hover:text-neutral-300" />
              </Link>
            ))}
            <button type="button" onClick={onSignOut}
              className="my-1 flex min-h-11 w-full items-center gap-3 rounded px-2 text-left text-sm font-medium text-red-400 transition-colors hover:bg-red-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-red-400">
              <LogOut size={18} aria-hidden="true" /> Sign Out
            </button>
          </nav>
        </section>
      </div>
    </div>
  );
}
