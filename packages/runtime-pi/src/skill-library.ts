import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import {
  DefaultPackageManager,
  DefaultResourceLoader,
  loadSkillsFromDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createConditionalObject,
  type EvidenceRevisionRef,
  type FileRevisionRef,
  sha256,
} from "@noesis/domain";
export interface PiSkillResource {
  readonly name: string;
  /** Alternate explicit slash commands for this same immutable skill body. */
  readonly aliases?: readonly string[];
  readonly description: string;
  readonly content: string;
  readonly filePath: string;
  readonly contentDigest: string;
  readonly admittedRevision?: EvidenceRevisionRef<"input">;
  /** Exact immutable Capability material; already pinned by the FrozenTurnPlan. */
  readonly capabilityRevision?: FileRevisionRef;
  readonly disableModelInvocation: boolean;
}
export interface PiSkillDiagnostic {
  readonly type: "warning" | "error" | "collision";
  readonly message: string;
  readonly path?: string;
}
export interface PiSkillSnapshot {
  readonly skills: readonly PiSkillResource[];
  readonly diagnostics: readonly PiSkillDiagnostic[];
}
/** Where a skill that is not built in lies. */
export interface PiSkillFolder {
  readonly name: string;
  readonly directory: string;
  /** False for a single Markdown file, whose directory is not its own. */
  readonly hasOwnFolder: boolean;
  readonly scope: "personal" | "workspace";
}
/** Skills that something other than Pi's own places brings, such as an integration. */
export interface PiExtraSkills {
  readonly directory: string;
  readonly scope: PiSkillFolder["scope"];
  /** Is added to the instructions of each of them. */
  readonly note?: string;
}
/** Reads the skills inside a directory, without making them part of any library. */
export function readPiSkillFolders(
  directory: string,
): readonly { readonly name: string; readonly description: string; readonly directory: string }[] {
  return Object.freeze(
    loadSkillsFromDir({ dir: directory, source: "path" }).skills.map(({ name, description, baseDir }) =>
      Object.freeze({ name, description, directory: baseDir }),
    ),
  );
}
export interface PiSkillLibrary {
  /** Live inspection load; callers may wait for newly discovered resources. */
  readonly snapshot: (signal?: AbortSignal) => Promise<PiSkillSnapshot>;
  /**
   * Turn admission never waits behind an opportunistic inspection load. It pins the last settled
   * snapshot, or an explicitly diagnosed empty snapshot, until that inspection settles.
   */
  readonly pinSnapshot: (
    key: string,
    signal?: AbortSignal,
    admit?: (snapshot: PiSkillSnapshot) => Promise<PiSkillSnapshot>,
  ) => Promise<PiSkillSnapshot>;
  readonly claimPinnedSnapshot: (key: string) => PiSkillSnapshot | undefined;
  readonly discardPinnedSnapshot: (key: string) => void;
  /**
   * The skills that are not built in, read anew, also those that are off or that another of the same name
   * hides. A workspace that is not trusted has none.
   */
  readonly folders: () => Promise<readonly PiSkillFolder[]>;
  /** Loads workspace-selected skills from now on. Snapshots already taken stay as they are. */
  readonly trustWorkspace: () => void;
  readonly install: (source: string, scope: "personal" | "workspace") => Promise<void>;
  readonly remove: (source: string, scope: "personal" | "workspace") => Promise<boolean>;
  readonly update: (source: string | undefined, scope: "personal" | "workspace") => Promise<void>;
  readonly configured: () => readonly {
    readonly source: string;
    readonly scope: "personal" | "workspace";
    readonly installedPath?: string;
  }[];
}
export interface PiBuiltInSkill {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly aliases?: readonly string[];
  readonly disableModelInvocation?: boolean;
}
type SkillLoadOwner = "snapshot" | "admission";
interface InFlightSkillLoad {
  readonly owner: SkillLoadOwner;
  readonly promise: Promise<PiSkillSnapshot>;
}
interface InFlightSkillPin {
  readonly token: object;
  readonly promise: Promise<PiSkillSnapshot>;
}
const noFolders: ReadonlySet<string> = new Set();
/** A folder as the record of what is turned off names it, whichever links lead to it. */
export async function canonicalSkillDirectory(directory: string): Promise<string> {
  return await realpath(directory).catch(() => resolve(directory));
}
const isInside = (path: string, directory: string): boolean => {
  const inner = relative(directory, path);
  return inner !== ".." && !inner.startsWith(`..${sep}`);
};
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
function compareSkillResources(left: PiSkillResource, right: PiSkillResource): number {
  return compareText(left.name, right.name) || compareText(left.filePath, right.filePath);
}
export function createPiSkillLibrary(input: {
  readonly cwd: string;
  readonly agentDirectory: string;
  readonly workspaceTrusted?: boolean;
  readonly readSkillFile?: (path: string) => Promise<string>;
  readonly builtInSkills?: readonly PiBuiltInSkill[];
  /** The folders that are turned off, each as `canonicalSkillDirectory` gives it. */
  readonly readDisabled?: () => Promise<ReadonlySet<string>>;
  /** Read at each load. A skill from Pi's own places comes before one of the same name here. */
  readonly readExtraSkills?: () => Promise<readonly PiExtraSkills[]>;
}): PiSkillLibrary {
  let workspaceTrusted = input.workspaceTrusted ?? false;
  const settings = SettingsManager.create(input.cwd, input.agentDirectory, {
    projectTrusted: workspaceTrusted,
  });
  const packages = new DefaultPackageManager({
    cwd: input.cwd,
    agentDir: input.agentDirectory,
    settingsManager: settings,
  });
  const loader = new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: input.agentDirectory,
    settingsManager: settings,
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  let loading: InFlightSkillLoad | undefined;
  let lastSettledSnapshot: PiSkillSnapshot | undefined;
  const pinned = new Map<string, PiSkillSnapshot>();
  const pinning = new Map<string, InFlightSkillPin>();
  const readSkillFile = input.readSkillFile ?? (async (path: string) => await readFile(path, "utf8"));
  const builtInSkills = Object.freeze([...(input.builtInSkills ?? [])]);
  const builtInCommands = new Map<string, string>();
  for (const skill of builtInSkills) {
    for (const command of [skill.name, ...(skill.aliases ?? [])]) {
      const owner = builtInCommands.get(command);
      if (owner) throw new Error(`Built-in skill command ${command} is already owned by ${owner}`);
      builtInCommands.set(command, skill.name);
    }
  }
  const isReserved = (name: string): boolean => builtInCommands.has(name);
  const awaitWithSignal = <Value>(promise: Promise<Value>, signal?: AbortSignal): Promise<Value> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new Error("Skill loading was cancelled"));
    return new Promise<Value>((resolve, reject) => {
      const abort = (): void => {
        cleanup();
        reject(new Error("Skill loading was cancelled"));
      };
      const cleanup = (): void => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (cause: unknown) => {
          cleanup();
          reject(cause);
        },
      );
    });
  };
  /** Every skill that is not built in, in the order in which one of the same name comes first. */
  const loadNow = async () => {
    const extra = (await input.readExtraSkills?.()) ?? [];
    await loader.reload();
    const present = extra.filter(({ directory }) => existsSync(directory));
    if (present.length > 0)
      loader.extendResources({
        skillPaths: present.map(({ directory, scope }) => ({
          path: directory,
          metadata: {
            source: "noesis",
            scope: scope === "workspace" ? ("project" as const) : ("user" as const),
            origin: "top-level" as const,
            baseDir: directory,
          },
        })),
      });
    const { skills, diagnostics } = loader.getSkills();
    const extraOf = (path: string) => present.find(({ directory }) => isInside(path, directory));
    const hidden = diagnostics.flatMap(({ collision }) => {
      if (collision === undefined) return [];
      const { loserPath: path } = collision;
      const isWorkspace =
        extraOf(path)?.scope === "workspace" || (!extraOf(path) && isInside(path, input.cwd));
      return loadSkillsFromDir({ dir: dirname(path), source: "path" })
        .skills.filter(({ filePath }) => filePath === path)
        .map((skill) => ({ skill, scope: isWorkspace ? ("workspace" as const) : ("personal" as const) }));
    });
    const disabled = (await input.readDisabled?.()) ?? noFolders;
    const found = await Promise.all(
      [
        ...skills.map((skill) => ({
          skill,
          scope: skill.sourceInfo.scope === "project" ? ("workspace" as const) : ("personal" as const),
        })),
        ...hidden,
      ]
        .filter(({ skill }) => !isReserved(skill.name))
        .map(async ({ skill, scope }) => ({
          skill,
          scope,
          note: extraOf(skill.filePath)?.note,
          enabled:
            disabled.size === 0 ||
            basename(skill.filePath) !== "SKILL.md" ||
            !disabled.has(await canonicalSkillDirectory(skill.baseDir)),
        })),
    );
    return { skills, found, diagnostics };
  };
  let lastLoad: Promise<unknown> = Promise.resolve();
  /** One after the other, because each changes the loader. */
  const loadSkills = async () => {
    const load = lastLoad.then(loadNow);
    lastLoad = load.catch(() => undefined);
    return await load;
  };
  const loadSnapshot = (owner: SkillLoadOwner): Promise<PiSkillSnapshot> => {
    if (!loading) {
      const current = (async () => {
        const loaded = await loadSkills();
        const externalSkills = loaded.found
          .filter(({ enabled }) => enabled)
          .filter(
            ({ skill }, index, enabled) =>
              enabled.findIndex((candidate) => candidate.skill.name === skill.name) === index,
          );
        const resources = await Promise.all(
          [
            ...builtInSkills.map((skill) => ({
              name: skill.name,
              description: skill.description,
              filePath: skill.filePath,
              aliases: skill.aliases,
              disableModelInvocation: skill.disableModelInvocation,
            })),
            ...externalSkills.map(({ skill, note }) => ({
              note,
              name: skill.name,
              description: skill.description,
              filePath: skill.filePath,
              disableModelInvocation: skill.disableModelInvocation,
            })),
          ].map(async (skill) => {
            try {
              const written = await readSkillFile(skill.filePath);
              const content =
                "note" in skill && skill.note !== undefined
                  ? `${written.trimEnd()}\n\n${skill.note}\n`
                  : written;
              // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
              return Object.freeze({
                kind: "skill" as const,
                value: Object.freeze(
                  createConditionalObject({
                    name: skill.name,
                    description: skill.description,
                  } as const)
                    .addOptional(
                      "aliases" in skill && skill.aliases
                        ? { aliases: Object.freeze([...skill.aliases]) }
                        : undefined,
                    )
                    .add({
                      content,
                      filePath: skill.filePath,
                      contentDigest: sha256(content),
                      disableModelInvocation: skill.disableModelInvocation ?? false,
                    } as const)
                    .finish(),
                ),
              });
            } catch (error) {
              // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
              return Object.freeze({
                kind: "diagnostic" as const,
                value: Object.freeze({
                  type: "error" as const,
                  message: `Failed to read skill ${skill.name}: ${error instanceof Error ? error.message : String(error)}`,
                  path: skill.filePath,
                }),
              });
            }
          }),
        );
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        const captured = Object.freeze({
          skills: Object.freeze(
            resources
              .flatMap((resource) => (resource.kind === "skill" ? [resource.value] : []))
              .sort(compareSkillResources),
          ),
          diagnostics: Object.freeze([
            ...loaded.diagnostics.map((diagnostic) =>
              Object.freeze(
                createConditionalObject({
                  type: diagnostic.type,
                  message: diagnostic.message,
                } as const)
                  .addOptional(diagnostic.path ? { path: diagnostic.path } : undefined)
                  .finish(),
              ),
            ),
            ...loaded.skills.flatMap((skill) => {
              const owner = builtInCommands.get(skill.name);
              return owner
                ? [
                    Object.freeze({
                      type: "collision" as const,
                      message: `Skill ${skill.name} is reserved by the built-in ${owner} skill and was ignored.`,
                      path: skill.filePath,
                    }),
                  ]
                : [];
            }),
            ...resources.flatMap((resource) => (resource.kind === "diagnostic" ? [resource.value] : [])),
          ]),
        });
        lastSettledSnapshot = captured;
        return captured;
      })().finally(() => {
        if (loading?.promise === current) loading = undefined;
      });
      loading = Object.freeze({ owner, promise: current });
    }
    return loading.promise;
  };
  const snapshot = (signal?: AbortSignal): Promise<PiSkillSnapshot> =>
    awaitWithSignal(loadSnapshot("snapshot"), signal);
  const admissionSnapshot = (): Promise<PiSkillSnapshot> => {
    if (loading?.owner !== "snapshot") return loadSnapshot("admission");
    const settled = lastSettledSnapshot;
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    const diagnostic = Object.freeze({
      type: "warning" as const,
      message: settled
        ? "Skill discovery is still in progress; this turn uses the last settled skill snapshot and omits skills that have not finished loading."
        : "Skill discovery is still in progress; this turn uses no skills and omits skills that have not finished loading.",
    });
    return Promise.resolve(
      Object.freeze({
        skills: settled?.skills ?? Object.freeze([]),
        diagnostics: Object.freeze([...(settled?.diagnostics ?? []), diagnostic]),
      }),
    );
  };
  const pinSnapshot: PiSkillLibrary["pinSnapshot"] = async (key, signal, admit) => {
    const existing = pinned.get(key);
    if (existing) return existing;
    if (signal?.aborted) throw new Error("Skill loading was cancelled");
    let inFlight = pinning.get(key);
    if (!inFlight) {
      const token = Object.freeze({});
      const admission = (async (): Promise<PiSkillSnapshot> => {
        const captured = await admissionSnapshot();
        const existingAfterLoad = pinned.get(key);
        if (pinning.get(key)?.token === token && existingAfterLoad) return existingAfterLoad;
        const admitted = admit ? await admit(captured) : captured;
        const existingAfterAdmission = pinned.get(key);
        if (pinning.get(key)?.token !== token) return admitted;
        if (existingAfterAdmission) return existingAfterAdmission;
        pinned.set(key, admitted);
        return admitted;
      })();
      const promise = admission.finally(() => {
        if (pinning.get(key)?.token === token) pinning.delete(key);
      });
      inFlight = Object.freeze({ token, promise });
      pinning.set(key, inFlight);
    }
    return await awaitWithSignal(inFlight.promise, signal);
  };
  const workspaceOption = (scope: "personal" | "workspace") =>
    scope === "workspace" ? Object.freeze({ local: true }) : undefined;
  const install: PiSkillLibrary["install"] = async (source, scope) => {
    if (scope === "workspace" && !workspaceTrusted)
      throw new Error("Workspace skill installation requires explicit workspace trust");
    await packages.installAndPersist(source, workspaceOption(scope));
    await settings.flush();
  };
  const remove: PiSkillLibrary["remove"] = async (source, scope) => {
    if (scope === "workspace" && !workspaceTrusted)
      throw new Error("Workspace skill removal requires explicit workspace trust");
    const removed = await packages.removeAndPersist(source, workspaceOption(scope));
    await settings.flush();
    return removed;
  };
  const update: PiSkillLibrary["update"] = async (source, scope) => {
    if (scope === "workspace" && !workspaceTrusted)
      throw new Error("Workspace skill updates require explicit workspace trust");
    const configured = packages
      .listConfiguredPackages()
      .filter((entry) => entry.scope === (scope === "workspace" ? "project" : "user"));
    const scopedSettings = SettingsManager.inMemory({}, { projectTrusted: workspaceTrusted });
    const sources = configured.map((entry) => entry.source);
    if (scope === "workspace") scopedSettings.setProjectPackages(sources);
    else scopedSettings.setPackages(sources);
    const scopedPackages = new DefaultPackageManager({
      cwd: input.cwd,
      agentDir: input.agentDirectory,
      settingsManager: scopedSettings,
    });
    await scopedPackages.update(source);
  };
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  return Object.freeze({
    snapshot,
    pinSnapshot,
    claimPinnedSnapshot: (key: string) => {
      const captured = pinned.get(key);
      pinned.delete(key);
      return captured;
    },
    folders: async () =>
      Object.freeze(
        (await loadSkills()).found.map(({ skill, scope }) =>
          Object.freeze({
            name: skill.name,
            directory: skill.baseDir,
            hasOwnFolder: basename(skill.filePath) === "SKILL.md",
            scope,
          }),
        ),
      ),
    trustWorkspace: () => {
      workspaceTrusted = true;
      settings.setProjectTrusted(true);
    },
    discardPinnedSnapshot: (key: string) => {
      pinned.delete(key);
      pinning.delete(key);
    },
    install,
    remove,
    update,
    configured: () =>
      Object.freeze(
        packages.listConfiguredPackages().map((configured) =>
          Object.freeze(
            createConditionalObject({
              source: configured.source,
              scope: configured.scope === "project" ? ("workspace" as const) : ("personal" as const),
            } as const)
              .addOptional(configured.installedPath ? { installedPath: configured.installedPath } : undefined)
              .finish(),
          ),
        ),
      ),
  });
}
