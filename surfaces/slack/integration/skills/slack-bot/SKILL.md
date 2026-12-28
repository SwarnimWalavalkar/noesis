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
