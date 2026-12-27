import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { cityAssetVersions } from "./scripts/city-asset-versions.mjs";
import mobility from "./api/mobility.js";

// Relative base ("./") makes asset URLs work no matter the repo-name casing
// or subpath GitHub Pages serves us under. Override with VITE_BASE=/ if you
// ever host this at the domain root.
export default defineConfig({
  plugins: [{
    name: "local-mobility-api",
    configureServer(server) { server.middlewares.use("/api/mobility", mobility); },
    configurePreviewServer(server) { server.middlewares.use("/api/mobility", mobility); },
  }],
  base: process.env.VITE_BASE ?? "./",
  define: {
    __CITY_ASSET_VERSIONS__: JSON.stringify(cityAssetVersions(fileURLToPath(new URL("./public/data", import.meta.url)))),
  },
  build: {
    manifest: true,
    target: "es2022",
    sourcemap: true,
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        intelligence: fileURLToPath(new URL("./intelligence/index.html", import.meta.url)),
        lab: fileURLToPath(new URL("./lab/index.html", import.meta.url)),
        grid: fileURLToPath(new URL("./grid/index.html", import.meta.url)),
        v03: fileURLToPath(new URL("./v03/index.html", import.meta.url)),
      },
    },
  },
  server: {
    host: "127.0.0.1",
    // honor the harness-assigned port (autoPort) but default to 5173
    port: Number(process.env.PORT ?? 5173),
  },
});
