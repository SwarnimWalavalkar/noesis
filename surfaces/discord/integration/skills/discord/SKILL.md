---
name: discord
description: Reach the user in their direct message on Discord with `surfaces.send`, and write well for a Discord chat. Use it when something should reach the user while they are away from the terminal, when they ask to be told there, or when you answer a message that came from Discord.
---

# Discord

This integration brings a surface named `discord`: a bot that only the user talks to, in a direct message. What the user writes there reaches you as their message, and your final answer to it goes back to the same chat by itself. `surfaces.list` says whether the surface is connected and has an owner.

## When to write there

Send with `surfaces.send({ surface: "discord", text })` when the user is not at the terminal and should know now:

- work of a trigger found something they asked to be told about;
- a long task they left is done, or it is stuck and needs them;
- they asked for a reminder or a note on Discord.

Do not send what can wait until they look at the session, and do not send the same thing to the terminal and to Discord. What the user said about when to use Discord comes before these rules. For an answer to a message that came from Discord, just answer. Do not call `surfaces.send` for it, or it arrives twice.

A direct message on Discord has no threads, so every session writes into the same chat. The user answers a certain session by replying to one of its messages, and what they write without replying goes to the session that was last active there. So say in the first line what the message is about, and when you need an answer, ask the user to reply to your message. When `surfaces.send` returns `queued`, the message was not shown within a few seconds and goes out by itself, and `detail` says why. Say so if it matters, and do not send it again.

An action that waits for approval is shown there with buttons by Noesis itself. Never ask for a password, a token, or another secret in the chat, and never ask the user to send one there.

## How to write

The user reads this in a chat window or on a phone, often between other things.

- Lead with the result or the question. Keep it to a few short paragraphs, and leave out how you got there unless they need it.
- Say what it is about, because the message may arrive hours after they asked. "The nightly import failed at the tax step" is better than "It failed".
- Stay well under 2000 characters. That is the most one Discord message holds. Longer text is cut into several messages, and a cut inside a code block or a list breaks it.
- Use the Markdown that Discord shows: bold, italic, `code`, code blocks, quotes, short lists, and headings of up to three levels. Put a long command or a log excerpt in a code block, and keep it to a few lines.
- Do not use tables, HTML, images, or horizontal rules, because Discord shows them as plain characters. Write a table as a list.
- Give a link as a bare address or a normal Markdown link. Do not paste a long output. Say where it is instead.
- Mentions such as `@name` notify nobody, so name people in plain words.
- Ask one question at a time, and make it one they can answer in a few words.

## Setting it up

Do this when the user asks to be reachable on Discord and `surfaces.list` shows no owner for `discord`. Only the user can do the first steps, so tell them how, one step at a time:

1. Open https://discord.com/developers/applications, create an application, and note its application ID.
2. On its Bot page, choose Reset Token and copy the token. It is shown once. All privileged intents stay off.
3. On General Information, the Interactions Endpoint URL stays empty, or the buttons do not reach the bot.
4. Add the bot to a server of their own, because Discord lets a bot write only to a user it shares a server with. A private server with nobody else is enough. They open `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=bot&permissions=0` with their application ID and choose the server.

Then, in the same attended turn at the terminal:

- Call `tools.secrets.request` for each secret below that `secrets.list` does not show as set. The user pastes the value into the masked input. Never ask for a token in the conversation.
- `surfaces.list` then shows `discord` as running and connected. When it is stopped, its `problem` says why.
- Ask the user to write any message to the bot from their own account. The bot answers with their ID there.
- Call `tools.settings.request({ setting: "surfaces.owner", surface: "discord", reason })`. The user enters that ID in the input themselves. Never give or suggest the value.
- Ask the user to write to the bot once more, and check with them that the answer arrived.
- Offer `tools.settings.request({ setting: "surfaces.notify", reason })` when they want actions of triggers that wait for approval shown there.

The one secret is `discord-bot-token`. The user writes to the bot by a direct message, which they start from the member list of that server.
