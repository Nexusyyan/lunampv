import { CheckCircle2, Info, AlertTriangle, XCircle } from "lucide-react";
import type { ToastTone } from "../../types/plugin";
import { cn } from "../../lib/cn";
import { useTheme } from "../../lib/theme";

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  group?: string;
}

interface ToastHostProps {
  toasts: ToastItem[];
  cinema?: boolean;
}

export function ToastHost({ toasts, cinema = false }: ToastHostProps) {
  const { resolved: theme } = useTheme();
  if (toasts.length === 0) return null;
  const darkCinema = cinema && theme === "dark";

  return (
    <div
      aria-live="polite"
      className={cn(
        "fixed z-50 left-1/2 -translate-x-1/2 flex flex-col items-center gap-2 pointer-events-none",
        cinema ? "top-14" : "bottom-6"
      )}
    >
      {toasts.map((toast) => {
        const isDanger = toast.tone === "danger" || toast.tone === "error";
        const Icon =
          toast.tone === "success"
            ? CheckCircle2
            : toast.tone === "warning"
              ? AlertTriangle
              : isDanger
                ? XCircle
                : Info;
        return (
          <div
            key={toast.id}
            className={cn(
              "flex items-center gap-2 px-3.5 py-2 rounded-[var(--radius-pill)] text-[12.5px] font-medium border",
              darkCinema
                ? "luna-cinema-popover text-[var(--color-cinema-text-primary)]"
                : cinema
                  ? "bg-[rgba(255,255,255,0.92)] border-[rgba(15,23,42,0.12)] text-[var(--color-light-text-primary)] shadow-[0_10px_28px_rgba(15,23,42,0.18)] backdrop-blur-[16px]"
                  : "luna-surface shadow-[var(--luna-popover-shadow)]"
            )}
          >
            <Icon
              size={14}
              className={cn(
                "shrink-0",
                toast.tone === "success" &&
                  (darkCinema ? "text-[var(--color-dark-success)]" : "text-[var(--luna-success)]"),
                toast.tone === "warning" &&
                  (darkCinema ? "text-[var(--color-dark-warning)]" : "text-[var(--luna-warning)]"),
                isDanger &&
                  (darkCinema ? "text-[var(--color-dark-danger)]" : "text-[var(--luna-danger)]"),
                toast.tone === "info" &&
                  (darkCinema ? "text-[var(--color-dark-accent)]" : "text-[var(--luna-accent)]")
              )}
            />
            <span className="max-w-[420px] truncate">{toast.message}</span>
          </div>
        );
      })}
    </div>
  );
}
