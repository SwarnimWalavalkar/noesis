import { runSurface, surfaceError } from "@noesis/surface-kit";
import { createDiscord } from "./discord.ts";

await runSurface(async () => {
  const token = process.env["DISCORD_BOT_TOKEN"];
  if (token === undefined || token === "")
    throw surfaceError(
      "DISCORD_BOT_TOKEN is not set. Set the secret with `noesis secrets set discord-bot-token`.",
      "unusable",
    );
  return createDiscord({ token });
});
