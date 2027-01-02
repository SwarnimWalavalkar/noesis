import { runSurface, surfaceError } from "@noesis/surface-kit";
import { DEFAULT_API_BASE, createSlack, openWebSocket } from "./slack.ts";

const secret = (variable: string, name: string): string => {
  const value = process.env[variable];
  if (value === undefined || value === "")
    throw surfaceError(
      `${variable} is not set. Set the secret with \`noesis secrets set ${name}\`.`,
      "unusable",
    );
  return value;
};

await runSurface(
  async () =>
    await createSlack({
      botToken: secret("SLACK_BOT_TOKEN", "slack-bot-token"),
      appToken: secret("SLACK_APP_TOKEN", "slack-app-token"),
      apiBase: DEFAULT_API_BASE,
      openSocket: openWebSocket,
    }),
);
