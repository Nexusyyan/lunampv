import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

interface PreviewPluginPayload {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  api_version: string;
  entry: string;
  slots: string[];
  capabilities: string[];
  granted_capabilities: string[];
  enabled: boolean;
  builtin: boolean;
  root_dir: string;
  module_sources: Record<string, string>;
  locales: Record<string, Record<string, string>>;
}

function collectJsModules(rootDir: string, currentDir: string, out: Record<string, string>) {
  if (!fs.existsSync(currentDir)) return;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      collectJsModules(rootDir, abs, out);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) &&
      !entry.name.endsWith(".test.mjs") &&
      !entry.name.endsWith(".test.js")
    ) {
      const rel = path.relative(rootDir, abs).split(path.sep).join("/");
      out[rel] = fs.readFileSync(abs, "utf8");
    }
  }
}

function scanBundledPlugins(projectRoot: string): PreviewPluginPayload[] {
  const pluginsRoot = path.join(projectRoot, "plugins");
  if (!fs.existsSync(pluginsRoot)) return [];
  const results: PreviewPluginPayload[] = [];
  for (const dirent of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const pluginDir = path.join(pluginsRoot, dirent.name);
    const manifestPath = path.join(pluginDir, "plugin.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const moduleSources: Record<string, string> = {};
      collectJsModules(pluginDir, pluginDir, moduleSources);
      const locales: Record<string, Record<string, string>> = {};
      const declaredLocales = (raw.locales ?? {}) as Record<string, string>;
      for (const [lang, relPath] of Object.entries(declaredLocales)) {
        const localeAbs = path.join(pluginDir, relPath);
        if (fs.existsSync(localeAbs)) {
          locales[lang] = JSON.parse(fs.readFileSync(localeAbs, "utf8")) as Record<string, string>;
        }
      }
      const capabilities = Array.isArray(raw.capabilities)
        ? raw.capabilities.map(String)
        : [];
      results.push({
        id: String(raw.id ?? dirent.name),
        name: String(raw.name ?? dirent.name),
        version: String(raw.version ?? "0.1.0"),
        description: String(raw.description ?? ""),
        author: String(raw.author ?? "LunaMPV"),
        api_version: String(raw.api_version ?? raw.apiVersion ?? "1.0"),
        entry: String(raw.entry ?? "index.js"),
        slots: Array.isArray(raw.slots) ? raw.slots.map(String) : [],
        capabilities,
        granted_capabilities: capabilities,
        enabled: true,
        builtin: true,
        root_dir: `plugins/${dirent.name}`,
        module_sources: moduleSources,
        locales,
      });
    } catch {
      // Skip partially written plugin manifests during concurrent authoring
    }
  }
  return results;
}

function previewPluginsBundle(): Plugin {
  let rootDir = process.cwd();
  return {
    name: "lunampv-preview-plugins",
    configResolved(config) {
      rootDir = config.root;
    },
    configureServer(server) {
      server.middlewares.use("/preview-plugins.json", (_req, res) => {
        const payload = JSON.stringify(scanBundledPlugins(rootDir));
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(payload);
      });
    },
    generateBundle() {
      const plugins = scanBundledPlugins(rootDir);
      this.emitFile({
        type: "asset",
        fileName: "preview-plugins.json",
        source: JSON.stringify(plugins),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), previewPluginsBundle()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
  },
  preview: {
    port: 4173,
    strictPort: true,
    host: "127.0.0.1",
  },
  build: {
    target: "es2022",
    outDir: "dist",
  },
});
