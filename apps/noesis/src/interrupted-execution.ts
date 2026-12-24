import type { JsonValue } from "@noesis/domain";
import type { NoesisWorkspaceStore, ToolCallRecord } from "@noesis/workspace";
import { z } from "zod";

const LISTED_CALLS = 40;
const PREVIEW_CHARACTERS = 300;
const decoder = new TextDecoder();

/** What the Broker records of a call. Every call that code makes goes through it. */
const RequestSchema = z.object({ input: z.json() }).catch({ input: null });
const ResponseSchema = z.object({ output: z.json() }).catch({ output: null });

const preview = (value: JsonValue): string => {
  const text = JSON.stringify(value);
  return text.length > PREVIEW_CHARACTERS ? `${text.slice(0, PREVIEW_CHARACTERS)}…` : text;
};

const describe = (title: string, calls: readonly ToolCallRecord[], withResult: boolean): string[] => {
  if (calls.length === 0) return [];
  const listed = calls.slice(0, LISTED_CALLS).map(({ toolName, request, response }) => {
    const call = `- ${toolName} ${preview(RequestSchema.parse(request).input)}`;
    return withResult ? `${call} returned ${preview(ResponseSchema.parse(response).output)}` : call;
  });
  const more = calls.length - listed.length;
  return [title, ...listed, ...(more > 0 ? [`- and ${String(more)} more`] : [])];
};

/** The calls that a call made, and those that they made, in the order in which they started. */
function callsWithin(calls: readonly ToolCallRecord[], callId: string): readonly ToolCallRecord[] {
  const within = new Set([callId]);
  for (let size = 0; size !== within.size;) {
    size = within.size;
    for (const { toolCallId, parentToolCallId } of calls)
      if (parentToolCallId !== undefined && within.has(parentToolCallId)) within.add(toolCallId);
  }
  return calls.filter(({ toolCallId }) => toolCallId !== callId && within.has(toolCallId));
}

/**
 * What became of the code of an `execute` call that was running when Noesis stopped. Code that finished
 * has its recorded result. Code that had started is never run again: this throws what the records say it
 * did, for the model to go on from. Undefined means that it had not started.
 */
export async function readInterruptedExecution(
  workspace: NoesisWorkspaceStore,
  sessionId: string,
  callId: string,
) {
  const { codeExecutions, toolCalls, actionReviews } = workspace.operational;
  const execution = (await codeExecutions.listForSession(sessionId)).find(
    ({ logicalExecutionId, parentExecutionId }) =>
      logicalExecutionId === callId && parentExecutionId === undefined,
  );
  if (!execution) return undefined;
  const log = async (artifactId: string | undefined): Promise<string> => {
    const artifact = artifactId === undefined ? undefined : await workspace.getArtifactMetadata(artifactId);
    return artifact ? decoder.decode(await workspace.reads.readArtifact(artifact)) : "";
  };
  if (execution.status === "completed") {
    const { executionId, result = null, callCount, startedAt, completedAt = startedAt } = execution;
    return {
      executionId,
      value: result,
      stdout: await log(execution.stdoutArtifactId),
      stderr: await log(execution.stderrArtifactId),
      calls: callCount,
      durationMs: Date.parse(completedAt) - Date.parse(startedAt),
    };
  }
  if (execution.status === "failed") throw new Error(execution.error ?? "The code failed");

  const calls = callsWithin(await toolCalls.listForSession(sessionId), callId);
  const waiting: ToolCallRecord[] = [];
  const cutOff: ToolCallRecord[] = [];
  const joins: ToolCallRecord[] = [];
  const closedAt = new Date().toISOString();
  for (const call of calls) {
    if (call.status === "ambiguous") cutOff.push(call);
    if (call.status !== "requested" && call.status !== "running") continue;
    const review = await actionReviews.findForCall(call.toolCallId);
    const waited = review?.verdict === "flag" && !review.userDecision;
    // The code that made the call is gone, so nothing can take the answer any more.
    if (waited) await actionReviews.decide(review.reviewId, { decision: "cancelled", decidedAt: closedAt });
    (waited ? waiting : call.toolName === "agents.wait" ? joins : cutOff).push(call);
    await toolCalls.put({
      ...call,
      status: waited ? "failed" : "ambiguous",
      response: { error: "Noesis stopped during this call", reason: "interrupted" },
      completedAt: closedAt,
    });
  }
  throw new Error(
    [
      "Noesis stopped while this code ran. The code was not run again, and what it did by itself, outside of tools.*, is not known.",
      ...describe(
        "These calls it made had completed:",
        calls.filter(({ status }) => status === "completed"),
        true,
      ),
      ...describe(
        "These calls were cut off, and nobody recorded how they ended. A command they started may still be running. Check that and what they changed before you repeat them:",
        cutOff,
        false,
      ),
      ...describe(
        "These calls waited for the user's approval and did not run. Make them again if they are still needed:",
        waiting,
        false,
      ),
      ...describe(
        "These waits for subagents were cut off. The subagents go on by themselves, and the result of one that still works reaches you as a reminder. Do not start them again. To join one, call agents.wait with the same taskId:",
        joins,
        false,
      ),
    ].join("\n"),
  );
}
