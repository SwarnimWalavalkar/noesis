---
name: slack-bot
description: Reach the user in the direct message of their own Slack bot with `surfaces.send`, and write well for a chat. Use it when something should reach the user while they are away from the terminal, when they ask to be told on Slack, or when you answer a message that came from the bot's direct message. It is not for reading Slack or for posting as the user.
---

# Slack bot

This integration brings a surface named `slack-bot`: a bot that only the user talks to, in its direct message in Slack. What the user writes there reaches you as their message, and your final answer to it goes back into the same thread by itself. `surfaces.list` says whether the surface is connected and has an owner.

The bot is not the user. It cannot read channels, search, or post anywhere but in that direct message. Posting or reading as the user is what the `slack` integration does, when it is installed.

## When to write there

Send with `surfaces.send({ surface: "slack-bot", text })` when the user is not at the terminal and should know now:

- work of a trigger found something they asked to be told about;
- a long task they left is done, or it is stuck and needs them;
- they asked for a reminder or a note on Slack.

Do not send what can wait until they look at the session, and do not send the same thing to the terminal and to Slack. What the user said about when to use Slack comes before these rules. For an answer to a message that came from the bot's direct message, just answer. Do not call `surfaces.send` for it, or it arrives twice.

A message that you send by your own choice is posted outside any thread, and what the user answers in its thread comes back to your session. Each message the user writes outside a thread starts a thread, and so a session, of its own. When `surfaces.send` returns `queued`, the message was not shown within a few seconds and goes out by itself, and `detail` says why. Say so if it matters, and do not send it again.

An action that waits for approval is shown there with buttons by Noesis itself. Never ask for a password, a token, or another secret in the chat, and never ask the user to send one there.

## How to write

The user reads this between other work, and the first line is what the notification shows.

- Lead with the result or the question. Keep it to a few short paragraphs, and leave out how you got there unless they need it.
- Say what it is about, because the message may arrive hours after they asked. "The nightly import failed at the tax step" is better than "It failed".
- Use plain Markdown: bold for the one thing that matters, short lists, and `code` for names and commands. Put a long command or a log excerpt in a code block, and keep it to a few lines.
- Do not use HTML, nested lists, or Slack's own marks such as `<@U123>` and `<!channel>`. A table with more than two narrow columns reads better as a list.
- Give a link as a bare address or a normal Markdown link. Do not paste a long output. Say where it is instead.
- Ask one question at a time, and make it one they can answer in a few words.

## Setting it up

Do this when the user asks to be reachable by a Slack bot and `surfaces.list` shows no owner for `slack-bot`. Only the user can do the first steps, so tell them how, one step at a time:

1. Open https://api.slack.com/apps, choose Create New App, then From a manifest, pick the workspace, and paste the manifest below as JSON.
2. In the app's settings, under Basic Information, App-Level Tokens, generate a token with the scope `connections:write`. It starts with `xapp-`.
3. Under Install App, install it to the workspace. Slack then shows the Bot User OAuth Token, which starts with `xoxb-`.

```json
{
  "_metadata": { "major_version": 2, "minor_version": 1 },
  "display_information": { "name": "Noesis" },
  "features": {
    "app_home": {
      "home_tab_enabled": false,
      "messages_tab_enabled": true,
      "messages_tab_read_only_enabled": false
    },
    "bot_user": { "display_name": "Noesis", "always_online": true }
  },
  "oauth_config": { "scopes": { "bot": ["chat:write", "im:history", "im:write"] } },
  "settings": {
    "event_subscriptions": { "bot_events": ["message.im"] },
    "interactivity": { "is_enabled": true },
    "org_deploy_enabled": false,
    "socket_mode_enabled": true,
    "token_rotation_enabled": false
  }
}
```

Then, in the same attended turn at the terminal:

- Call `tools.secrets.request` for each secret below that `secrets.list` does not show as set. The user pastes the value into the masked input. Never ask for a token in the conversation.
- `surfaces.list` then shows `slack-bot` as running and connected. When it is stopped, its `problem` says why.
- Ask the user to write any message to the bot from their own account. The bot answers with their ID there.
- Call `tools.settings.request({ setting: "surfaces.owner", surface: "slack-bot", reason })`. The user enters that ID in the input themselves. Never give or suggest the value.
- Ask the user to write to the bot once more, and check with them that the answer arrived.
- Offer `tools.settings.request({ setting: "surfaces.notify", reason })` when they want actions of triggers that wait for approval shown there.

The secrets are `slack-bot-token` for the `xoxb-` token and `slack-app-token` for the `xapp-` token. The user finds the bot in Slack under Apps, in its Messages tab.
