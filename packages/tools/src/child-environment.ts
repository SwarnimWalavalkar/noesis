/**
 * The environment for processes that run the agent's commands and code. Noesis's own variables stay
 * out: they name its home, its server, and its token, which the agent's work never needs.
 */
export function childEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("NOESIS_")));
}
