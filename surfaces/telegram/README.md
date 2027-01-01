# Telegram surface

Lets Noesis reach you in a direct chat with a Telegram bot of your own. You can write to it there, it answers there, and an action that waits for approval gets Approve and Deny buttons. Only text is taken for now.

The bot connects outward to Telegram by long polling, so your computer needs no public address. Only one account, the owner, counts as you. Everybody else is ignored.

## Setup

The short way is to ask Noesis in the terminal to set you up here. It installs the integration, tells you the steps that only you can do, and opens an input for each token and for your ID. The steps below are the same by hand.

1. **Create the bot.** In Telegram, write to [@BotFather](https://t.me/BotFather), send `/newbot`, and follow it. It gives you a token.
2. **Store the token.** On the computer that runs Noesis:

   ```sh
   noesis secrets set telegram-bot-token
   ```

   Paste the token when asked. It is kept in the protected credential store and given only to this surface's program.

3. **Install the integration.** It comes with Noesis:

   ```sh
   noesis integrations install telegram
   ```

   Installing it is the consent to run its program. In a checkout of the repository, run `pnpm build:surfaces` once before, which writes the integration folders to `surfaces/dist/`.

4. **Learn your id.** Open the chat with your bot in Telegram and send any message. As long as no owner is set, the bot answers with your id and the exact command for the next step, and nothing else happens.
5. **Say that this account is you.** On the computer that runs Noesis:

   ```sh
   noesis surfaces owner telegram <id>
   ```

   Only you decide this. The agent cannot choose the owner. It can only open an input in the terminal where you enter the ID yourself.

6. Write to the bot again. Your message starts a session, and the answer comes back to the chat.

## Optional

- **Topics.** When topics are turned on for the bot, each session that writes to you by its own choice gets a topic of its own, and what you answer in a topic goes to that session. Turn them on in @BotFather, in the bot's settings. Without topics everything is in one chat, and you answer a certain session by replying to one of its messages.
- **Approvals of unattended work.** An action of a trigger that waits for you is forwarded only when you say where. Set `surfaces.notify` to `telegram` in the configuration of Noesis.
- **A Bot API server of your own.** Set the integration's `apiBase` setting to its address.

## What it does not do yet

- Photos, documents, and voice messages. A caption is taken and the bot says that the attachment was left out.
- Group chats and channels. Everything outside a direct chat is ignored.
- Showing an answer while it is written. Each answer arrives whole.

## Notes

- The log is in `<home>/logs/surface-telegram.log`. The token is never written to it.
- Buttons stop working when the surface is started again, for example after the owner changes. Decide such an action in the terminal.
- Text that you forward or quote from somebody else reaches the agent marked as not your own words.
