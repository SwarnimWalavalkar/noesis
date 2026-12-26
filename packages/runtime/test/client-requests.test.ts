import type { ClientRequest } from "@noesis/protocol";
import { describe, expect, test } from "vitest";
import { createClientRequestStore } from "../src/index.ts";

const form = { source: "linear", title: "Token", message: "Needed", fields: [] };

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

  test("reports a wrong kind, an unknown request, and one the runtime stopped waiting for", async () => {
    const store = createClientRequestStore({ createId: () => "request-1" });
    const controller = new AbortController();
    const asked = store.ask.elicitForm(form, controller.signal);
    const url = { kind: "url", result: { action: "accept" } } as const;
    await expect(store.answerRequest("request-1", url)).resolves.toEqual({ status: "wrong-kind" });
    await expect(store.answerRequest("other", url)).resolves.toEqual({ status: "not-found" });
    expect(await store.listRequests()).toHaveLength(1);

    controller.abort();
    await expect(asked).resolves.toEqual({ action: "cancel" });
    await expect(store.answerRequest("request-1", url)).resolves.toEqual({ status: "cancelled" });
  });
});
