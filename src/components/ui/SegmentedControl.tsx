import { cn } from "../../lib/cn";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  tone?: "surface" | "cinema";
  className?: string;
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  tone = "surface",
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn(
        "inline-flex items-center p-0.5 rounded-[var(--radius-md)] border",
        tone === "cinema"
          ? "bg-white/6 border-white/12"
          : "bg-[var(--luna-surface-subtle)] border-[var(--luna-border)]",
        className
      )}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(opt.value)}
            className={cn(
              "px-2.5 py-1 text-[12.5px] font-medium leading-[1.3] rounded-[var(--radius-sm)] cursor-pointer select-none whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--luna-accent)]",
              tone === "cinema"
                ? selected
                  ? "bg-white/18 text-[var(--color-cinema-text-primary)]"
                  : "text-[var(--color-cinema-text-secondary)] hover:text-[var(--color-cinema-text-primary)]"
                : selected
                  ? "bg-[var(--luna-surface)] text-[var(--luna-text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                  : "text-[var(--luna-text-muted)] hover:text-[var(--luna-text-primary)]"
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
