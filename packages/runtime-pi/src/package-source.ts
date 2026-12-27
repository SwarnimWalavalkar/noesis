import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";

/**
 * Gives `use` the files of a folder, a Git URL, or `npm:PACKAGE`. What had to be fetched lies in a
 * temporary folder that is gone afterwards.
 */
export async function withPackageSource<Result>(
  source: string,
  cwd: string,
  use: (directory: string) => Promise<Result>,
): Promise<Result> {
  const local = source.startsWith("~/") ? join(homedir(), source.slice(2)) : resolve(cwd, source);
  if (existsSync(local)) return await use(local);
  const temporary = await mkdtemp(join(tmpdir(), "noesis-package-"));
  try {
    const packages = new DefaultPackageManager({
      cwd: temporary,
      agentDir: temporary,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    });
    await packages.install(source);
    const directory = packages.getInstalledPath(source, "user");
    if (directory === undefined) throw new Error(`${source} could not be fetched.`);
    return await use(directory);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
