// Builds each surface under `surfaces/` into `surfaces/<name>/dist/`, a complete integration folder:
// the files of `integration/` and one `surface.mjs` that needs no `node_modules`.
import { existsSync } from "node:fs";
import { cp, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const surfacesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../surfaces");

for (const entry of await readdir(surfacesRoot, { withFileTypes: true })) {
  const root = resolve(surfacesRoot, entry.name);
  const input = resolve(root, "src/surface.ts");
  if (!entry.isDirectory() || !existsSync(input)) continue;
  const outDir = resolve(root, "dist");
  await build({
    configFile: false,
    root,
    logLevel: "warn",
    build: {
      target: "node22",
      outDir,
      emptyOutDir: true,
      sourcemap: false,
      minify: false,
      ssr: true,
      rollupOptions: {
        input,
        output: { format: "es", entryFileNames: "surface.mjs", inlineDynamicImports: true },
      },
    },
    // Everything but Node's own modules goes into the one file.
    ssr: { noExternal: true },
  });
  await cp(resolve(root, "integration"), outDir, { recursive: true });
  console.log(`Built ${outDir}`);
}
