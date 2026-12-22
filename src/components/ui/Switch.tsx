import { cn } from "../../lib/cn";

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
}

export function Switch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
  className,
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--luna-accent)]",
        checked
          ? "bg-[var(--luna-accent)] border-transparent"
          : "bg-[var(--luna-surface-subtle)] border-[var(--luna-border-strong)]",
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "luna-fast-transition inline-block h-3.5 w-3.5 rounded-full shadow-xs",
          checked
            ? "translate-x-[17px] bg-[var(--luna-on-accent)]"
            : "translate-x-[2px] bg-[var(--luna-text-muted)]"
        )}
      />
    </button>
  );
}
