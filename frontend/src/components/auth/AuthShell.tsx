import type { ReactNode } from "react";

interface Props {
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  compact?: boolean;
}

export default function AuthShell({
  title,
  subtitle,
  children,
  footer,
  compact = false,
}: Props) {
  return (
    <div className="auth-page relative min-h-screen overflow-hidden">
      <main className={compact
        ? "relative z-10 mx-auto grid min-h-screen w-full max-w-md items-center px-3 py-8 sm:px-6"
        : "relative z-10 mx-auto grid min-h-screen w-full max-w-6xl items-center gap-12 px-6 py-16 lg:grid-cols-2"}>
        {!compact && <section className="hidden lg:block">
          <p className="font-serif text-sm font-semibold uppercase tracking-[0.2em] text-brand-purple">
            Threat Radar
          </p>

          <p className="mt-3 font-display text-5xl leading-tight text-foreground xl:text-6xl">
            Hackers move different.
          </p>

          <p className="font-display text-5xl leading-tight text-brand-purple xl:text-6xl">
            So do we.
          </p>

          <p className="mt-6 font-serif text-base uppercase tracking-[0.12em] text-muted-foreground">
            Your digital world, guarded 24/7.
          </p>
        </section>}

        <section className={`w-full max-w-md justify-self-center rounded-2xl border border-border/50 bg-background/70 shadow-xl backdrop-blur-md ${compact ? "p-4 sm:p-6" : "p-6 lg:justify-self-end"}`}>
          <p className="font-serif text-sm font-semibold uppercase tracking-wider">
            SentinelSIEM
          </p>

          <p className="font-serif text-sm uppercase tracking-wider text-muted-foreground">
            Security Intelligence Platform
          </p>

          <p className="mt-3 font-serif text-sm text-brand-purple">
            Your security era starts here.
          </p>

          <h1 className="mt-6 font-serif text-3xl font-medium tracking-tight">
            {title}
          </h1>

          {subtitle && (
            <p className="mt-1 text-sm text-muted-foreground">
              {subtitle}
            </p>
          )}

          <div className="mt-6">{children}</div>

          {footer && (
            <div className="mt-6 text-center text-sm text-muted-foreground">
              {footer}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
