import { useEffect, useRef, useState } from "react";
import {
  Activity,
  Film,
  Globe,
  MessageSquare,
  Puzzle,
  Radio,
  Sliders,
  Sparkles,
  Tv,
  Users,
} from "lucide-react";
import { cn } from "../lib/cn";
import { useI18n } from "../lib/i18n";
import type { Locale, PluginRecord, ResolvedTheme } from "../types/ipc";
import type {
  PluginMountSurface,
  PluginSlotMountApi,
  RegisteredPluginSlot,
} from "../types/plugin";

export function PluginSlotIcon({ name, size = 15 }: { name?: string; size?: number }) {
  switch (name) {
    case "sparkles":
      return <Sparkles size={size} strokeWidth={1.75} />;
    case "users":
      return <Users size={size} strokeWidth={1.75} />;
    case "message-square":
      return <MessageSquare size={size} strokeWidth={1.75} />;
    case "sliders":
      return <Sliders size={size} strokeWidth={1.75} />;
    case "globe":
      return <Globe size={size} strokeWidth={1.75} />;
    case "radio":
      return <Radio size={size} strokeWidth={1.75} />;
    case "tv":
      return <Tv size={size} strokeWidth={1.75} />;
    case "film":
      return <Film size={size} strokeWidth={1.75} />;
    case "activity":
      return <Activity size={size} strokeWidth={1.75} />;
    default:
      return <Puzzle size={size} strokeWidth={1.75} />;
  }
}

export function resolvePluginName(plugin: PluginRecord, locale: Locale): string {
  const dict = plugin.locales?.[locale];
  if (dict?.["plugin.name"]) return dict["plugin.name"];
  if (dict?.title) return dict.title;
  const enDict = plugin.locales?.en;
  if (enDict?.["plugin.name"]) return enDict["plugin.name"];
  return plugin.name;
}

export function resolvePluginDescription(plugin: PluginRecord, locale: Locale): string {
  const dict = plugin.locales?.[locale];
  if (dict?.["plugin.description"]) return dict["plugin.description"];
  const enDict = plugin.locales?.en;
  if (enDict?.["plugin.description"]) return enDict["plugin.description"];
  return plugin.description;
}

export function resolveSlotLabel(slot: RegisteredPluginSlot): string {
  if (slot.titleKey) {
    const translated = slot.translate(slot.titleKey);
    if (translated !== slot.titleKey) return translated;
  }
  return slot.title;
}

export function resolveSlotDescription(slot: RegisteredPluginSlot): string | undefined {
  if (slot.descriptionKey) {
    const translated = slot.translate(slot.descriptionKey);
    if (translated !== slot.descriptionKey) return translated;
  }
  return slot.description;
}

interface PluginSlotMountProps {
  slot: RegisteredPluginSlot;
  locale: Locale;
  theme: ResolvedTheme;
  surface?: PluginMountSurface;
  onBadgeChange?: (slotId: string, badge: string | undefined) => void;
  className?: string;
}

export function PluginSlotMount({
  slot,
  locale,
  theme,
  surface = "cinema",
  onBadgeChange,
  className,
}: PluginSlotMountProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const listenersRef = useRef(
    new Set<(state: { locale: Locale; theme: ResolvedTheme; surface?: PluginMountSurface }) => void>()
  );
  const latestRef = useRef({ locale, theme, surface, translate: slot.translate });
  const [mountError, setMountError] = useState<string | null>(null);

  latestRef.current = { locale, theme, surface, translate: slot.translate };

  useEffect(() => {
    for (const cb of listenersRef.current) {
      try {
        cb({ locale, theme, surface });
      } catch {
        // Isolate plugin update listener failure
      }
    }
  }, [locale, theme, surface]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !slot.mount) return;
    el.innerHTML = "";
    setMountError(null);

    const api: PluginSlotMountApi = {
      getLocale: () => latestRef.current.locale,
      getTheme: () => latestRef.current.theme,
      getSurface: () => latestRef.current.surface,
      t: (key, vars) => latestRef.current.translate(key, vars),
      onUpdate: (cb) => {
        listenersRef.current.add(cb);
        return () => {
          listenersRef.current.delete(cb);
        };
      },
      setBadge: (badge) => {
        onBadgeChange?.(slot.id, badge);
      },
    };

    let cleanup: void | (() => void);
    try {
      cleanup = slot.mount(el, api);
    } catch (err) {
      setMountError(err instanceof Error ? err.message : String(err));
    }

    return () => {
      listenersRef.current.clear();
      if (typeof cleanup === "function") {
        try {
          cleanup();
        } catch {
          // Isolate plugin unmount cleanup failure
        }
      }
      el.innerHTML = "";
    };
  }, [slot.id, slot.pluginId, slot.mount, onBadgeChange]);

  if (mountError) {
    return (
      <div className="p-3 rounded-[var(--radius-sm)] border border-[var(--color-dark-danger)]/40 bg-[var(--color-dark-danger)]/10 text-[12px] text-[var(--color-dark-danger)]">
        {t("plugin.slotError", { id: slot.pluginId, message: mountError })}
      </div>
    );
  }

  return <div ref={containerRef} className={cn("luna-plugin-root", className)} />;
}
