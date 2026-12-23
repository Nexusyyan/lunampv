import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PluginRuntime, resolveRelativeModulePath } from "../lib/plugin-runtime";
import type { PluginRecord } from "../types/ipc";

function makeRuntime() {
  const toasts: string[] = [];
  const openedTabs: string[] = [];
  const runtime = new PluginRuntime({
    onShowToast: (msg) => toasts.push(msg),
    onOpenDrawerTab: (id) => openedTabs.push(id),
    onCloseDrawer: () => {},
  });
  return { runtime, toasts, openedTabs };
}

describe("PluginRuntime SDK v1", () => {
  it("resolves relative ES module specifiers cleanly", () => {
    expect(resolveRelativeModulePath("index.js", "./helper.js")).toBe("helper.js");
    expect(resolveRelativeModulePath("sub/index.js", "../shared/util.js")).toBe("shared/util.js");
  });

  it("loads multi-file ES module plugins, freezes ctx, mounts slots, and cleans up on disable", async () => {
    const { runtime, toasts } = makeRuntime();
    const record: PluginRecord = {
      id: "multi-test",
      name: "Multi Module Test",
      version: "1.0.0",
      description: "Test plugin",
      author: "LunaMPV",
      api_version: "1.0",
      entry: "index.js",
      slots: ["inspector-tab", "toolbar-action"],
      capabilities: ["mpv", "storage"],
      granted_capabilities: ["mpv", "storage"],
      enabled: true,
      builtin: false,
      root_dir: "plugins/multi-test",
      bundled_files: ["index.js", "helper.js"],
      declared_locales: {},
      locales: {
        en: { "panel.title": "Inspector Panel" },
        "zh-CN": { "panel.title": "Test Panel ZH" },
      },
      module_sources: {
        "helper.js": `export function greet(name) { return "Hello " + name; }`,
        "index.js": `
          import { greet } from "./helper.js";
          export function activate(ctx) {
            if (!Object.isFrozen(ctx)) {
              throw new Error("ctx must be frozen");
            }
            ctx.ui.showToast(greet(ctx.pluginId), "success");
            ctx.ui.setTrayStatus({ text: "Active Room", active: true });
            const unreg = ctx.ui.registerSlot("inspector-tab", {
              id: "multi-panel",
              title: "Fallback",
              titleKey: "panel.title",
              mount(container, api) {
                container.textContent = api.t("panel.title");
                return () => { container.textContent = ""; };
              }
            });
            return () => {
              unreg();
              ctx.ui.setTrayStatus(null);
            };
          }
        `,
      },
    };

    await runtime.syncPlugins([record]);
    expect(runtime.isLoaded("multi-test")).toBe(true);
    expect(runtime.getPluginError("multi-test")).toBeUndefined();
    expect(toasts).toEqual(["Hello multi-test"]);
    expect(runtime.getActiveTrayStatus()).toBe("Active Room");

    const tabs = runtime.getSlots("inspector-tab");
    expect(tabs).toHaveLength(1);
    expect(tabs[0].id).toBe("multi-panel");
    expect(tabs[0].translate("panel.title")).toBe("Inspector Panel");

    const el = document.createElement("div");
    const unmount = tabs[0].mount?.(el, {
      getLocale: () => "en",
      getTheme: () => "dark",
      t: tabs[0].translate,
      onUpdate: () => () => {},
      setBadge: () => {},
    });
    expect(el.textContent).toBe("Inspector Panel");
    if (typeof unmount === "function") unmount();
    expect(el.textContent).toBe("");

    // Disabling unloads plugin and cleans up slots + tray status
    await runtime.syncPlugins([{ ...record, enabled: false }]);
    expect(runtime.isLoaded("multi-test")).toBe(false);
    expect(runtime.getSlots("inspector-tab")).toHaveLength(0);
    expect(runtime.getActiveTrayStatus()).toBeNull();
  });

  it("tracks slot active state via updateSlot and resolves plugin slot icon for tray status", async () => {
    const { runtime } = makeRuntime();
    const record: PluginRecord = {
      id: "active-toolbar-test",
      name: "Active Toolbar Test",
      version: "1.0.0",
      description: "Test toolbar active toggle",
      author: "LunaMPV",
      api_version: "1.0",
      entry: "index.js",
      slots: ["toolbar-action"],
      capabilities: [],
      granted_capabilities: [],
      enabled: true,
      builtin: true,
      root_dir: "plugins/active-toolbar-test",
      bundled_files: ["index.js"],
      declared_locales: {},
      module_sources: {
        "index.js": `
          export function activate(ctx) {
            let on = false;
            ctx.ui.registerSlot("toolbar-action", {
              id: "toggle-btn",
              title: "Toggle",
              icon: "sparkles",
              active: false,
              onClick() {
                on = !on;
                ctx.ui.updateSlot("toggle-btn", { active: on });
              }
            });
            ctx.ui.setTrayStatus({ text: "Shader Active", active: true });
          }
        `,
      },
    };

    await runtime.syncPlugins([record]);
    const before = runtime.getSlotById("toggle-btn");
    expect(before?.active).toBe(false);
    expect(runtime.getActiveTrayStatusInfo()).toEqual({
      text: "Shader Active",
      icon: "sparkles",
    });

    await before?.onClick?.();
    expect(runtime.getSlotById("toggle-btn")?.active).toBe(true);
  });

  it("isolates plugin activation errors and rejects undeclared slot registration", async () => {
    const { runtime } = makeRuntime();
    const badPlugin: PluginRecord = {
      id: "bad-slot",
      name: "Bad Slot Plugin",
      version: "0.1.0",
      description: "Attempts undeclared slot",
      author: "Test",
      api_version: "1.0",
      entry: "index.js",
      slots: ["toolbar-action"],
      capabilities: [],
      granted_capabilities: [],
      enabled: true,
      builtin: false,
      root_dir: "plugins/bad-slot",
      bundled_files: ["index.js"],
      declared_locales: {},
      module_sources: {
        "index.js": `
          export function activate(ctx) {
            ctx.ui.registerSlot("hud-overlay", { id: "illegal", title: "Illegal" });
          }
        `,
      },
    };

    await runtime.syncPlugins([badPlugin]);
    expect(runtime.isLoaded("bad-slot")).toBe(false);
    expect(runtime.getPluginError("bad-slot")).toContain("undeclared slot");
    expect(runtime.getSlots("hud-overlay")).toHaveLength(0);
  });

  it("routes WebSocket message and close events to plugin listeners", async () => {
    const { runtime } = makeRuntime();
    const received = vi.fn();
    const closed = vi.fn();

    const wsPlugin: PluginRecord = {
      id: "ws-test",
      name: "WS Test",
      version: "0.1.0",
      description: "WS event routing",
      author: "Test",
      api_version: "1.0",
      entry: "index.js",
      slots: [],
      capabilities: ["ws"],
      granted_capabilities: ["ws"],
      enabled: true,
      builtin: false,
      root_dir: "plugins/ws-test",
      bundled_files: ["index.js"],
      declared_locales: {},
      module_sources: {
        "index.js": `
          export function activate(ctx) {
            globalThis.__wsHandlers = {
              unsubMsg: ctx.ws.onMessage("room-1", (msg) => globalThis.__wsOnMsg(msg)),
              unsubClose: ctx.ws.onClose("room-1", (reason) => globalThis.__wsOnClose(reason)),
            };
          }
        `,
      },
    };

    (globalThis as Record<string, unknown>).__wsOnMsg = received;
    (globalThis as Record<string, unknown>).__wsOnClose = closed;

    await runtime.syncPlugins([wsPlugin]);
    runtime.handleWsMessage({ plugin_id: "ws-test", conn_id: "room-1", data: '{"type":"pong"}' });
    expect(received).toHaveBeenCalledWith('{"type":"pong"}');

    runtime.handleWsClosed({ plugin_id: "ws-test", conn_id: "room-1", reason: "eof" });
    expect(closed).toHaveBeenCalledWith("eof");
  });

  it("loads and mounts bundled first-party plugins cleanly when present", async () => {
    const pluginsDir = path.resolve(process.cwd(), "plugins");
    if (!fs.existsSync(pluginsDir)) return;
    const records: PluginRecord[] = [];
    for (const dirent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const dir = path.join(pluginsDir, dirent.name);
      const manifestPath = path.join(dir, "plugin.json");
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const moduleSources: Record<string, string> = {};
      for (const file of fs.readdirSync(dir)) {
        if ((file.endsWith(".js") || file.endsWith(".mjs")) && !file.endsWith(".test.mjs")) {
          moduleSources[file] = fs.readFileSync(path.join(dir, file), "utf8");
        }
      }
      const entry = String(manifest.entry ?? "index.js");
      if (!(entry in moduleSources)) continue;
      const locales: Record<string, Record<string, string>> = {};
      for (const [lang, rel] of Object.entries(
        (manifest.locales ?? {}) as Record<string, string>
      )) {
        const localePath = path.join(dir, rel);
        if (fs.existsSync(localePath)) {
          locales[lang] = JSON.parse(fs.readFileSync(localePath, "utf8")) as Record<
            string,
            string
          >;
        }
      }
      const caps = (manifest.capabilities ?? []) as PluginRecord["capabilities"];
      records.push({
        id: String(manifest.id),
        name: String(manifest.name),
        version: String(manifest.version),
        description: String(manifest.description ?? ""),
        author: String(manifest.author ?? "LunaMPV"),
        api_version: String(manifest.apiVersion ?? manifest.api_version ?? "1.0"),
        entry,
        slots: (manifest.slots ?? []) as PluginRecord["slots"],
        capabilities: caps,
        granted_capabilities: caps,
        enabled: true,
        builtin: true,
        root_dir: dir,
        bundled_files: Object.keys(moduleSources),
        declared_locales: (manifest.locales ?? {}) as Record<string, string>,
        module_sources: moduleSources,
        locales,
      });
    }

    if (records.length === 0) return;
    const { runtime } = makeRuntime();
    await runtime.syncPlugins(records);
    for (const rec of records) {
      expect(runtime.getPluginError(rec.id), `Plugin ${rec.id} failed`).toBeUndefined();
      expect(runtime.isLoaded(rec.id)).toBe(true);
    }
    expect(runtime.getSlots("inspector-tab").length).toBeGreaterThanOrEqual(records.length);
    for (const slot of runtime.getSlots("inspector-tab")) {
      const container = document.createElement("div");
      const cleanup = slot.mount?.(container, {
        getLocale: () => "en",
        getTheme: () => "dark",
        t: slot.translate,
        onUpdate: () => () => {},
        setBadge: () => {},
      });
      expect(container.childNodes.length).toBeGreaterThan(0);
      if (typeof cleanup === "function") cleanup();
    }
    runtime.disposeAll();
  });
});
