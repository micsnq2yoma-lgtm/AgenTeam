/**
 * AnimatedBrandMark — Official AgenTeam brand mark (`assets/brand/agenteam-mark.svg`)
 * with subtle pure-CSS micro-animations (staggered blinking eyes + gentle breathing hop).
 *
 * Geometry is taken verbatim from `src/renderer/assets/brand/agenteam-mark.svg`
 * (`viewBox="0 0 32 32"`). Motion is automatically disabled under
 * `@media (prefers-reduced-motion: reduce)` in `index.css`.
 */
import { memo } from 'react';

interface AnimatedBrandMarkProps {
  /** Outer badge pixel size (defaults to 72px matching the welcome hero spec). */
  size?: 'md' | 'lg';
  className?: string;
}

const AnimatedBrandMark = memo(function AnimatedBrandMark({
  size = 'lg',
  className = '',
}: AnimatedBrandMarkProps) {
  const boxClass = size === 'md' ? 'h-14 w-14 rounded-2xl' : 'h-[72px] w-[72px] rounded-[22px]';
  const svgSize = size === 'md' ? 34 : 44;

  return (
    <div
      className={`agenteam-welcome-logo-glow inline-flex items-center justify-center select-none ${boxClass} ${className}`.trim()}
      aria-hidden="true"
      data-testid="animated-brand-mark"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 32 32"
        width={svgSize}
        height={svgSize}
        focusable="false"
      >
        <g
          className="stroke-[var(--ink)]"
          strokeWidth="2.2"
          strokeLinecap="round"
          fill="none"
        >
          <line x1="16" y1="9" x2="7.5" y2="23.5" />
          <line x1="16" y1="9" x2="24.5" y2="23.5" />
          <line x1="7.5" y1="23.5" x2="24.5" y2="23.5" />
        </g>
        <rect x="11" y="3.5" width="10" height="10" rx="3" fill="#E3876A" />
        <rect x="2.5" y="18.5" width="10" height="10" rx="3" className="fill-[var(--ink)]" />
        <rect x="19.5" y="18.5" width="10" height="10" rx="3" className="fill-[var(--ink)]" />
        <g className="agenteam-brand-eye-lead">
          <rect x="13.6" y="7" width="1.6" height="3" rx="0.5" fill="#FFFFFF" />
          <rect x="16.8" y="7" width="1.6" height="3" rx="0.5" fill="#FFFFFF" />
        </g>
        <g className="agenteam-brand-eye-left">
          <rect x="5.1" y="22" width="1.6" height="3" rx="0.5" className="fill-[var(--paper-elevated)]" />
          <rect x="8.3" y="22" width="1.6" height="3" rx="0.5" className="fill-[var(--paper-elevated)]" />
        </g>
        <g className="agenteam-brand-eye-right">
          <rect x="22.1" y="22" width="1.6" height="3" rx="0.5" className="fill-[var(--paper-elevated)]" />
          <rect x="25.3" y="22" width="1.6" height="3" rx="0.5" className="fill-[var(--paper-elevated)]" />
        </g>
      </svg>
    </div>
  );
});

export default AnimatedBrandMark;
