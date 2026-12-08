import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Bell, X } from "lucide-react";
import { useNotifications } from "@/context/NotificationContext";
import { cn, formatDateTime } from "@/lib/utils";

const DISPLAY_MS = 8000;

export default function NotificationPopup({ onOpen }: { onOpen: () => void }) {
  const { popup } = useNotifications();
  return popup && <Popup key={popup.id} onOpen={onOpen} />;
}

function Popup({ onOpen }: { onOpen: () => void }) {
  const { popup, dismiss, actionError } = useNotifications();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const id = popup?.id;
  const critical = popup?.severity === "critical";
  useEffect(() => {
    if (!id || critical || hovered || focused || actionError) return;
    const timer = window.setTimeout(() => void dismiss(id), DISPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [id, critical, hovered, focused, actionError, dismiss]);

  if (!popup) return null;
  return (
    <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center p-4">
      <aside aria-label="New notification" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
             onFocus={() => setFocused(true)} onBlur={(event) => {
               if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
             }}
             className={cn("pointer-events-auto relative w-full max-w-md rounded-2xl border bg-card shadow-2xl",
               critical ? "border-red-500/60 shadow-red-500/15" : "border-border shadow-primary/15")}>
        <Link to={`/notifications?notice=${popup.id}`} onClick={() => { onOpen(); void dismiss(popup.id); }}
              className="block rounded-2xl p-5 pr-12 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <div role={critical ? "alert" : "status"} className="flex gap-3">
            <Bell size={20} aria-hidden="true" className={cn("mt-0.5 shrink-0",
              critical ? "text-red-400" : popup.severity === "high" ? "text-orange-300" : "text-brand-purple")} />
            <div className="min-w-0">
              <p className="font-semibold">{popup.title}</p>
              <p className="mt-1 break-words text-sm text-muted-foreground">{popup.description}</p>
              <time className="mt-2 block text-xs text-muted-foreground" dateTime={popup.timestamp}>{formatDateTime(popup.timestamp)}</time>
              <span className="mt-2 block text-sm font-medium text-brand-purple">Open in Notifications</span>
            </div>
          </div>
        </Link>
        <button type="button" aria-label={critical ? "Acknowledge popup" : "Dismiss popup"}
                onClick={() => void dismiss(popup.id)}
                className="absolute right-3 top-3 rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground">
          <X size={17} aria-hidden="true" />
        </button>
        {actionError && <p role="alert" className="px-5 pb-3 text-xs text-rose-300">Could not update the notification. Try again.</p>}
      </aside>
    </div>
  );
}
