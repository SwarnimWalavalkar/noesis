// Builds each surface under `surfaces/` into `surfaces/dist/<name>/`, a complete integration folder
// under the name that its `integration.json` gives: the files of `integration/` and one `surface.mjs`
// that needs no `node_modules`. Noesis offers what is there as integrations that come with it.
import { existsSync } from "node:fs";
import { cp, readdir, readFile, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const surfacesRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../surfaces");

const builtRoot = resolve(surfacesRoot, "dist");
await rm(builtRoot, { recursive: true, force: true });

for (const entry of await readdir(surfacesRoot, { withFileTypes: true })) {
  const root = resolve(surfacesRoot, entry.name);
  const input = resolve(root, "src/surface.ts");
  if (!entry.isDirectory() || !existsSync(input)) continue;
  const { name } = JSON.parse(await readFile(resolve(root, "integration/integration.json"), "utf8"));
  // The name becomes a folder that is emptied, so it must be one that an integration may have.
  if (typeof name !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/u.test(name))
    throw new Error(`surfaces/${entry.name}/integration/integration.json has no valid name`);
  const outDir = resolve(builtRoot, name);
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
