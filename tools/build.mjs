import { build } from "esbuild";
import { build as viteBuild } from "vite";
await build({
  entryPoints: {
    main: "src/main/main.ts",
    preload: "src/main/preload.ts",
    worker: "src/core/worker.ts",
  },
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron"],
  sourcemap: true,
});
await viteBuild({
  base: "./",
  build: { outDir: "dist/renderer", emptyOutDir: true },
});
