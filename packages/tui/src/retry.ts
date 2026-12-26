import { hasErrorCode } from "@noesis/protocol";

const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 30_000;

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** A short gap passes unseen. A longer one is worth telling the person about, now and then. */
export const keepsFailing = (failures: number): boolean => failures % 3 === 0;

/** Asking again cannot help when the session is gone or the server speaks another protocol. */
const isFinal = (cause: unknown): boolean =>
  hasErrorCode(cause, "not-found") || hasErrorCode(cause, "version-mismatch");

/**
 * For an answer that is sent without anyone waiting for it. A final failure there must not end the
 * process as an unhandled rejection: the stream that follows the server reports it to the person.
 */
export const ignoreFinalFailure = (): undefined => undefined;

/**
 * Repeats an operation that is safe to repeat until it succeeds, waiting longer after each failure.
 * Returns undefined when the result stopped being wanted before that, and throws a final failure.
 */
export async function retryWhile<Result>(
  isWanted: () => boolean,
  attempt: () => Promise<Result>,
  onFailure: (cause: unknown, failures: number) => void = () => undefined,
): Promise<Result | undefined> {
  for (let failures = 1; ; failures += 1) {
    try {
      return await attempt();
    } catch (cause) {
      if (!isWanted()) return undefined;
      if (isFinal(cause)) throw cause;
      onFailure(cause, failures);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LONGEST_RETRY_MS)).unref();
      });
      if (!isWanted()) return undefined;
    }
  }
}
