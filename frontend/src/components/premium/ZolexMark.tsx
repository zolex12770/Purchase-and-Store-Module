/**
 * p9: the ZOLEX monogram — a champagne "Z" with a gold spark, drawn for the rose-metal tile
 * of the sidebar brand and the loading screen (styles/premium.css .brand-mark, .lux-boot-mark).
 */
export function ZolexMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="zx-mark-ink" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#fde4d0" />
        </linearGradient>
      </defs>
      <path d="M8.5 9h15L8.5 23h15" fill="none" stroke="url(#zx-mark-ink)" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M25.6 4.6l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z" fill="#fde68a" />
    </svg>
  );
}
