import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import {
  PluginSlotIcon,
  PluginSlotMount,
  resolvePluginDescription,
  resolvePluginName,
  resolveSlotLabel,
} from "../components/PluginSlotHost";
import { useI18n } from "../lib/i18n";
import { useTheme } from "../lib/theme";
import type { PluginRecord } from "../types/ipc";
import type { RegisteredPluginSlot } from "../types/plugin";

interface PluginLaunchModalProps {
  slot: RegisteredPluginSlot | null;
  plugin?: PluginRecord | null;
  onClose: () => void;
  onSlotBadgeChange?: (slotId: string, badge: string | undefined) => void;
}

export function PluginLaunchModal({
  slot,
  plugin,
  onClose,
  onSlotBadgeChange,
}: PluginLaunchModalProps) {
  const { t, locale } = useI18n();
  const { resolved: theme } = useTheme();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const open = Boolean(slot);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === "function") {
          dialog.showModal();
        } else {
          dialog.setAttribute("open", "true");
        }
        dialog.focus({ preventScroll: true });
      }
    } else if (dialog.open) {
      if (typeof dialog.close === "function") {
        dialog.close();
      } else {
        dialog.removeAttribute("open");
      }
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = "";
      onClose();
    };

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e) && dialog.open) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("close", handleClose);
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      dialog.addEventListener("pointerdown", onPointerDown);
      dialog.addEventListener("pointerup", onPointerUp);
    }
    return () => {
      dialog.removeEventListener("close", handleClose);
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, [onClose]);

  const title = slot ? (plugin ? resolvePluginName(plugin, locale) : resolveSlotLabel(slot)) : "";
  const subtitle = plugin ? resolvePluginDescription(plugin, locale) : "";

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      data-theme={theme}
      data-testid="home-plugin-modal"
      aria-labelledby="luna-plugin-launch-title"
      {...({ closedby: "any" } as Record<string, string>)}
      className="luna-dialog luna-dialog-plugin"
    >
      <header className="shrink-0 px-5 pt-5 pb-3.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          {slot && (
            <span className="luna-plugin-modal-icon w-9 h-9 shrink-0 rounded-[11px] flex items-center justify-center">
              <PluginSlotIcon name={slot.icon} size={17} />
            </span>
          )}
          <div className="min-w-0 flex flex-col gap-0.5">
            <h1
              id="luna-plugin-launch-title"
              className="m-0 text-[16px] leading-[1.25] font-semibold tracking-[-0.02em] text-[var(--luna-text-primary)] truncate"
            >
              {title}
            </h1>
            {subtitle && (
              <p className="m-0 text-[12px] leading-[1.35] text-[var(--luna-text-muted)] truncate">
                {subtitle}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          title={t("common.close")}
          className="luna-plugin-modal-close w-7 h-7 shrink-0 rounded-full flex items-center justify-center border-0 cursor-pointer"
        >
          <X size={14} strokeWidth={2} />
        </button>
      </header>

      <div className="min-h-0 overflow-y-auto luna-scroll px-5 pb-5 pt-0.5">
        {slot && (
          <PluginSlotMount
            slot={slot}
            locale={locale}
            theme={theme}
            surface="dialog"
            onBadgeChange={onSlotBadgeChange}
          />
        )}
      </div>
    </dialog>
  );
}
