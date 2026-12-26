import { type ApplicationMcpIntegration, createApplicationMcp } from "../../src/mcp-integration.ts";

type McpInput = Parameters<typeof createApplicationMcp>[0];

/** One project's MCP servers with the global ones behind them, closed together. */
export function createApplicationMcpIntegration(
  input: Omit<McpInput, "directory"> & {
    readonly projectDirectory: string;
    readonly workspaceTrusted: boolean;
  },
): ApplicationMcpIntegration {
  const mcp = createApplicationMcp({ ...input, directory: input.home });
  const project = mcp.openProject(input.projectDirectory, input.workspaceTrusted);
  return Object.freeze({
    ...project,
    close: async () => {
      await Promise.all([project.close(), mcp.close()]);
    },
  });
}
