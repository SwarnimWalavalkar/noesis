const TOP_LEVEL = `Noesis

Usage:
  noesis                       Start a new session in this directory
  noesis --continue            Go on with the last session of this directory
  noesis --resume [SESSION]    Choose an earlier session, or open this one
  noesis run "PROMPT"          Print the answer to one prompt, then exit
  noesis server start|stop|status
                               Look after the server that works in the background
  noesis triggers              See what runs on a schedule or when a webhook arrives
  noesis pause | resume        Stop everything triggers started, or let them run again
  noesis secrets               List the named secrets, such as those that webhooks sign with
  noesis reflect               Look for lessons in the last turns now
  noesis onboard               Set Noesis up
  noesis update                Install the newest release
  noesis --version             Print the version

More about one subject, with noesis help SUBJECT:
  sessions      Start, continue, and resume sessions, and noesis run
  server        Run, inspect, restart, and install the server
  triggers      Runs, checks, pauses, and the names of triggers
  webhooks      Start a trigger when something happens elsewhere
  surfaces      Reach Noesis outside the terminal, such as in a chat
  secrets       Keep named secrets, and see what protects every credential of the home
  reflection    What Noesis learns from past turns
  devices       Use this Noesis from another computer
  agent         Choose the provider, the model, and the reasoning level
  setup         Configuration, sign-in, skills, updates, and the home

--home PATH works with every command. Without it the home is ~/.noesis.`;

/** One block for each subject. Every option of every command is in one of them. */
const SUBJECTS = {
  sessions: `Sessions:
  noesis [tui]                 Start a new independent session
  noesis --continue            Resume the most recently active session of this directory
  noesis --resume              Choose a prior session of this directory interactively
  noesis --resume SESSION_ID   Resume that exact prior session
  --trust-workspace            Load the skills and MCP servers this directory selects. The server
                               trusts the directory until it stops
  --standalone                 Run everything in this process, without a server

One prompt without the terminal interface:
  noesis run "PROMPT"          Print the answer to one prompt in this directory, then exit
  git diff | noesis run        Read the prompt from standard input
  git diff | noesis run "PROMPT"   Send the input after the prompt
  --continue                   Put it into the most recently active session of this directory
  --session SESSION_ID         Put it into that session
  It exits with 0 when the turn completed, 1 when it failed and 130 when it was interrupted.

The latest session is ordered by last activity, then full trail ID ascending on ties.
A turn that was cut off when Noesis stopped goes on when it starts again.
Both take the options of \`noesis help agent\` and --server of \`noesis help devices\`.`,
  server: `Server:
  noesis and noesis run start a server in the background when none runs for this home, and use it.
  It serves every project, and its sessions and triggers go on when a terminal closes.

  noesis server start          Start it, if it does not run
  noesis server stop           Stop it once running turns finished their step, after at most 30 seconds.
                               They go on when it starts again. --now does not wait
  noesis server restart        Stop it and start it again, with the listeners it was started with
  noesis server status         Show what it does now. --json prints the same as data
  noesis server logs           Print the end of its log. -n LINES prints more, -f goes on with it
  noesis server install        Start it at login, and again if it dies (macOS and Linux)
  noesis server uninstall      Stop it and no longer start it at login
  noesis serve                 Run it in this terminal instead

  start, restart, and serve take these:
  --listen HOST:PORT|off       Also serve other devices. See noesis help devices
  --allow-any-address          With --listen, take an address that others can reach too
  --webhooks HOST:PORT|off     Take webhooks there. See noesis help webhooks

  noesis server invite, token, and login are in noesis help devices.`,
  triggers: `Triggers:
  A trigger is a file in the home's triggers directory. Ask Noesis to make or change one.
  Triggers run while the server does.

  noesis triggers              List them: when each runs next and how it last went
  noesis triggers runs NAME    Print its last runs. -n COUNT prints more or fewer, --json as data
  noesis triggers check NAME   Look at everything it needs to run, and say what to do about the rest
  noesis pause                 Stop everything triggers started, and start nothing more
  noesis resume                Let triggers run again
  --server URL                 The triggers of a server on another device`,
  surfaces: `Surfaces:
  A surface is a program of an installed integration that the server runs. Through it Noesis reaches
  you somewhere else, such as in a chat, and takes what you write there.

  noesis surfaces              List them: whether each runs, is connected, and has an owner
  noesis surfaces owner NAME ID
                               Say which account there is you. Only its messages are taken, and only it
                               is sent anything. The surface tells you your ID when you write to it
  noesis surfaces owner NAME --clear
                               Take that back. Nothing is taken or sent there until you set it again
  noesis secrets set NAME      Keep a secret that a surface needs. noesis surfaces says which is missing
  --server URL                 List the surfaces of a server on another device. The owner is set only
                               on the computer that runs Noesis`,
  webhooks: `Webhooks:
  noesis config set --webhooks 127.0.0.1:PORT   Take webhooks there, from the next server start on.
                               \`off\` forgets it. \`tailscale funnel PORT\` makes it reachable from the
                               internet, and senders use https://YOUR-MACHINE/hooks/TRIGGER
  noesis server restart        Start the server again, so that it does
  noesis serve --webhooks HOST:PORT   The same for one server in this terminal
  noesis secrets set NAME      Keep the secret that a trigger file names. See noesis help secrets
  noesis triggers check NAME   Send a signed test delivery that starts nothing, and say what is wrong`,
  secrets: `Secrets:
  Named secrets and every other credential of the home (auth.json, mcp-auth.json, mcp-secrets.json,
  secrets.json, server-token.json, server-tokens.json) are encrypted on this computer. Their key is in
  the macOS login keychain, in a systemd credential on Linux, or, where neither works, in secrets.key
  next to them, which protects nothing more than a file only you can read. A webhook trigger names
  the secret its sender signs with. Noesis can also ask you for one.

  noesis secrets               List their names, never their values
  noesis secrets set NAME      Ask for the secret without showing it, or read it from standard input,
                               and keep it
  noesis secrets remove NAME   Forget it
  noesis secrets status        Say what protects them, and why the key cannot be read when it can't
  noesis secrets key export    Print the key. Keep it somewhere safe: a restored or copied home needs
                               it, and Noesis cannot read the files without it
  noesis secrets key import    Take that key on another machine, from standard input or a masked input
  noesis secrets unseal        Write the files back as plain JSON, before going back to an older Noesis
  These go through the running server, which holds the key. Import and unseal need it stopped.
  The environment variable NOESIS_SECRET_NAME of the server replaces the kept one. NOESIS_SECRETS_KEY
  gives the key itself, for a container or a secrets manager, and NOESIS_SECRETS_PROVIDER=file chooses
  the key file when the key is first made`,
  reflection: `Reflection:
  noesis reflect               Look for lessons in the turns since the last reflection, now. It also
                               runs once a day, as its file triggers/reflect.md in the home says
  noesis reflect --last        Print what the last reflection reported
  noesis reflect --dry-run     Carry out none of its decisions. Print them next to what reflection after
                               each turn recorded for the same turns. --since DATE chooses the turns
  --server URL                 Do it on a server on another device
  noesis learning report       Print how learning went. --days N limits it to the last N days`,
  devices: `Other devices:
  On this computer:
  noesis config set --listen HOST:PORT   Also serve your other devices, from the next server start on.
                                    Use this computer's Tailscale address, which
                                    \`tailscale ip -4\` prints. \`off\` forgets it
  noesis server restart             Start the server again, so that it does
  noesis serve --listen HOST:PORT   The same for one server in this terminal
  noesis server invite              Print the command for the other device, and the token it asks for
  noesis server token               Print only the token. --new replaces it

  On the other device:
  noesis server login URL           Once: ask for that token and keep it
  --server URL                      Use that server, with noesis, run, triggers, reflect, pause,
                                    resume, or server status. NOESIS_SERVER_TOKEN replaces the kept
                                    token`,
  agent: `Agent options:
  --provider ID              openai-codex, anthropic, openrouter, opencode, or opencode-go
                             Pair with --model when changing providers
  --model ID                 Model (Codex default: gpt-5.6-sol)
  --thinking-level LEVEL     Reasoning level (default: high)
  They work with noesis, run, serve, inspect, rebuild, config show, and config set, which keeps them.`,
  setup: `Setup:
  noesis onboard               Set Noesis up in this terminal
  noesis config init           Write a configuration without asking anything
  noesis config show           Print the configuration in use
  noesis config set            Keep agent options, --listen HOST:PORT|off, or --webhooks HOST:PORT|off
  noesis auth status|login|logout [PROVIDER]
  noesis skills list|install|remove|update [SOURCE]
  noesis skills enable|disable NAME
  noesis integrations list     Print the integrations as data, with their settings
  noesis integrations install|update SOURCE
                               One that comes with Noesis, a folder, a Git URL, or npm:PACKAGE
  noesis integrations enable|disable|remove NAME
  noesis integrations set NAME KEY [VALUE]
                               Without a value, the default counts again. Commas separate a list
                               --workspace means those of this directory, with --trust-workspace
  noesis inspect               Print the sessions and Capabilities of the home as data
  noesis rebuild               Build the search index again
  noesis update                Install the newest release on your current npm channel globally. A running
                               server is stopped first and starts again with the new release. While
                               it works, nothing is changed without --now
  NOESIS_NO_UPDATE_CHECK=1     Disable the background startup update check

Home:
  Defaults to ~/.noesis.
  --home PATH overrides NOESIS_HOME.

Unknown options, conflicting startup arguments, and trailing operands are rejected.`,
} as const satisfies Record<string, string>;
type Subject = keyof typeof SUBJECTS;

/** Where the options of each command are described. */
const SUBJECT_OF_COMMAND = new Map<string, Subject>([
  ["run", "sessions"],
  ["serve", "server"],
  ["pause", "triggers"],
  ["resume", "triggers"],
  ["reflect", "reflection"],
  ["learning", "reflection"],
  ["onboard", "setup"],
  ["config", "setup"],
  ["auth", "setup"],
  ["skills", "setup"],
  ["integrations", "setup"],
  ["inspect", "setup"],
  ["rebuild", "setup"],
  ["update", "setup"],
]);

const isSubject = (name: string): name is Subject => Object.hasOwn(SUBJECTS, name);

/** The help for a subject or a command, or the short overview. */
export function helpFor(name: string | undefined): string {
  if (name === undefined || name === "tui" || name === "help") return TOP_LEVEL;
  const subject = isSubject(name) ? name : SUBJECT_OF_COMMAND.get(name);
  if (!subject)
    throw new Error(`There is no help about ${name}. Use one of: ${Object.keys(SUBJECTS).join(", ")}.`);
  return SUBJECTS[subject];
}
