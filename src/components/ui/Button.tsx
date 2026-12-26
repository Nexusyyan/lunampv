import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "cinema";
export type ButtonSize = "sm" | "md" | "icon";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
}

export function Button({
  variant = "secondary",
  size = "md",
  active = false,
  className,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex items-center justify-center gap-2 font-medium select-none cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--luna-accent)]",
        "text-[12.5px] leading-[1.3]",
        size === "sm" && "h-7 px-2.5 rounded-[var(--radius-sm)]",
        size === "md" && "h-9 px-3.5 rounded-[var(--radius-md)]",
        size === "icon" && "h-8 w-8 rounded-[var(--radius-sm)] p-0",
        variant === "primary" &&
          "bg-[var(--luna-accent)] text-[var(--luna-on-accent)] hover:bg-[var(--luna-accent-hover)]",
        variant === "secondary" &&
          "bg-[var(--luna-surface)] text-[var(--luna-text-primary)] border border-[var(--luna-border)] hover:bg-[var(--luna-surface-hover)] hover:border-[var(--luna-border-strong)]",
        variant === "ghost" &&
          "bg-transparent text-[var(--luna-text-secondary)] hover:bg-[var(--luna-surface-hover)] hover:text-[var(--luna-text-primary)]",
        variant === "danger" &&
          "bg-[var(--luna-danger)] text-[var(--luna-on-accent)] hover:opacity-90",
        variant === "cinema" &&
          (active
            ? "bg-[var(--cinema-surface-active,rgba(255,255,255,0.18))] text-[var(--cinema-accent,var(--color-dark-accent))]"
            : "bg-transparent text-[var(--cinema-text-primary,var(--color-cinema-text-primary))] hover:bg-[var(--cinema-surface-hover,rgba(255,255,255,0.12))]"),
        active &&
          variant === "ghost" &&
          "bg-[var(--luna-surface-hover)] text-[var(--luna-text-primary)]",
        className
      )}
      {...props}
    />
  );
}
