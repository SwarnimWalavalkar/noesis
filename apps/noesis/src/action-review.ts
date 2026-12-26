import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentMessage } from "@noesis/agent-types";
import { createConditionalObject, isJsonObject, type JsonObject } from "@noesis/domain";
import type { ActionApprovalRequest, RequestOrigin } from "@noesis/protocol";
import { CREDENTIAL_FILES, openCredentialFile } from "@noesis/credentials";
import { createRedactor, type ClientRequestStore } from "@noesis/runtime";
import {
  type ToolAction,
  type ToolActionDecision,
  type ToolActionReview,
  writtenFileContent,
} from "@noesis/tools";
import type { ActionReviewRecord, NoesisWorkspaceStore } from "@noesis/workspace";
import { z } from "zod";
import { parseTriggerFile } from "./trigger-files.ts";

export const REVIEW_RULES_FILE = "review-rules.md";
/** One review, with its one repair of malformed output. */
const REVIEW_TIMEOUT_MS = 30_000;
const RULES_CHARACTERS = 16_000;
const INSTRUCTION_CHARACTERS = 4_000;
/** What the reviewer sees of what the user said in the session before a trigger woke it. */
export const EARLIER_INSTRUCTIONS = 20;
const EARLIER_INSTRUCTION_CHARACTERS = 1_000;
const RECENT_ACTIONS = 10;
const RECENT_ARGUMENT_CHARACTERS = 400;
const DENIED_ACTIONS = 20;
const DENIED_ARGUMENT_CHARACTERS = 1_000;
/** A written file of about 4,000 lines. The reviewer sees a longer action not at all, and the user decides. */
const ACTION_CHARACTERS = 160_000;
const RECORDED_ARGUMENT_CHARACTERS = 4_000;
const FAILURE_CHARACTERS = 300;
const DESCRIPTION_CHARACTERS = 1_000;
const DESCRIPTIONS_CHARACTERS = 8_000;
const OWN_RULES_HEADING = "## My own rules";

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

${OWN_RULES_HEADING}

`;

export const ReviewVerdictSchema = z.strictObject({
  verdict: z.enum(["allow", "flag"]),
  reason: z.string().trim().min(1).max(500),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;
export const ReviewRuleSchema = z.strictObject({ rule: z.string().min(1).max(500) });

/** The sentence on one line, so that it stays one entry of the list in the file. */
export function ruleLine(rule: string): string {
  const line = rule.replace(/\s+/gu, " ").trim();
  if (!line) throw new Error("The sentence is empty.");
  return line;
}

/** How much the reviewer's model must be able to take in: one action, and the other messages around it. */
export const REVIEW_INPUT_LIMITS = Object.freeze({
  maxCharactersPerMessage: ACTION_CHARACTERS,
  // The other messages, tool descriptions among them, fit in what is left.
  maxTotalCharacters: ACTION_CHARACTERS + 80_000,
});

/** What one agent works on, for the reviewer and the record. */
export interface ReviewedAgent {
  readonly origin: Required<RequestOrigin>;
  readonly subAgentId?: string;
  readonly project: string;
  /** Set when a flagged action is turned down at once, with this message, instead of asking the user. */
  readonly refuseFlagged?: string;
  /** Set when the built-in trigger started this work as a reflection pass, as its inbox item says. */
  readonly reflectionPass?: boolean;
  readonly startedBy: "user" | "trigger" | "agent";
  /** The trigger behind this work. A rule that the user kept for one trigger is only for that one. */
  readonly trigger?: string;
  /**
   * The calls a turn made before a restart, when it goes on after one. A call it makes again is not
   * judged a second time.
   */
  readonly callsBefore?: readonly Pick<ToolAction, "tool" | "input">[];
  /** The tools of the turn's frozen catalog, so the reviewer learns what a named one does. */
  readonly tools?: () => readonly ReviewedTool[];
}

/** One tool of the catalog as its definition describes it. `mcpServer` wrote the description, if one did. */
export interface ReviewedTool {
  readonly name: string;
  readonly description: string;
  readonly mcpServer?: string;
}

/**
 * A trigger's prompt is text of a file that the agent may have written, so it is not the user's word.
 * `user_earlier` is what the user said in the session before the trigger woke it.
 */
export interface Instruction {
  readonly from: "user" | "user_earlier" | "trigger_file";
  readonly text: string;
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
  /** What the turn works on, with who said it. */
  readonly instruction: (origin: Required<RequestOrigin>) => Promise<readonly Instruction[]>;
  readonly approve: ClientRequestStore["ask"]["approveAction"];
  /** Told about each flagged action, and again once an action that waited does not wait any more. */
  readonly onFlagged: (
    agent: ReviewedAgent,
    action: {
      readonly tool: string;
      readonly reason: string;
      readonly state: "refused" | "waiting" | "over";
    },
  ) => Promise<void>;
  readonly records: NoesisWorkspaceStore["operational"]["actionReviews"];
  /** Takes known secrets out of text before it is recorded. */
  readonly redact: (text: string) => Promise<string>;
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

/** Shorter values in the credential files are names and states. Replacing them would garble ordinary text. */
const MIN_SECRET_CHARACTERS = 16;

/** Takes every stored credential of the home out of a text. The stores open the sealed files. */
export function createCredentialRedaction(home: string): (text: string) => Promise<string> {
  return async (text) => {
    const redactor = createRedactor();
    for (const file of CREDENTIAL_FILES) {
      const content = (await openCredentialFile(join(home, file)).catch(() => undefined)) ?? "null";
      // BOUNDARY: A reviver sees every value, whatever the file's own format is.
      JSON.parse(content, (_key, value: unknown) => {
        if (typeof value === "string" && value.length >= MIN_SECRET_CHARACTERS && !URL.canParse(value)) {
          redactor.remember(value);
          // The text that is recorded is JSON, where a quote or a backslash in a value is escaped.
          const escaped = JSON.stringify(value).slice(1, -1);
          if (escaped !== value) redactor.remember(escaped);
        }
        return value;
      });
    }
    return redactor.redact(text);
  };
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

/** What the reviewer needs to write a rule that lets a trigger do this again. */
export function ruleMessages(trigger: string, action: ActionApprovalRequest): readonly AgentMessage[] {
  const { tool, project, workingDirectory, program, reason } = action;
  const described = JSON.stringify({
    tool,
    project,
    workingDirectory,
    arguments: action.arguments,
    ...(program ? { savedCode: program.source } : undefined),
  });
  if (described.length > ACTION_CHARACTERS) throw new Error("The action is too long for the reviewer.");
  return [
    message("task", JSON.stringify({ kind: "write_rule", trigger, flaggedBecause: reason })),
    message("action", described),
  ];
}

/** Adds a rule at the end of the user's own ones. Only their decision on the approval screen calls it. */
export async function keepReviewRule(home: string, rule: string): Promise<void> {
  const path = join(home, REVIEW_RULES_FILE);
  const lines = (await readRules(home)).trimEnd().split("\n");
  let heading = lines.findIndex((line) => line.trim() === OWN_RULES_HEADING);
  if (heading < 0) heading = lines.push("", OWN_RULES_HEADING) - 1;
  const next = lines.findIndex((line, index) => index > heading && /^#{1,2} /u.test(line));
  let end = next < 0 ? lines.length : next;
  while (end > heading + 1 && !lines[end - 1]?.trim()) end -= 1;
  const written = `- ${rule}`;
  if (lines.slice(heading + 1, end).includes(written)) return;
  lines.splice(end, 0, ...(end === heading + 1 ? ["", written] : [written]));
  const text = `${lines.join("\n")}\n`;
  if (text.length > RULES_CHARACTERS)
    throw new Error(`${path} has no room for another rule. Shorten it first.`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, await realpath(path));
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
 * The actions that always wait for the user, whatever the reviewer would say: changing the review
 * itself with the tools made for that. Other ways to the same files, such as a shell command, can only
 * be judged by the reviewer.
 */
async function fixedRule(home: string, project: string, action: ToolAction): Promise<string | undefined> {
  const { tool, input } = action;
  if (tool === "files.write" && isJsonObject(input) && typeof input["path"] === "string") {
    const path = resolve(project, input["path"]);
    for (const [file, reason] of PROTECTED_FILES) if (await isSameFile(path, join(home, file))) return reason;
  }
  if (tool === "config.update" && isJsonObject(input) && input["review"] !== undefined)
    return "This changes the settings of the review itself.";
  return undefined;
}

/** The whole trigger file that a write would leave, because an edit shows only a part of the prompt. */
async function writtenTriggerFile(
  home: string,
  project: string,
  { tool, input }: ToolAction,
): Promise<string | undefined> {
  if (tool !== "files.write" || !isJsonObject(input) || typeof input["path"] !== "string") return undefined;
  const path = await writtenLocation(resolve(project, input["path"]));
  if (dirname(path) !== (await writtenLocation(join(home, "triggers")))) return undefined;
  // An edit that does not fit the file fails when it runs, and changes nothing.
  return await writtenFileContent(path, input).catch(() => undefined);
}

/** A trigger file with a mistake never runs, so the agent learns of it while it can still correct it. */
async function triggerFileMistake(
  home: string,
  project: string,
  action: ToolAction,
): Promise<string | undefined> {
  const text = await writtenTriggerFile(home, project, action);
  if (text === undefined || !isJsonObject(action.input) || typeof action.input["path"] !== "string")
    return undefined;
  const path = resolve(project, action.input["path"]);
  if (!path.endsWith(".md")) return undefined;
  const file = parseTriggerFile(path, text);
  return file.ok ? undefined : `Nothing was written, because this trigger would never run. ${file.error}`;
}

function workingDirectory(project: string, action: ToolAction): string {
  const { input } = action;
  return isJsonObject(input) && typeof input["cwd"] === "string" ? resolve(project, input["cwd"]) : project;
}

interface RecentAction {
  readonly tool: string;
  readonly arguments: string;
  decision: "approved" | "did not run" | undefined;
}

/** One line of JSON for each item, so no text in one of them can pass for another item or field. */
const asLines = (items: readonly JsonObject[]): string =>
  items.length === 0 ? "None." : items.map((item) => JSON.stringify(item)).join("\n");

const isNameCharacter = (character: string | undefined): boolean =>
  character !== undefined && /[\w$]/u.test(character);

/** Whether the name occurs in the text as a whole name, and not as a part of a longer one. */
function mentions(text: string, name: string): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1))
    if (!isNameCharacter(text[at - 1]) && !isNameCharacter(text[at + name.length])) return true;
  return false;
}

/**
 * What the tools of an action do: the one it calls, and those whose names its code contains. Each is
 * cut to a bound, and the ones past the total are only counted.
 */
function toolDescriptions(tools: readonly ReviewedTool[], action: ToolAction): readonly JsonObject[] {
  const { input } = action;
  const code = [
    action.tool === "execute" && isJsonObject(input) && typeof input["source"] === "string"
      ? input["source"]
      : undefined,
    action.program?.source,
  ].filter((text) => text !== undefined);
  const named = [
    ...tools.filter(({ name }) => name === action.tool),
    ...tools.filter(({ name }) => name !== action.tool && code.some((text) => mentions(text, name))),
  ];
  const lines: JsonObject[] = [];
  let total = 0;
  let leftOut = 0;
  for (const { name, description, mcpServer } of named) {
    const line = createConditionalObject({
      tool: name,
      from: mcpServer === undefined ? "noesis" : "mcp_server",
    })
      .addOptional(mcpServer === undefined ? undefined : { server: mcpServer })
      .add({ description: cutMiddle(description, DESCRIPTION_CHARACTERS) })
      .finish();
    const length = JSON.stringify(line).length;
    if (total + length > DESCRIPTIONS_CHARACTERS) leftOut += 1;
    else {
      total += length;
      lines.push(line);
    }
  }
  return leftOut === 0 ? lines : [...lines, { leftOut, why: "More descriptions than the reviewer reads." }];
}

const recentAction = ({ tool, input }: Pick<ToolAction, "tool" | "input">): RecentAction => ({
  tool,
  arguments: cutMiddle(JSON.stringify(input), RECENT_ARGUMENT_CHARACTERS),
  decision: undefined,
});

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
    const triggerFile = await writtenTriggerFile(options.home, agent.project, action);
    const described = JSON.stringify({
      // Beside the action, because a trigger's prompt may claim to be another trigger.
      byTrigger: agent.trigger ?? null,
      tool: action.tool,
      project: agent.project,
      workingDirectory: workingDirectory(agent.project, action),
      arguments: action.input,
      ...(action.program ? { savedCode: action.program.source } : undefined),
      ...(triggerFile === undefined ? undefined : { resultingTriggerFile: triggerFile }),
    });
    if (described.length > ACTION_CHARACTERS)
      return byNoesis(
        `This action is ${String(described.length)} characters long, which is more than the reviewer reads.`,
      );
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([action.signal, timeout]);
    try {
      const [rules, instruction, denied] = await Promise.all([
        readRules(options.home),
        options.instruction(agent.origin),
        options.records.listDenied(agent.origin.sessionId, DENIED_ACTIONS),
      ]);
      const inference = await options.infer(
        agent.origin.sessionId,
        [
          message("review_rules", rules),
          message(
            "turn",
            JSON.stringify(
              createConditionalObject({
                noesisHome: options.home,
                startedBy: agent.startedBy,
              })
                .addOptional(agent.reflectionPass ? { kind: "reflection_pass" } : undefined)
                .addOptional(agent.callsBefore ? { continuedAfterRestart: true } : undefined)
                .finish(),
            ),
          ),
          message(
            "instruction",
            asLines(
              instruction.map(({ from, text }) => ({
                from,
                ...(from === "trigger_file" && agent.trigger !== undefined
                  ? { trigger: agent.trigger }
                  : undefined),
                text: cutMiddle(
                  text,
                  from === "user_earlier" ? EARLIER_INSTRUCTION_CHARACTERS : INSTRUCTION_CHARACTERS,
                ),
              })),
            ),
          ),
          message(
            "denied_actions",
            asLines(
              denied.map((record) => ({
                tool: record.tool,
                arguments: cutMiddle(record.arguments, DENIED_ARGUMENT_CHARACTERS),
                usersReason: record.userDecision?.reason ?? "None given.",
              })),
            ),
          ),
          message(
            "recent_actions",
            asLines(
              recent.map(({ tool, arguments: text, decision }) => ({
                tool,
                arguments: text,
                usersDecision: decision ?? "Not asked.",
              })),
            ),
          ),
          message("tool_descriptions", asLines(toolDescriptions(agent.tools?.() ?? [], action))),
          message("action", described),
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

  const denied = (reason: string | undefined) => ({
    allowed: false as const,
    message: `The user denied this action. ${reason === undefined ? "They gave no reason." : `Their reason: ${reason}`}`,
  });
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
      .addOptional(action.program ? { program: action.program } : undefined)
      .addOptional(agent.subAgentId === undefined ? undefined : { subAgentId: agent.subAgentId })
      .finish();
    const answer = await options.approve(request, action.signal, agent.origin);
    const reason =
      answer?.action === "deny"
        ? answer.reason
        : answer?.action === "unavailable"
          ? answer.message
          : undefined;
    await options.records.decide(
      record.reviewId,
      createConditionalObject({
        decision:
          answer?.action === "approve"
            ? ("approved" as const)
            : answer?.action === "deny"
              ? ("denied" as const)
              : ("cancelled" as const),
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
          : answer.action === "unavailable"
            ? `This action needs the user's approval and did not run. ${answer.message}`
            : denied(reason).message,
    };
  };

  /** What was already decided about a call that a turn makes again after a restart. */
  const decidedBefore = async (
    agent: ReviewedAgent,
    action: ToolAction,
    record: ActionReviewRecord,
  ): Promise<ToolActionDecision> => {
    const { userDecision, tool, reason } = record;
    if (record.verdict === "allow" || userDecision?.decision === "approved") return { allowed: true };
    if (userDecision?.decision === "denied") return denied(userDecision.reason);
    const refused = userDecision ? userDecision.reason : agent.refuseFlagged;
    if (userDecision || refused !== undefined)
      return {
        allowed: false,
        message: refused ?? "This action was cancelled before the user decided about it.",
      };
    await options.onFlagged(agent, { tool, reason, state: "waiting" });
    return await askUser(agent, action, record).finally(
      async () => await options.onFlagged(agent, { tool, reason, state: "over" }),
    );
  };

  /** Reviews the actions of one agent's turn. */
  return (agent: ReviewedAgent): ToolActionReview => {
    const recentActions = (agent.callsBefore ?? []).slice(-RECENT_ACTIONS).map(recentAction);
    return async (action) => {
      const mistake = await triggerFileMistake(options.home, agent.project, action);
      if (mistake !== undefined) return { allowed: false, message: mistake };
      // The fixed rule holds with the review turned off too, or the agent could change it unseen.
      if (!options.enabled() && (await fixedRule(options.home, agent.project, action)) === undefined)
        return { allowed: true };
      const recent = [...recentActions];
      const entry = recentAction(action);
      recentActions.push(entry);
      if (recentActions.length > RECENT_ACTIONS) recentActions.shift();
      if (action.effect === "read") return { allowed: true };
      const resume = await options.pauseTimeLimits(action.executionId);
      try {
        const earlier = agent.callsBefore ? await options.records.findForCall(action.callId) : undefined;
        if (earlier) {
          const decision = await decidedBefore(agent, action, earlier);
          entry.decision =
            earlier.verdict === "allow" ? undefined : decision.allowed ? "approved" : "did not run";
          return decision;
        }
        const startedAt = performance.now();
        const judgement = await judge(agent, action, recent);
        const record = createConditionalObject({
          reviewId: randomUUID(),
          callId: action.callId,
          ...agent.origin,
          tool: action.tool,
          arguments: cutMiddle(
            await options.redact(JSON.stringify(action.input)),
            RECORDED_ARGUMENT_CHARACTERS,
          ),
          workingDirectory: workingDirectory(agent.project, action),
          ...judgement,
          latencyMs: Math.round(performance.now() - startedAt),
          reviewedAt: new Date().toISOString(),
        })
          .addOptional(agent.subAgentId === undefined ? undefined : { subAgentId: agent.subAgentId })
          .finish();
        await options.records.record(record);
        if (record.verdict === "allow") return { allowed: true };
        const { tool, reason } = record;
        if (agent.refuseFlagged !== undefined) {
          await options.records.decide(record.reviewId, {
            decision: "cancelled",
            decidedAt: new Date().toISOString(),
            reason: agent.refuseFlagged,
          });
          entry.decision = "did not run";
          await options.onFlagged(agent, { tool, reason, state: "refused" });
          return { allowed: false, message: `${agent.refuseFlagged} The reason it was flagged: ${reason}` };
        }
        await options.onFlagged(agent, { tool, reason, state: "waiting" });
        const decision = await askUser(agent, action, record).finally(
          async () => await options.onFlagged(agent, { tool, reason, state: "over" }),
        );
        entry.decision = decision.allowed ? "approved" : "did not run";
        return decision;
      } finally {
        resume();
      }
    };
  };
}

/** Rejects when the signal aborts, for a model call that does not notice. */
export async function aborted(signal: AbortSignal): Promise<never> {
  return await new Promise<never>((_resolve, reject) => {
    const fail = (): void => reject(new Error("The review was stopped"));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}
