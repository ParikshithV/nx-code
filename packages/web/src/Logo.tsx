import { useId } from 'react';

const STEM = 'M22 7.5C15.5 7.5 12.5 10.5 12.5 16V24.5';

/**
 * flocode mark (same drawing as the website's Logo.astro): a lowercase "f" drawn as a flow graph.
 * `animated` sends a pulse down the stem — used while the project is indexing.
 */
export function Logo({ size = 22, animated = false, glow = true }: { size?: number; animated?: boolean; glow?: boolean }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg className={`logo${glow ? ' glow' : ''}`} width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <defs>
        <linearGradient id={`${id}g`} x1="22" y1="7" x2="12" y2="25" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--brand-2)" />
          <stop offset="1" stopColor="var(--brand)" />
        </linearGradient>
      </defs>
      <path d="M7.5 16H20" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" opacity=".55" />
      <path d={STEM} stroke={`url(#${id}g)`} strokeWidth="2.6" fill="none" strokeLinecap="round" />
      <circle cx="12.5" cy="16" r="1.9" fill="var(--bg)" stroke="currentColor" strokeWidth="1.4" opacity=".9" />
      <circle cx="22.5" cy="7.5" r="3" fill="var(--brand-2)" />
      <circle cx="21.5" cy="16" r="2.4" fill="var(--brand-3)" />
      <circle cx="12.5" cy="25" r="3" fill="var(--brand)" />
      {animated ? (
        <circle className="logo-pulse" r="1.3" fill="#fff">
          <animateMotion dur="2.8s" repeatCount="indefinite" path={STEM} keyPoints="0;1;1" keyTimes="0;.55;1" calcMode="linear" />
          <animate attributeName="opacity" values="0;1;1;0;0" keyTimes="0;.08;.48;.55;1" dur="2.8s" repeatCount="indefinite" />
        </circle>
      ) : null}
    </svg>
  );
}
