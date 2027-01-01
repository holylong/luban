import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { writeMobileManifest } from "./src/web/relay-bundle.js";

const root = dirname(fileURLToPath(import.meta.url));

// The bundle is emitted into dist/web-ui, a sibling of the TypeScript outDir.
// They must stay separate: tsc emits dist/web/server.js for src/web/server.ts,
// so writing the SPA into dist/web would collide with the compiled server.
//
// Deliberately no React plugin: Vite's built-in esbuild transform already
// compiles TSX with the automatic JSX runtime, and every extra build plugin is
// another peer-dependency edge that can break `npm install`. The cost is that
// editing a component under `npm run dev:web` reloads the page instead of
// preserving component state through Fast Refresh.
export default defineConfig({
  root: resolve(root, "src/web/client"),
  base: "./",
  esbuild: { jsx: "automatic" },
  plugins: [{
    name: "luban-relay-mobile-integrity",
    apply: "build",
    // Hash final output (including public/), not source or a directory glob:
    // main and creator also emit chunks into assets/.
    async writeBundle({ dir }, bundle) {
      const entry = Object.values(bundle).find(file => file.type === "chunk" && file.isEntry && file.name === "mobile");
      if (!dir || !entry) throw new Error("missing mobile build output");
      const files = new Set<string>();
      function visit(name: string) {
        if (files.has(name)) return;
        const file = bundle[name];
        if (!file) throw new Error(`missing mobile chunk: ${name}`);
        files.add(name);
        if (file.type !== "chunk") return;
        for (const child of [...file.imports, ...file.dynamicImports, ...(file.viteMetadata?.importedCss ?? [])]) visit(child);
      }
      visit(entry.fileName);
      await writeMobileManifest(dir, files);
    },
  }],
  build: {
    outDir: resolve(root, "dist/web-ui"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      // Independent pages: the desktop workbench, the phone console and 造物主.
      // They share the components they can, but neither has to carry the other.
      input: {
        main: resolve(root, "src/web/client/index.html"),
        mobile: resolve(root, "src/web/client/mobile.html"),
        // 造物主: a resident tray app page, not part of the workbench.
        creator: resolve(root, "src/web/client/creator.html"),
      },
      output: {
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    port: 5174,
    proxy: {
      "/api": "http://127.0.0.1:8642",
    },
  },
});
