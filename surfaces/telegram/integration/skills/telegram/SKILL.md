---
name: telegram
description: Reach the user in their direct chat on Telegram with `surfaces.send`, and write well for a phone chat. Use it when something should reach the user while they are away from their computer, when they ask to be told there, or when you answer a message that came from Telegram.
---

# Telegram

This integration brings a surface named `telegram`: a bot that only the user talks to, in a direct chat. What the user writes there reaches you as their message, and your final answer to it goes back to the same chat by itself. `surfaces.list` says whether the surface is connected and has an owner.

## When to write there

Send with `surfaces.send({ surface: "telegram", text })` when the user is not at the terminal and should know now:

- work of a trigger found something they asked to be told about;
- a long task they left is done, or it is stuck and needs them;
- they asked for a reminder or a note on their phone.

Do not send what can wait until they look at the session, and do not send the same thing to the terminal and to Telegram. What the user said about when to use Telegram comes before these rules. For an answer to a message that came from Telegram, just answer. Do not call `surfaces.send` for it, or it arrives twice.

When the user has turned topics on for the bot, a message from another session opens a topic of its own, and what the user answers there comes back to that session. Without topics every session writes into the one chat. The user then answers a certain session by replying to one of its messages, and a message that replies to nothing goes to the session that spoke last there. So say which task a message is about. When `surfaces.send` returns `queued`, the message was not shown within a few seconds and goes out by itself, and `detail` says why. Say so if it matters, and do not send it again.

An action that waits for approval is shown there with buttons by Noesis itself. One that is too long to show in full is decided in the terminal, and Telegram only says so. Never ask for a password, a token, or another secret in the chat, and never ask the user to send one there.

## How to write

The user reads this on a phone, often between other things.

- Lead with the result or the question. Keep it to a few short paragraphs, and leave out how you got there unless they need it.
- Say what it is about, because the message may arrive hours after they asked. "The nightly import failed at the tax step" is better than "It failed".
- Use plain Markdown: bold for the one thing that matters, short lists, and `code` for names and commands. Put a long command or a log excerpt in a code block, and keep it to a few lines.
- Do not use wide tables, long code blocks, HTML, or nested lists. A table with more than two narrow columns reads better as a list.
- Give a link as a bare address or a normal Markdown link. Do not paste a long output. Say where it is instead.
- Ask one question at a time, and make it one they can answer in a few words.

## Setting it up

Do this when the user asks to be reachable on Telegram and `surfaces.list` shows no owner for `telegram`. Only the user can do the first step, so tell them how:

1. In Telegram, write to @BotFather, send `/newbot`, and follow it. It gives a token.

Then, in the same attended turn at the terminal:

- Call `tools.secrets.request` for each secret below that `secrets.list` does not show as set. The user pastes the value into the masked input. Never ask for a token in the conversation.
- `surfaces.list` then shows `telegram` as running and connected. When it is stopped, its `problem` says why.
- Ask the user to write any message to the bot from their own account. The bot answers with their ID there.
- Call `tools.settings.request({ setting: "surfaces.owner", surface: "telegram", reason })`. The user enters that ID in the input themselves. Never give or suggest the value.
- Ask the user to write to the bot once more, and check with them that the answer arrived.
- Offer `tools.settings.request({ setting: "surfaces.notify", reason })` when they want actions of triggers that wait for approval shown there.

The one secret is `telegram-bot-token`. Topics are optional: when the user turns them on for the bot in @BotFather, each session gets a topic of its own.
