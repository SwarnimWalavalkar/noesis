import { TODO_CONTEXT, type AgentHarness, type AgentLane } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { agentRunNotResumable, type AgentRunResume } from "@noesis/agent-types";
import type { JournaledPiSession } from "./session-lifecycle.ts";

/** Also part of a run's journal, which only the same version can read. */
export const RUNTIME_NAME = "pi-agent-harness-0.85.0";
const LONG_ABSENCE_MS = 60 * 60_000;
const HOLD_CHECK_MS = 50;

export function userMessageText({
  content,
}: {
  readonly content: string | readonly { readonly type: string }[];
}): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((part) => ("text" in part && typeof part.text === "string" ? [part.text] : []))
    .join("");
}

const RELEASE_PART = "Noesis";
/** The part of a run's contract that names the Noesis release, so that no run goes on in another one. */
export const releasePart = (release: string | undefined): Readonly<Record<string, string>> =>
  release === undefined ? {} : { [RELEASE_PART]: release };

/** Throws unless a run that goes on has exactly what it was accepted with. */
export function checkRunContract(
  resumed: JournaledPiSession["resumed"],
  contract: Readonly<Record<string, string>>,
): void {
  if (!resumed) return;
  const changed = Object.keys(contract).filter((part) => resumed.contract[part] !== contract[part]);
  if (changed.includes(RELEASE_PART)) {
    // An update changes most of the other parts too, and only this one tells the user why.
    const before = resumed.contract[RELEASE_PART];
    throw agentRunNotResumable(
      `Noesis was updated${before === undefined ? "" : ` from ${before}`} to ${contract[RELEASE_PART] ?? ""}, and work does not go on in another version`,
    );
  }
  if (changed.length > 0) throw agentRunNotResumable(`these changed: ${changed.join(", ")}`);
}

/**
 * Tells the model that time has passed, at the place where the run stopped, when it was long enough for
 * facts to have changed. After a shorter stop there is nothing the model has to know.
 */
export function addAbsenceNotice(harness: AgentHarness, writtenAt: string, resumedAt: string): () => void {
  const away = Date.parse(resumedAt) - Date.parse(writtenAt);
  if (!(away > LONG_ABSENCE_MS)) return () => undefined;
  const hours = Math.round(away / LONG_ABSENCE_MS);
  const passed =
    hours < 48
      ? `${String(hours)} ${hours === 1 ? "hour has" : "hours have"}`
      : `${String(Math.round(hours / 24))} days have`;
  const notice: UserMessage = {
    role: "user",
    content: [
      {
        type: "text",
        text: `[Message from Noesis, not from the user: about ${passed} passed since the last step, so files and facts may have changed.]`,
      },
    ],
    timestamp: Date.parse(resumedAt),
  };
  let position: number | undefined;
  return harness.hooks.on("transform_context", async ({ messages }) => {
    position ??= messages.length;
    return { messages: [...messages.slice(0, position), notice, ...messages.slice(position)] };
  });
}

/**
 * Stops a run at its next safe point while `isHeld` says so. Pi calls both hooks before it records that
 * the step begins, so a run that ends here shows no trace of it.
 */
export function holdAtSafePoint(
  harness: AgentHarness,
  run: { atSafePoint: boolean },
  signal: AbortSignal,
  isHeld: () => boolean,
): () => void {
  const hold = async (): Promise<undefined> => {
    while (isHeld() && !signal.aborted) {
      run.atSafePoint = true;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, HOLD_CHECK_MS);
        signal.addEventListener("abort", done, { once: true });
      });
    }
    run.atSafePoint = false;
    return undefined;
  };
  const disposers = [harness.hooks.on("before_request", hold), harness.hooks.on("before_tool", hold)];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** A steer that the process before took over but whose delivery nobody recorded. */
export interface TakenSteer {
  readonly text: string;
  /** Whether the model already has it. Otherwise it is still in the lane's own queue. */
  readonly consumed: boolean;
}

/** What a run that goes on did before, as its journal has it. */
export async function readRunSoFar(
  lane: AgentLane,
  firstSeq: number,
  delivered: AgentRunResume["delivered"],
) {
  const own = (await lane.findEntries({ order: "oldestFirst" }, TODO_CONTEXT)).flatMap((entry) =>
    entry.seq >= firstSeq && entry.type === "message" ? [entry.message] : [],
  );
  const [, ...said] = own.flatMap((message) => (message.role === "user" ? [userMessageText(message)] : []));
  const unrecorded = [...said];
  for (const text of delivered.steers) {
    const index = unrecorded.indexOf(text);
    if (index >= 0) unrecorded.splice(index, 1);
  }
  const watched = await lane.watch(TODO_CONTEXT);
  watched.unsubscribe();
  const waiting = watched.snapshot.queues.flatMap((item) =>
    item.kind === "steer" && item.type === "message" && item.message.role === "user"
      ? [userMessageText(item.message)]
      : [],
  );
  return {
    answers: own.filter((message): message is AssistantMessage => message.role === "assistant"),
    toolResults: own.filter((message) => message.role === "toolResult").length,
    /** Everything after the prompt that reached the model as a user message. */
    said,
    hasQueuedSteering: waiting.length > 0,
    takenSteers: [
      ...unrecorded.map((text): TakenSteer => ({ text, consumed: true })),
      ...waiting.map((text): TakenSteer => ({ text, consumed: false })),
    ],
  };
}
