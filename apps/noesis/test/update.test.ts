import { describe, expect, test, vi } from "vitest";
import { versionDifference } from "../src/server-commands.ts";
import { checkForUpdate, isNewerVersion, updateNoesis } from "../src/update.ts";

describe("Noesis updates", () => {
  test.each([
    ["0.0.10", "0.0.9", true],
    ["1.0.0", "0.99.99", true],
    ["1.0.0", "1.0.0", false],
    ["0.0.1", "0.0.2", false],
    ["1.0.0-beta.10", "1.0.0-beta.9", true],
    ["1.0.0-beta.1", "1.0.0", false],
    ["1.0.0", "1.0.0-beta.1", true],
    ["1.0.0-beta.1", "1.0.0-beta", true],
    ["1.0.0-beta", "1.0.0-beta.1", false],
    ["1.0.0-alpha", "1.0.0-1", true],
    ["1.0.0-01", "0.0.2", false],
    ["01.0.0", "0.0.2", false],
    ["garbage\u001b[2J", "0.0.2", false],
  ])("compares %s with %s", (candidate, current, newer) => {
    expect(isNewerVersion(candidate, current)).toBe(newer);
  });

  test.each([
    ["0.0.2", "latest", "0.0.3"],
    ["0.1.0-beta.1", "beta", "0.1.0-beta.2"],
  ])("checks the matching channel for %s", async (current, channel, version) => {
    const fetchRegistry = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ version }));
    expect(await checkForUpdate({ currentVersion: current, fetch: fetchRegistry, enabled: true })).toBe(
      `Update available: ${current} → ${version}. Run noesis update`,
    );
    expect(fetchRegistry).toHaveBeenCalledWith(
      `https://registry.npmjs.org/noesisai/${channel}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  test.each([{}, null, { version: 42 }, { version: "0.0.2" }, { version: "0.0.1" }, { version: "invalid" }])(
    "ignores non-update metadata %j",
    async (data) => {
      expect(
        await checkForUpdate({
          currentVersion: "0.0.2",
          enabled: true,
          fetch: async () => Response.json(data),
        }),
      ).toBeUndefined();
    },
  );

  test("stays silent when offline, on HTTP errors, or with invalid JSON", async () => {
    for (const fetchRegistry of [
      vi.fn<typeof fetch>().mockRejectedValue(new Error("offline")),
      vi.fn<typeof fetch>().mockResolvedValue(new Response("no", { status: 503 })),
      vi.fn<typeof fetch>().mockResolvedValue(new Response("not JSON")),
    ]) {
      expect(await checkForUpdate({ fetch: fetchRegistry, enabled: true })).toBeUndefined();
    }
  });

  test("aborts a slow check", async () => {
    const fetchRegistry: typeof fetch = async (_url, init) =>
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
      });
    expect(await checkForUpdate({ fetch: fetchRegistry, enabled: true, timeoutMs: 5 })).toBeUndefined();
  });

  test("opt-out skips the network", async () => {
    const fetchRegistry = vi.fn<typeof fetch>();
    expect(await checkForUpdate({ fetch: fetchRegistry, enabled: false })).toBeUndefined();
    expect(fetchRegistry).not.toHaveBeenCalled();
  });

  test.each([
    ["0.0.2", "latest"],
    ["0.1.0-rc.1", "beta"],
  ])("updates %s globally on %s", async (currentVersion, channel) => {
    const run = vi.fn().mockResolvedValue(undefined);
    const writeLine = vi.fn();
    await updateNoesis({ currentVersion, run, writeLine, installed: async () => "9.9.9\n" });
    expect(run).toHaveBeenCalledExactlyOnceWith(["install", "--global", `noesisai@${channel}`]);
    expect(writeLine).toHaveBeenLastCalledWith(
      `Updated Noesis ${currentVersion} → 9.9.9. No server was running.`,
    );
  });

  test("a running server stops before the installation and is started by the installed program", async () => {
    const steps: string[] = [];
    const lines: string[] = [];
    const update = async (work: readonly string[], now: boolean, npmFails = false) =>
      await updateNoesis({
        currentVersion: "0.0.2",
        now,
        server: {
          work,
          stop: async () => void steps.push("stop"),
          start: ["server", "start", "--home", "/home"],
        },
        run: async () => {
          steps.push("install");
          if (npmFails) throw new Error("permission denied");
        },
        installed: async (args) => {
          steps.push(args.join(" "));
          return "0.0.3\n";
        },
        writeLine: (line) => lines.push(line),
      });

    // Work that an update would cut off cannot go on afterwards, so nothing is touched.
    await expect(update(["the turn “Fix the build”", "2 subagent tasks"], false)).rejects.toThrow(
      /the turn “Fix the build”, 2 subagent tasks[^]*noesis update --now/u,
    );
    expect(steps).toEqual([]);

    await update(["the turn “Fix the build”"], true);
    expect(steps).toEqual(["stop", "install", "--version", "server start --home /home"]);
    expect(lines.at(-1)).toBe(
      "Updated Noesis 0.0.2 → 0.0.3. The server was stopped for that and runs the installed version now.",
    );

    steps.length = 0;
    await expect(update([], false, true)).rejects.toThrow("permission denied");
    expect(steps).toEqual(["stop", "install", "server start --home /home"]);
    expect(lines.at(-1)).toBe("The update failed, so the server was started again as it was.");
  });

  test("a server and a program of different releases get one line that names the fix", () => {
    expect(versionDifference("0.0.3", false, "0.0.3")).toBeUndefined();
    expect(versionDifference("0.0.2", false, "0.0.3")).toBe(
      "The server runs Noesis 0.0.2 and this program is 0.0.3. Run noesis server restart to start the server with this version",
    );
    // On another device the older side is the one to update.
    expect(versionDifference("0.0.2", true, "0.0.3")).toContain("Run noesis update on the server's computer");
    expect(versionDifference("0.0.4", true, "0.0.3")).toContain("Run noesis update here");
  });
});
