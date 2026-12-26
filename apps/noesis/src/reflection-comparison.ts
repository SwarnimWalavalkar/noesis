import { type DurableJobRecord, type JsonValue, JsonValueSchema } from "@noesis/domain";
import { resolve } from "node:path";
import {
  CapabilityDecisionSchema,
  CapabilityPublicationResultSchema,
  CapabilityRefinementResultSchema,
  ProgramPromotionResultSchema,
} from "@noesis/learning";
import { CAPABILITY_REFLECTION_JOB_KIND, SESSION_REVIEW_JOB_KIND } from "@noesis/runtime";
import { writtenFileContent } from "@noesis/tools";
import { type NoesisWorkspaceStore, REFLECTION_TRIGGER, type ToolCallRecord } from "@noesis/workspace";
import { z } from "zod";
import { listJobs } from "./learning-report.ts";
import { OutcomeOutputSchema } from "./reflection.ts";
import { ErrorSchema } from "./turn-digest.ts";

const LINES = 40;
const WRITTEN_CHARACTERS = 1_500;

const oneLine = (text: string, limit = 400): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
};

const CallSchema = z.object({ input: JsonValueSchema });
const OutcomesSchema = z.object({
  outcomes: z.array(
    z.object({ turnId: z.string(), capabilityId: z.string(), result: z.string(), reason: z.string() }),
  ),
});
type Judgment = z.infer<typeof OutcomesSchema>["outcomes"][number];

const PerTurnPayloadSchema = z.object({ turn: z.object({ turnId: z.string() }) });
const SessionReviewPayloadSchema = z.object({ turnId: z.string() });
const PublishedSchema = z.union([CapabilityPublicationResultSchema, ProgramPromotionResultSchema]);
/** The other results of a job, such as skipped ones, changed nothing. */
const JobResultSchema = z.union([
  z.object({ results: z.array(PublishedSchema) }).transform(({ results }) => results),
  PublishedSchema.transform((result) => [result]),
]);

const list = (lines: readonly string[], none: string): readonly string[] =>
  lines.length === 0
    ? [`  ${none}`]
    : [
        ...lines.slice(0, LINES).map((line) => `  - ${line}`),
        ...(lines.length > LINES ? [`  … and ${String(lines.length - LINES)} more.`] : []),
      ];
const key = ({ turnId, capabilityId }: { readonly turnId: string; readonly capabilityId: string }): string =>
  `${turnId} ${capabilityId}`;
/** The judgments that one call recorded itself. Others named a use that was judged before, or none. */
const recordedBy = ({ response }: ToolCallRecord): readonly string[] =>
  (z.object({ output: OutcomeOutputSchema }).safeParse(response).data?.output.outcomes ?? []).flatMap(
    (outcome) => (outcome.status === "recorded" ? [key(outcome)] : []),
  );

/**
 * What a dry run of reflection decided, next to what per-turn reflection and session review recorded
 * for the same turns. The dry run's own tool calls are its decisions.
 */
export async function compareDryRun(
  workspace: NoesisWorkspaceStore,
  dryRun: {
    readonly sessionId: string;
    /** Where the paths it wrote to start. */
    readonly directory: string;
    /** The turns its model was shown, and how many there were to show. */
    readonly shown: ReadonlySet<string>;
    readonly waiting: number;
    /** Capabilities made since then were hidden from it. */
    readonly madeBefore: string | undefined;
  },
): Promise<string> {
  const { operational, capabilities } = workspace;
  const inWindow = dryRun.shown;
  const settled = (
    await Promise.all(
      Array.from(
        inWindow,
        async (turnId) => (await operational.foregroundTurns.get(turnId))?.settledAt ?? "",
      ),
    )
  ).sort();
  const definitions = await capabilities.listDefinitions();
  const names = new Map(definitions.map(({ capabilityId, name }) => [capabilityId, name]));
  const nameOf = (capabilityId: string): string => names.get(capabilityId) ?? capabilityId;
  const hidden = new Set(
    definitions.flatMap(({ capabilityId, createdAt }) =>
      dryRun.madeBefore !== undefined && createdAt >= dryRun.madeBefore ? [capabilityId] : [],
    ),
  );

  const calls = await operational.toolCalls.listForSession(dryRun.sessionId);
  const callsOf = (tool: string, ...statuses: readonly ToolCallRecord["status"][]) =>
    calls.filter(({ toolName, status }) => toolName === tool && statuses.includes(status));
  const inputOf = ({ request }: ToolCallRecord): JsonValue =>
    CallSchema.safeParse(request).data?.input ?? JsonValueSchema.parse(request);

  const describeDecision = (input: JsonValue): string | undefined => {
    const { evidenceTurns, ...decision } = z
      .looseObject({ evidenceTurns: z.array(z.string()).default([]) })
      .catch({ evidenceTurns: [] })
      .parse(input);
    const parsed = CapabilityDecisionSchema.safeParse(decision);
    if (!parsed.success) return oneLine(JSON.stringify(input));
    const { data } = parsed;
    if (data.decision === "no_change") return undefined;
    const turnsCited = `(${String(evidenceTurns.length)} turns cited)`;
    if (data.decision !== "create" && data.decision !== "revise")
      return `${data.decision} “${nameOf(data.capabilityId)}”: ${oneLine(data.reason)} ${turnsCited}`;
    const guidance = data.proposal.effects.flatMap((effect) =>
      effect.kind === "instruction" ? [effect.content] : [`Program ${effect.name}`],
    );
    return `${data.decision} “${data.proposal.name}”: ${oneLine(data.proposal.rationale)} ${turnsCited}\n      ${oneLine(guidance.join(" "), 600)}`;
  };
  // The publisher checked each of them as it would have in a real pass, so its answer says which count.
  const decisions: string[] = [];
  const rejected: string[] = [];
  for (const call of callsOf("capabilities.refine", "completed", "failed")) {
    const described = describeDecision(inputOf(call));
    if (described === undefined) continue;
    const result = z.object({ output: CapabilityRefinementResultSchema }).safeParse(call.response)
      .data?.output;
    const problem =
      call.status === "failed"
        ? ErrorSchema.parse(call.response)
        : result?.status === "stale" || result?.status === "library_changed"
          ? result.message
          : undefined;
    if (problem === undefined) decisions.push(described);
    else rejected.push(`${described}\n      rejected: ${oneLine(problem)}`);
  }
  const written = await Promise.all(
    callsOf("files.write", "completed").map(async (call) => {
      const input = inputOf(call);
      const { path } = z.looseObject({ path: z.string() }).parse(input);
      // It was not written, so the edit still applies to the file as it is.
      const content = await writtenFileContent(resolve(dryRun.directory, path), input).catch(() => "");
      return `write ${path}: ${oneLine(content, WRITTEN_CHARACTERS)}`;
    }),
  );
  const otherDecisions = [
    ...written,
    ...calls
      .filter(({ status, toolName }) => status === "denied" && toolName !== "execute")
      .map((call) => oneLine(`${call.toolName} ${JSON.stringify(inputOf(call))}`)),
  ];
  const judged: readonly Judgment[] = callsOf("capabilities.record_outcomes", "completed").flatMap((call) => {
    const recorded = new Set(recordedBy(call));
    return (OutcomesSchema.safeParse(inputOf(call)).data?.outcomes ?? []).filter((outcome) =>
      recorded.has(key(outcome)),
    );
  });

  const completed = async (kind: string, turnOf: (job: DurableJobRecord) => string | undefined) =>
    (await listJobs(workspace, kind, undefined)).filter(
      (job) => job.status === "completed" && inWindow.has(turnOf(job) ?? ""),
    );
  const [perTurn, reviews] = await Promise.all([
    completed(
      CAPABILITY_REFLECTION_JOB_KIND,
      ({ payload }) => PerTurnPayloadSchema.safeParse(payload).data?.turn.turnId,
    ),
    completed(
      SESSION_REVIEW_JOB_KIND,
      ({ payload }) => SessionReviewPayloadSchema.safeParse(payload).data?.turnId,
    ),
  ]);
  const published = (source: string, found: readonly DurableJobRecord[]): readonly string[] =>
    found.flatMap((job) =>
      (JobResultSchema.safeParse(job.result).data ?? []).flatMap((result) =>
        !("capabilityId" in result) || result.status === "stale"
          ? []
          : [
              `${result.status} “${nameOf(result.capabilityId)}”: ${oneLine(result.message)} (${source}, ${job.completedAt?.slice(0, 16) ?? ""})`,
            ],
      ),
    );
  const byPasses = new Set(
    (
      await operational.turnReads.listRunCalls({
        trigger: REFLECTION_TRIGGER,
        tool: "capabilities.record_outcomes",
      })
    ).flatMap(recordedBy),
  );
  const allRecorded = (
    await Promise.all(Array.from(inWindow, async (turnId) => await capabilities.listTurnOutcomes(turnId)))
  )
    .flat()
    .filter((outcome) => !byPasses.has(key(outcome)));
  const recorded = allRecorded.filter(({ capabilityId }) => !hidden.has(capabilityId));
  const ofHidden = allRecorded.length - recorded.length;

  const before = new Map(recorded.map((outcome) => [key(outcome), outcome]));
  const now = new Map(judged.map((outcome) => [key(outcome), outcome]));
  const both = judged.filter((outcome) => before.has(key(outcome)));
  const different = both.filter((outcome) => before.get(key(outcome))?.result !== outcome.result);
  const judgment = ({ turnId, capabilityId, result, reason }: Judgment): string =>
    `${result} “${nameOf(capabilityId)}” in ${turnId}: ${oneLine(reason, 200)}`;

  const conversation = await operational.messages.listForSession(dryRun.sessionId);
  const lastTurnId = conversation.findLast(({ metadata }) => typeof metadata["turnId"] === "string")
    ?.metadata["turnId"];
  const ended =
    typeof lastTurnId === "string" ? (await operational.foregroundTurns.get(lastTurnId))?.status : undefined;
  const report = conversation
    .findLast(({ role, content }) => role === "assistant" && content.trim().length > 0)
    ?.content.trim();
  return [
    `Dry run of reflection. The pass read ${String(inWindow.size)} of ${String(dryRun.waiting)} turns${settled[0] ? `, ${settled[0].slice(0, 16)} to ${settled.at(-1)?.slice(0, 16) ?? ""} UTC` : ""}.`,
    "None of its decisions was carried out, and its own code could write no files and start no programs. It could still change the times and permissions of files, use the network, and signal other processes, and only the action review, when that is on, judged this.",
    ...(ended === "completed" ? [] : ["The pass did not finish, so what it decided is not all of it."]),
    "",
    "THE PASS would have made these Capability decisions:",
    ...list(decisions, "None."),
    ...(rejected.length > 0
      ? ["A real pass would have been refused these:", ...list(rejected, "None.")]
      : []),
    "It would also have done this:",
    ...list(otherDecisions, "Nothing else."),
    `It judged ${String(judged.length)} uses of Capabilities.`,
    "",
    "PER-TURN REFLECTION and session review recorded these for the same turns:",
    ...list([...published("turn", perTurn), ...published("session review", reviews)], "None."),
    `They judged ${String(recorded.length)} uses of Capabilities.`,
    ...(ofHidden > 0
      ? [`They also judged ${String(ofHidden)} of Capabilities made since, which the pass could not see.`]
      : []),
    "",
    `JUDGMENTS: both judged ${String(both.length)} uses, and differ on ${String(different.length)}.`,
    ...different
      .slice(0, LINES)
      .map(
        (outcome) =>
          `  - ${judgment(outcome)}\n      per-turn said ${before.get(key(outcome))?.result ?? ""}: ${oneLine(before.get(key(outcome))?.reason ?? "", 200)}`,
      ),
    "Only the pass judged:",
    ...list(judged.filter((outcome) => !before.has(key(outcome))).map(judgment), "None."),
    "Only per-turn reflection judged:",
    ...list(recorded.filter((outcome) => !now.has(key(outcome))).map(judgment), "None."),
    "",
    "THE PASS'S OWN REPORT:",
    report ?? "None.",
  ].join("\n");
}
