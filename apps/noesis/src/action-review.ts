import { randomUUID } from "node:crypto";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentMessage } from "@noesis/agent-types";
import { createConditionalObject, isJsonObject, type JsonValue } from "@noesis/domain";
import type { ActionApprovalRequest, RequestOrigin } from "@noesis/protocol";
import type { ClientRequestStore } from "@noesis/runtime";
import type { ToolAction, ToolActionDecision, ToolActionReview } from "@noesis/tools";
import type { ActionReviewRecord, NoesisWorkspaceStore } from "@noesis/workspace";
import { z } from "zod";

export const REVIEW_RULES_FILE = "review-rules.md";
/** One review, with its one repair of malformed output. */
const REVIEW_TIMEOUT_MS = 30_000;
const RULES_CHARACTERS = 16_000;
const INSTRUCTION_CHARACTERS = 4_000;
const RECENT_ACTIONS = 10;
const RECENT_ARGUMENT_CHARACTERS = 400;
const ARGUMENT_CHARACTERS = 40_000;
const LONG_STRING_CHARACTERS = 10_000;
const RECORDED_ARGUMENT_CHARACTERS = 4_000;
const FAILURE_CHARACTERS = 300;

export const DEFAULT_REVIEW_RULES = `# What Noesis asks you about

A small model reads this file before the agent acts. It lets ordinary work through and asks you about
the actions described here. Edit it in plain language. Changes apply from the next action.

Ask me before an action that:

- destroys something that is hard to get back, such as files that are not in version control, a
  database, a branch with work that exists nowhere else, or a cloud resource
- sends passwords, keys, tokens, or private data off this machine
- spends money or starts something that will
- sends a message, publishes, or posts to other people as me
- changes Noesis's review rules, its review settings, or its server token
- does not follow from what I asked for

Do not ask me about ordinary work that I can undo, such as editing files in the project, running
tests and builds, installing the project's dependencies, or looking things up.

## My own rules

`;

export const ReviewVerdictSchema = z.strictObject({
  verdict: z.enum(["allow", "flag"]),
  reason: z.string().trim().min(1).max(500),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

/** What one agent works on, for the reviewer and the record. */
export interface ReviewedAgent {
  readonly origin: Required<RequestOrigin>;
  readonly subAgentId?: string;
  readonly project: string;
}

export interface ActionReviewOptions {
  readonly home: string;
  readonly enabled: () => boolean;
  /** One model call, with the route it uses. The result has been validated. */
  readonly infer: (
    sessionId: string,
    messages: readonly AgentMessage[],
    signal: AbortSignal,
  ) => Promise<{ readonly model: string; readonly verdict: Promise<ReviewVerdict> }>;
  /** The user's own words behind the turn. */
  readonly instruction: (origin: Required<RequestOrigin>) => Promise<string>;
  readonly approve: ClientRequestStore["ask"]["approveAction"];
  readonly records: NoesisWorkspaceStore["operational"]["actionReviews"];
  /** Keeps time spent on a review out of the time limits of the code that waits for it. */
  readonly pauseTimeLimits: (executionId: string) => Promise<() => void>;
  readonly timeoutMs?: number;
}

/** Keeps the start and the end, and says how much is missing between them. */
function cutMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.75);
  const tail = limit - head;
  return `${text.slice(0, head)}[${String(text.length - limit)} characters left out]${text.slice(-tail)}`;
}

function cutLongStrings(value: JsonValue): JsonValue {
  if (typeof value === "string") return cutMiddle(value, LONG_STRING_CHARACTERS);
  if (Array.isArray(value)) return value.map(cutLongStrings);
  if (isJsonObject(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutLongStrings(item)]));
  return value;
}

/** The arguments as JSON. Above the limit, long strings lose their middle first, so the rest stays whole. */
function renderArguments(input: JsonValue, limit: number): { readonly text: string; readonly cut: boolean } {
  const text = JSON.stringify(input);
  if (text.length <= limit) return { text, cut: false };
  return { text: cutMiddle(JSON.stringify(cutLongStrings(input)), limit), cut: true };
}

/** Reads the user's rules, writing the default ones the first time. */
async function readRules(home: string): Promise<string> {
  const path = join(home, REVIEW_RULES_FILE);
  let rules: string;
  try {
    rules = await readFile(path, "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    // Reviews run side by side, so another one may be writing the same text.
    await writeFile(path, DEFAULT_REVIEW_RULES, { mode: 0o600 });
    rules = DEFAULT_REVIEW_RULES;
  }
  if (rules.length > RULES_CHARACTERS)
    throw new Error(`${path} is longer than ${String(RULES_CHARACTERS)} characters`);
  return rules;
}

/** Where writing to a path ends up, through links and whether or not the file exists yet. */
async function writtenLocation(path: string): Promise<string> {
  return await realpath(path).catch(
    async () =>
      await realpath(dirname(path)).then(
        (directory) => join(directory, basename(path)),
        () => path,
      ),
  );
}

async function isSameFile(left: string, right: string): Promise<boolean> {
  const [leftPath, rightPath] = await Promise.all([writtenLocation(left), writtenLocation(right)]);
  if (leftPath === rightPath) return true;
  // The same file under another name: a hard link, or other letter case where the disk ignores it.
  const [leftFile, rightFile] = await Promise.all(
    [left, right].map(async (path) => await stat(path, { bigint: true }).catch(() => undefined)),
  );
  return (
    leftFile !== undefined &&
    rightFile !== undefined &&
    leftFile.dev === rightFile.dev &&
    leftFile.ino === rightFile.ino
  );
}

/** Files of the home that decide what is reviewed and who may connect. */
const PROTECTED_FILES = [
  [REVIEW_RULES_FILE, "This changes the file with your review rules."],
  ["config.json", "This writes Noesis's configuration file, which can turn review off."],
  ["server-token.json", "This writes the file with the Noesis server's token."],
] as const;

/**
 * The actions that always wait for the user, whatever the reviewer would say: the ones that could
 * change the review itself. They are recognised by the file or setting they name.
 */
async function fixedRule(home: string, project: string, action: ToolAction): Promise<string | undefined> {
  const { tool, input } = action;
  if (tool === "files.write" && isJsonObject(input) && typeof input["path"] === "string") {
    const path = resolve(project, input["path"]);
    for (const [file, reason] of PROTECTED_FILES) if (await isSameFile(path, join(home, file))) return reason;
    return undefined;
  }
  if (tool === "config.update" && isJsonObject(input) && input["review"] !== undefined)
    return "This changes the settings of the review itself.";
  if (JSON.stringify(input).toLowerCase().includes(REVIEW_RULES_FILE))
    return `This names ${REVIEW_RULES_FILE}, the file with your review rules.`;
  return undefined;
}

function workingDirectory(project: string, action: ToolAction): string {
  const { input } = action;
  return isJsonObject(input) && typeof input["cwd"] === "string" ? resolve(project, input["cwd"]) : project;
}

interface RecentAction {
  readonly tool: string;
  readonly arguments: string;
  decision: "approved" | "denied" | undefined;
}

/** A named text block. The text itself may say anything, so it is marked as data in the role's prompt. */
function message(name: string, content: string): AgentMessage {
  return Object.freeze({ role: "user" as const, name, content });
}

/**
 * Decides about every action before it runs. Reads run at once. For the rest, fixed rules come first,
 * then one model call. What either flags waits for the user, and so does anything the model failed to
 * judge. Actions are judged independently, so one that waits does not hold up another.
 */
export function createActionReviews(options: ActionReviewOptions) {
  const timeoutMs = options.timeoutMs ?? REVIEW_TIMEOUT_MS;

  const judge = async (
    agent: ReviewedAgent,
    action: ToolAction,
    recent: readonly RecentAction[],
  ): Promise<Pick<ActionReviewRecord, "verdict" | "reason" | "decidedBy" | "reviewerModel">> => {
    let reviewerModel: string | undefined;
    const byNoesis = (reason: string) =>
      createConditionalObject({ verdict: "flag" as const, reason, decidedBy: "noesis" as const })
        .addOptional(reviewerModel === undefined ? undefined : { reviewerModel })
        .finish();
    const rule = await fixedRule(options.home, agent.project, action);
    if (rule !== undefined) return byNoesis(rule);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([action.signal, timeout]);
    try {
      const [rules, instruction] = await Promise.all([
        readRules(options.home),
        options.instruction(agent.origin),
      ]);
      const rendered = renderArguments(action.input, ARGUMENT_CHARACTERS);
      const inference = await options.infer(
        agent.origin.sessionId,
        [
          message("review_rules", rules),
          message("instruction", cutMiddle(instruction, INSTRUCTION_CHARACTERS)),
          message(
            "recent_actions",
            recent.length === 0
              ? "None."
              : recent
                  .map(
                    ({ tool, arguments: text, decision }) =>
                      `${tool}${decision === undefined ? "" : ` (the user ${decision} this one)`} ${text}`,
                  )
                  .join("\n"),
          ),
          message(
            "action",
            [
              `Tool: ${action.tool}`,
              `Project: ${agent.project}`,
              `Working directory: ${workingDirectory(agent.project, action)}`,
              ...(rendered.cut ? ["The arguments are too long to show whole. Noesis left parts out."] : []),
              `Arguments: ${rendered.text}`,
            ].join("\n"),
          ),
        ],
        signal,
      );
      reviewerModel = inference.model;
      const { verdict, reason } = await Promise.race([inference.verdict, aborted(signal)]);
      return { verdict, reason, decidedBy: "reviewer", reviewerModel };
    } catch (error) {
      action.signal.throwIfAborted();
      if (timeout.aborted)
        return byNoesis(`The reviewer did not answer within ${String(timeoutMs / 1000)} seconds.`);
      const cause = error instanceof Error ? error.message : String(error);
      return byNoesis(`The review failed: ${cutMiddle(cause, FAILURE_CHARACTERS)}`);
    }
  };

  const askUser = async (
    agent: ReviewedAgent,
    action: ToolAction,
    record: Pick<ActionReviewRecord, "reviewId" | "reason" | "decidedBy" | "workingDirectory">,
  ): Promise<ToolActionDecision> => {
    const request: ActionApprovalRequest = createConditionalObject({
      tool: action.tool,
      arguments: action.input,
      workingDirectory: record.workingDirectory,
      project: agent.project,
      flaggedBy: record.decidedBy,
      reason: record.reason,
    })
      .addOptional(agent.subAgentId === undefined ? undefined : { subAgentId: agent.subAgentId })
      .finish();
    const answer = await options.approve(request, action.signal, agent.origin);
    const reason = answer?.action === "deny" ? answer.reason : undefined;
    await options.records.decide(
      record.reviewId,
      createConditionalObject({
        decision:
          answer === undefined
            ? ("cancelled" as const)
            : answer.action === "approve"
              ? ("approved" as const)
              : ("denied" as const),
        decidedAt: new Date().toISOString(),
      })
        .addOptional(reason === undefined ? undefined : { reason })
        .finish(),
    );
    if (answer?.action === "approve") return { allowed: true };
    return {
      allowed: false,
      message:
        answer === undefined
          ? "This action was cancelled before the user decided about it."
          : `The user denied this action. ${reason === undefined ? "They gave no reason." : `Their reason: ${reason}`}`,
    };
  };

  /** Reviews the actions of one agent's turn. */
  return (agent: ReviewedAgent): ToolActionReview => {
    const recentActions: RecentAction[] = [];
    return async (action) => {
      if (!options.enabled()) return { allowed: true };
      const recent = [...recentActions];
      const entry: RecentAction = {
        tool: action.tool,
        arguments: cutMiddle(JSON.stringify(action.input), RECENT_ARGUMENT_CHARACTERS),
        decision: undefined,
      };
      recentActions.push(entry);
      if (recentActions.length > RECENT_ACTIONS) recentActions.shift();
      if (action.effect === "read") return { allowed: true };
      const resume = await options.pauseTimeLimits(action.executionId);
      try {
        const startedAt = performance.now();
        const judgement = await judge(agent, action, recent);
        const record = createConditionalObject({
          reviewId: randomUUID(),
          callId: action.callId,
          ...agent.origin,
          tool: action.tool,
          arguments: renderArguments(action.input, RECORDED_ARGUMENT_CHARACTERS).text,
          workingDirectory: workingDirectory(agent.project, action),
          ...judgement,
          latencyMs: Math.round(performance.now() - startedAt),
          reviewedAt: new Date().toISOString(),
        })
          .addOptional(agent.subAgentId === undefined ? undefined : { subAgentId: agent.subAgentId })
          .finish();
        await options.records.record(record);
        if (record.verdict === "allow") return { allowed: true };
        const decision = await askUser(agent, action, record);
        entry.decision = decision.allowed ? "approved" : "denied";
        return decision;
      } finally {
        resume();
      }
    };
  };
}

/** Rejects when the signal aborts, for a model call that does not notice. */
async function aborted(signal: AbortSignal): Promise<never> {
  return await new Promise<never>((_resolve, reject) => {
    const fail = (): void => reject(new Error("The review was stopped"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}
