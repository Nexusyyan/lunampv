import { Minus, Square, X } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "../lib/ipc";
import { useI18n } from "../lib/i18n";
import { cn } from "../lib/cn";

interface WindowControlsProps {
  os: "macos" | "windows" | "linux";
  cinema?: boolean;
}

export function WindowControls({ os, cinema = false }: WindowControlsProps) {
  const { t } = useI18n();

  if (os === "macos") {
    return null;
  }

  const handleMinimize = async () => {
    if (!isTauriRuntime()) return;
    await getCurrentWindow().minimize();
  };

  const handleMaximize = async () => {
    if (!isTauriRuntime()) return;
    await getCurrentWindow().toggleMaximize();
  };

  const handleClose = async () => {
    if (!isTauriRuntime()) return;
    await getCurrentWindow().close();
  };

  const btnClass = cn(
    "inline-flex h-8 w-9 items-center justify-center rounded-[var(--radius-xs)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--luna-accent)]",
    cinema
      ? "text-[var(--cinema-text-secondary,var(--color-cinema-text-secondary))] hover:bg-[var(--cinema-surface-hover,rgba(255,255,255,0.12))] hover:text-[var(--cinema-text-primary,var(--color-cinema-text-primary))]"
      : "text-[var(--luna-text-secondary)] hover:bg-[var(--luna-surface-hover)] hover:text-[var(--luna-text-primary)]"
  );

  return (
    <div className="flex items-center gap-0.5 ml-1" data-tauri-drag-region="false">
      <button
        type="button"
        aria-label={t("titlebar.minimize")}
        onClick={() => void handleMinimize()}
        className={btnClass}
      >
        <Minus size={14} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        aria-label={t("titlebar.maximize")}
        onClick={() => void handleMaximize()}
        className={btnClass}
      >
        <Square size={12} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        aria-label={t("titlebar.closeWindow")}
        onClick={() => void handleClose()}
        className={cn(
          "inline-flex h-8 w-9 items-center justify-center rounded-[var(--radius-xs)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--luna-accent)]",
          cinema
            ? "text-[var(--cinema-text-secondary,var(--color-cinema-text-secondary))] hover:bg-[#dc2626] hover:text-white"
            : "text-[var(--luna-text-secondary)] hover:bg-[var(--luna-danger)] hover:text-white"
        )}
      >
        <X size={14} strokeWidth={1.75} />
      </button>
    </div>
  );
}
