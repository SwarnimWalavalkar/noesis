import { asText, field, runSurface, surfaceError } from "@noesis/surface-kit";
import { DEFAULT_API_BASE, createTelegram } from "./telegram.ts";

await runSurface(async ({ settings }) => {
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  if (token === undefined || token === "")
    throw surfaceError(
      "TELEGRAM_BOT_TOKEN is not set. Set the secret with `noesis secrets set telegram-bot-token`.",
      "unusable",
    );
  const apiBase = asText(field(settings, "apiBase")) ?? "";
  // A slash at the end would give addresses with two.
  return await createTelegram({
    token,
    apiBase: apiBase === "" ? DEFAULT_API_BASE : apiBase.replace(/\/+$/u, ""),
  });
});
