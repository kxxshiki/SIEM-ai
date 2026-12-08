import type { ReactNode } from "react";

interface Props {
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  compact?: boolean;
  registration?: boolean;
}

export default function AuthShell({
  title,
  subtitle,
  children,
  footer,
  compact = false,
  registration = false,
}: Props) {
  return (
    <div className="auth-page relative min-h-screen overflow-hidden">
      <main className={registration
        ? "relative z-10 mx-auto grid min-h-screen min-h-[100svh] w-full items-center px-4 py-8 lg:w-4/5 lg:max-w-[1176px] lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-8 lg:px-0"
        : compact
        ? "relative z-10 mx-auto grid min-h-screen w-full max-w-md items-center px-3 py-8 sm:px-6"
        : "relative z-10 mx-auto grid min-h-screen w-full max-w-6xl items-center gap-12 px-6 py-16 lg:grid-cols-2"}>
        {!compact && <section className={registration ? "hidden w-fit justify-self-center lg:block" : "hidden lg:block"}>
          <p className="font-serif text-sm font-semibold uppercase tracking-[0.2em] text-brand-purple">
            Threat Radar
          </p>

          {registration ? (
            <p className="mt-3 font-display text-[clamp(2.75rem,3.6vw,3.5rem)] leading-none text-foreground">
              Hackers move<br />
              different.<br />
              <span className="text-brand-purple">So do we.</span>
            </p>
          ) : (
            <>
              <p className="mt-3 font-display text-5xl leading-tight text-foreground xl:text-6xl">
                Hackers move different.
              </p>
              <p className="font-display text-5xl leading-tight text-brand-purple xl:text-6xl">
                So do we.
              </p>
            </>
          )}

          <p className={`mt-6 text-base uppercase tracking-[0.12em] text-muted-foreground ${registration ? "" : "font-serif"}`}>
            Your digital world, guarded 24/7.
          </p>
        </section>}

        <section className={`w-full justify-self-center rounded-2xl border shadow-xl ${registration
          ? "max-w-[400px] border-border bg-card p-5 sm:p-6"
          : `max-w-md border-border bg-card ${compact ? "p-4 sm:p-6" : "p-6 lg:justify-self-end"}`}`}>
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
