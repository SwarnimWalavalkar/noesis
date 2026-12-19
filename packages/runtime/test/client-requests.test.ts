import type { ClientRequest, SignInFrame } from "@noesis/protocol";
import { describe, expect, test, vi } from "vitest";
import { createClientRequestStore, createSignIns } from "../src/index.ts";

const form = {
  source: "linear",
  title: "Token",
  message: "Needed",
  fields: [{ type: "text", name: "token", label: "Token", required: true }],
} as const;

describe("client request store", () => {
  test("two clients list one request, the first answer wins, and the second is told so", async () => {
    const store = createClientRequestStore({ createId: () => "request-1", now: () => "now" });
    const seen: (readonly ClientRequest[])[] = [];
    store.followRequests((pending) => seen.push(pending));
    const asked = store.ask.elicitForm(form);

    const expected = [{ requestId: "request-1", createdAt: "now", kind: "form", form }];
    expect(await store.listRequests()).toEqual(expected);
    expect(await store.listRequests()).toEqual(expected);

    const accept = { kind: "form", result: { action: "accept", values: { token: "a" } } } as const;
    const answers = await Promise.all([
      store.answerRequest("request-1", accept),
      store.answerRequest("request-1", { kind: "form", result: { action: "cancel" } }),
    ]);
    expect(answers).toEqual([{ status: "accepted" }, { status: "already-answered" }]);
    await expect(asked).resolves.toEqual(accept.result);
    expect(await store.listRequests()).toEqual([]);
    expect(seen).toEqual([[], expected, []]);
  });

  test("reports a wrong kind, an unfit answer, an unknown request, and one the runtime stopped waiting for", async () => {
    const store = createClientRequestStore({ createId: () => "request-1" });
    const controller = new AbortController();
    const asked = store.ask.elicitForm(form, controller.signal);
    const url = { kind: "url", result: { action: "accept" } } as const;
    await expect(store.answerRequest("request-1", url)).resolves.toEqual({ status: "wrong-kind" });
    await expect(store.answerRequest("other", url)).resolves.toEqual({ status: "not-found" });
    for (const values of [{}, { token: 7 }, { token: "a", extra: "b" }])
      await expect(
        store.answerRequest("request-1", { kind: "form", result: { action: "accept", values } }),
      ).resolves.toMatchObject({ status: "invalid" });
    expect(await store.listRequests()).toHaveLength(1);

    controller.abort();
    await expect(asked).resolves.toEqual({ action: "cancel" });
    await expect(store.answerRequest("request-1", url)).resolves.toEqual({ status: "cancelled" });
  });

  test("a typed key never leaves the runtime in a later question, a notice, or an error", async () => {
    const key = "sk-typed-key";
    const store = createClientRequestStore();
    const signIns = createSignIns({
      ask: store.ask.signInPrompt,
      signIn: async (_target, { prompt, notify }) => {
        await prompt({ type: "secret", message: "Key" });
        notify({ type: "info", message: `Trying ${key}`, links: [{ url: `https://x.test/?k=${key}` }] });
        await prompt({ type: "text", message: `Which account has ${key}?` });
        throw new Error(`401 for ${key}`);
      },
    });
    const sent: unknown[] = [];
    store.followRequests((pending) => {
      sent.push(pending);
      const request = pending[0];
      // Pasted keys often end in a line break that the provider then drops.
      const answer = { action: "accept", value: `${key}\n` } as const;
      if (request) void store.answerRequest(request.requestId, { kind: "sign-in-prompt", result: answer });
    });
    const result = await new Promise<SignInFrame>((resolve) => {
      signIns.signIn({ kind: "provider", providerId: "other" }, (frame) => {
        sent.push(frame);
        if (frame.type === "settled") resolve(frame);
      });
    });
    expect(result).toEqual({
      type: "settled",
      result: { status: "failed", error: "401 for [redacted]" },
    });
    expect(JSON.stringify(sent)).toContain("Which account has [redacted]?");
    expect(JSON.stringify(sent)).not.toContain(key);
  });

  test("a client that just dropped off still counts as one that can show a request", async () => {
    vi.useFakeTimers();
    try {
      const store = createClientRequestStore();
      store.followRequests(() => undefined, "one");
      const ask = () =>
        store.ask.authenticateProvider({ providerId: "other", providerName: "Other", reason: "Needed." });
      const cannot = async (clientId: string) => {
        const [request] = await store.listRequests();
        await store.answerRequest(
          request?.requestId ?? "",
          { kind: "unpresentable", message: "No." },
          clientId,
        );
      };
      const kept = ask();
      store.followRequests(() => undefined, "two")();
      await cannot("one");
      const leave = store.followRequests(() => undefined, "two");
      await vi.advanceTimersByTimeAsync(60_000);
      const [request] = await store.listRequests();
      await store.answerRequest(
        request?.requestId ?? "",
        { kind: "provider-sign-in", result: { action: "cancel" } },
        "two",
      );
      await expect(kept).resolves.toEqual({ action: "cancel" });

      const dropped = ask();
      await cannot("one");
      leave();
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(dropped).resolves.toMatchObject({ action: "error" });
    } finally {
      vi.useRealTimers();
    }
  });
});
