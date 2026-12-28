import type {
  AgentRuntimeRequest,
  FrozenPastToolCall,
  FrozenTurnPlan,
  PastToolCall,
} from "@noesis/agent-types";
import { renderFrozenConversationHistoryContent } from "@noesis/agent-types";
import { createConditionalObject } from "@noesis/domain";
import { projectComposerAttachmentImages } from "@noesis/runtime";
import type { NoesisWorkspaceStore } from "@noesis/workspace";
import { pastToolCall } from "./past-tool-calls.ts";

/** Reads the calls that a plan names. The runtime checks them against the plan's digests. */
export async function resolvePastToolCalls(
  workspace: NoesisWorkspaceStore,
  references: readonly FrozenPastToolCall[] = [],
): Promise<readonly PastToolCall[]> {
  const calls = await Promise.all(
    references.map(async ({ toolCallId, result }) => {
      const record = await workspace.operational.toolCalls.get(toolCallId);
      return record && (await pastToolCall(record, result, workspace.paths.artifacts));
    }),
  );
  return calls.filter((call) => call !== undefined);
}

/** Resolve retained image bytes and tool calls, once per request. Frozen plans retain references. */
export async function resolveAttachmentHistory(
  workspace: NoesisWorkspaceStore,
  plan: FrozenTurnPlan,
  validateImages?: (images: readonly { mimeType: string; data: string }[]) => void,
): Promise<NonNullable<AgentRuntimeRequest["history"]>> {
  const history: NonNullable<AgentRuntimeRequest["history"]>[number][] = [];
  if (plan.contextCheckpoint)
    history.push({
      role: "assistant",
      content: plan.contextCheckpoint.summary,
      createdAt: plan.contextCheckpoint.createdAt,
      toolCalls: await resolvePastToolCalls(workspace, plan.contextCheckpoint.toolCalls),
    });
  for (const entry of plan.conversationHistory ?? []) {
    const attachments = entry.attachments ?? [];
    const projection = await projectComposerAttachmentImages(workspace, attachments, validateImages);
    history.push(
      createConditionalObject({
        role: entry.role,
        content: renderFrozenConversationHistoryContent(entry),
        createdAt: entry.createdAt,
        toolCalls: await resolvePastToolCalls(workspace, entry.toolCalls),
      })
        .addOptional(
          attachments.length > 0
            ? {
                attachments,
                images: projection.images,
                omittedImageArtifactIds: projection.omittedArtifactIds,
              }
            : undefined,
        )
        .finish(),
    );
  }
  return Object.freeze(history);
}
