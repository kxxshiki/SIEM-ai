
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  depth: number;
  phase: number;
}

interface Palette {
  dot: string;
  line: string;
  pulse: string;
  dotAlpha: number;
  lineAlpha: number;
  glow: number;
  pulseAlpha: number;
}

const PALETTE: Palette = {
  dot: "223, 197, 255",
  line: "174, 125, 255",
  pulse: "245, 225, 255",
  dotAlpha: 0.95,
  lineAlpha: 0.66,
  glow: 13,
  pulseAlpha: 0.96,
};

export default function ParticleNetworkBackground({
  className,
  animate,
}: {
  className?: string;
  /** Force animation on/off; reduced-motion preferences are respected by default. */
  animate?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");

    if (!canvas || !ctx) return;

    const motionQuery = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    );

    let width = 1;
    let height = 1;
    let linkDist = 150;
    let particles: Particle[] = [];
    let raf = 0;
    let last = 0;
    let running = false;
    let resizeTimer = 0;
    let animationTime = 0;
    const pointer = { x: 0, y: 0 };
    const parallax = { x: 0, y: 0 };

    const motionDisabled = () => animate === false || (motionQuery.matches && animate !== true);

    const makeParticle = (): Particle => {
      const direction = Math.random() * Math.PI * 2;
      const depth = Math.random();
      const speed = 11 + depth * 19;
      return {
        x: Math.random() * width,
        y: Math.random() * height,
        vx: Math.cos(direction) * speed,
        vy: Math.sin(direction) * speed,
        r: 1.1 + Math.random() * 1.5,
        depth,
        phase: Math.random() * Math.PI * 2,
      };
    };

    const resize = () => {
      width = Math.max(window.innerWidth, 1);
      height = Math.max(window.innerHeight, 1);

      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      linkDist = width < 640 ? 112 : 172;

      // Responsive particle density, capped to protect performance.
      const density = width < 640 ? 14000 : 11000;
      const target = Math.round(
        Math.min(100, Math.max(30, (width * height) / density)),
      );

      if (particles.length > target) {
        particles.length = target;
      }

      while (particles.length < target) {
        particles.push(makeParticle());
      }

      for (const particle of particles) {
        particle.x = Math.min(Math.max(particle.x, 0), width);
        particle.y = Math.min(Math.max(particle.y, 0), height);
      }
    };

    const draw = (time = animationTime) => {
      const palette = PALETTE;

      ctx.clearRect(0, 0, width, height);
      ctx.lineWidth = 1;

      const maxDistanceSquared = linkDist * linkDist;
      const points = particles.map((particle) => {
        const wave = time * 0.001 + particle.phase;
        const depth = 0.2 + particle.depth * 0.8;
        return {
          x: particle.x + (parallax.x * 36 + Math.cos(wave) * 26) * depth,
          y: particle.y + (parallax.y * 28 + Math.sin(wave) * 32) * depth,
          r: particle.r * (0.55 + depth * 0.65),
          depth,
        };
      });

      // Draw connections between nearby particles.
      for (let i = 0; i < points.length; i++) {
        const a = points[i];
        let firstNeighbor: typeof a | undefined;
        let drewFacet = false;

        for (let j = i + 1; j < points.length; j++) {
          const b = points[j];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const distanceSquared = dx * dx + dy * dy;

          if (distanceSquared < maxDistanceSquared) {
            const distance = Math.sqrt(distanceSquared);
            const alpha =
              (1 - distance / linkDist) * palette.lineAlpha * (a.depth + b.depth) / 2;

            if (i % 3 === 0 && !drewFacet && distance < linkDist * 0.8) {
              if (!firstNeighbor) {
                firstNeighbor = b;
              } else if (Math.hypot(firstNeighbor.x - b.x, firstNeighbor.y - b.y) < linkDist * 0.8) {
                ctx.fillStyle = `rgba(${palette.line}, ${alpha * 0.35})`;
                ctx.beginPath();
                ctx.moveTo(a.x, a.y);
                ctx.lineTo(firstNeighbor.x, firstNeighbor.y);
                ctx.lineTo(b.x, b.y);
                ctx.fill();
                drewFacet = true;
              }
            }

            ctx.strokeStyle = `rgba(${palette.line}, ${alpha.toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();

            // A moving signal pulse gives the network a live data-flow feel.
            if ((i * 13 + j * 7) % 9 === 0) {
              const progress = (time * 0.00065 + ((i * 17 + j * 31) % 100) / 100) % 1;
              ctx.fillStyle = `rgba(${palette.pulse}, ${palette.pulseAlpha})`;
              ctx.shadowColor = `rgba(${palette.pulse}, 0.9)`;
              ctx.shadowBlur = 7;
              ctx.beginPath();
              ctx.arc(a.x - dx * progress, a.y - dy * progress, 1.7, 0, Math.PI * 2);
              ctx.fill();
              ctx.shadowBlur = 0;
            }
          }
        }
      }

      // Draw glowing purple nodes.
      ctx.shadowColor = `rgba(${palette.dot}, 0.75)`;
      ctx.shadowBlur = palette.glow;

      for (const particle of points) {
        ctx.fillStyle = `rgba(${palette.dot}, ${palette.dotAlpha * particle.depth})`;
        ctx.beginPath();
        ctx.arc(particle.x, particle.y, particle.r, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.shadowBlur = 0;
    };

    const moveParticles = (dt: number) => {
      for (const particle of particles) {
        particle.x += particle.vx * dt;
        particle.y += particle.vy * dt;

        if (particle.x < 0 || particle.x > width) {
          particle.vx *= -1;
          particle.x = Math.min(Math.max(particle.x, 0), width);
        }

        if (particle.y < 0 || particle.y > height) {
          particle.vy *= -1;
          particle.y = Math.min(Math.max(particle.y, 0), height);
        }
      }
    };

    const stop = () => {
      running = false;
      cancelAnimationFrame(raf);
      raf = 0;
    };

    const frame = (time: number) => {
      if (!running || document.hidden || motionDisabled()) {
        stop();
        return;
      }

      if (time - last >= 33) {
        const dt = Math.min((time - last) / 1000, 0.1);
        last = time;
        animationTime += dt * 1000;
        const ease = 1 - Math.exp(-5 * dt);
        parallax.x += (pointer.x - parallax.x) * ease;
        parallax.y += (pointer.y - parallax.y) * ease;
        moveParticles(dt);
        draw(animationTime);
      }

      raf = requestAnimationFrame(frame);
    };

    const start = () => {
      if (running || document.hidden || motionDisabled()) return;

      running = true;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        draw();
        start();
      }
    };

    const onMotionChange = () => {
      if (motionDisabled()) {
        stop();
        parallax.x = 0;
        parallax.y = 0;
        draw();
      } else {
        start();
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch" || motionDisabled()) return;
      pointer.x = (event.clientX / width) * 2 - 1;
      pointer.y = (event.clientY / height) * 2 - 1;
    };

    const resetPointer = () => {
      pointer.x = 0;
      pointer.y = 0;
    };

    const onResize = () => {
      window.clearTimeout(resizeTimer);

      resizeTimer = window.setTimeout(() => {
        resize();
        draw();

        if (!motionDisabled()) start();
      }, 120);
    };

    resize();
    draw();
    start();

    document.addEventListener("visibilitychange", onVisibilityChange);
    motionQuery.addEventListener("change", onMotionChange);
    window.addEventListener("resize", onResize);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", resetPointer);

    return () => {
      stop();
      window.clearTimeout(resizeTimer);

      document.removeEventListener("visibilitychange", onVisibilityChange);
      motionQuery.removeEventListener("change", onMotionChange);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", resetPointer);

    };
  }, [animate]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={cn(
        "pointer-events-none fixed inset-0 z-0 h-screen w-screen",
        className,
      )}
      style={{
        pointerEvents: "none",
        background: "radial-gradient(ellipse at 85% 0%, #210d4d 0%, transparent 57%), radial-gradient(ellipse at 20% 70%, #120c2a 0%, transparent 65%), #070613",
      }}
    />
  );
}
