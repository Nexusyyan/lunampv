import type { SVGProps } from "react";

export interface BrandLogoProps extends SVGProps<SVGSVGElement> {
  size?: number;
  variant?: "mono" | "tile";
}

/**
 * LunaMPV Crescent Play geometric mark.
 * - `mono`: monochrome currentColor silhouette for titlebars and compact controls.
 * - `tile`: full Light Frost squircle tile for About, Empty State, and Splash surfaces.
 */
export function BrandLogo({
  size = 24,
  variant = "mono",
  className,
  ...rest
}: BrandLogoProps) {
  if (variant === "tile") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={className}
        aria-hidden="true"
        {...rest}
      >
        <defs>
          <linearGradient id="lunampv-tile-bg" x1="8" y1="6" x2="56" y2="60" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#E5ECF7" />
          </linearGradient>
          <linearGradient id="lunampv-tile-moon" x1="16" y1="14" x2="46" y2="54" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#1E293B" />
            <stop offset="100%" stopColor="#334155" />
          </linearGradient>
          <linearGradient id="lunampv-tile-play" x1="35" y1="22" x2="51" y2="42" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#3B82F6" />
            <stop offset="100%" stopColor="#1D4ED8" />
          </linearGradient>
        </defs>
        <rect
          x="4"
          y="4"
          width="56"
          height="56"
          rx="14"
          fill="url(#lunampv-tile-bg)"
          stroke="rgba(15, 23, 42, 0.10)"
          strokeWidth="1.2"
        />
        <path
          d="M38.87 13.64A19.60 19.60 0 1 0 47.35 44.19A16.00 16.00 0 1 1 38.87 13.64Z"
          fill="url(#lunampv-tile-moon)"
        />
        <path
          d="M34.75 23.88C34.75 22.19 36.56 21.19 38.00 22.00L48.38 28.50C49.69 29.31 49.69 31.19 48.38 32.00L38.00 38.50C36.56 39.38 34.75 38.31 34.75 36.62V23.88Z"
          fill="url(#lunampv-tile-play)"
        />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      {...rest}
    >
      <path
        d="M38.87 10.64A22.50 22.50 0 1 0 48.60 45.71A18.36 18.36 0 1 1 38.87 10.64Z"
        fill="currentColor"
      />
      <path
        d="M35.2 22.8C35.2 20.9 37.3 19.7 38.9 20.7L51.1 28.3C52.6 29.2 52.6 31.4 51.1 32.3L38.9 39.9C37.3 40.9 35.2 39.7 35.2 37.8V22.8Z"
        fill="currentColor"
        opacity="0.88"
      />
    </svg>
  );
}
