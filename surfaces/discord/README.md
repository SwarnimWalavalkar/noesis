# Discord surface

Lets Noesis reach you in a direct message with a Discord bot of your own. You can write to it there, it answers there, and an action that waits for approval gets Approve and Deny buttons. Only text is taken for now.

The bot connects outward to Discord's gateway, so your computer needs no public address. Only one account, the owner, counts as you. Everybody else is ignored, and so is everything in a server.

A direct message on Discord has no threads, so everything is in one chat. What you write goes to the session that last wrote or was written to there. To answer a certain session, reply to one of its messages.

## Setup

The short way is to ask Noesis in the terminal to set you up here. It installs the integration, tells you the steps that only you can do, and opens an input for each token and for your ID. The steps below are the same by hand.

1. **Create the application.** Open <https://discord.com/developers/applications>, create an application, and note its application id.
2. **Get the bot token.** On the application's Bot page, choose Reset Token and copy the token. It is shown once. Leave all privileged intents off. The bot reads only direct messages and needs none of them.
3. **Leave the Interactions Endpoint URL empty.** It is on the General Information page. With an address there, Discord sends button clicks to that address and not to the bot.
4. **Add the bot to a server of your own.** Discord lets a bot write only to a user it shares a server with. A private server with nobody else in it is enough, and you need the Manage Server right there. Open this address with your application id in it and choose the server:

   ```
   https://discord.com/oauth2/authorize?client_id=<application id>&scope=bot&permissions=0
   ```

5. **Store the token.** On the computer that runs Noesis:

   ```sh
   noesis secrets set discord-bot-token
   ```

   Paste the token when asked. It is kept in the protected credential store and given only to this surface's program.

6. **Install the integration.** It comes with Noesis:

   ```sh
   noesis integrations install discord
   ```

   Installing it is the consent to run its program. In a checkout of the repository, run `pnpm build:surfaces` once before, which writes the integration folders to `surfaces/dist/`.

7. **Learn your id.** Find the bot in the member list of your server and send it a direct message. As long as no owner is set, the bot answers with your id and the exact command for the next step, and nothing else happens.
8. **Say that this account is you.** On the computer that runs Noesis:

   ```sh
   noesis surfaces owner discord <id>
   ```

   Only you decide this. The agent cannot choose the owner. It can only open an input in the terminal where you enter the ID yourself.

9. Write to the bot again. Your message starts a session, and the answer comes back to the direct message.

## Optional

- **Approvals of unattended work.** An action of a trigger that waits for you is forwarded only when you say where. Set `surfaces.notify` to `discord` in the configuration of Noesis.

## What it does not do yet

- Files and images, in either direction. The text of a message with an attachment is taken, and the bot says that the attachment was left out.
- Servers, channels, and threads. Everything outside a direct message is ignored.
- Catching up on what you wrote while the computer slept or Noesis did not run. Discord sends again only what a short break of the connection missed. Write again when a message got no answer.
- Text that you forward from somebody else. Only what you write yourself is taken.
- Showing an answer while it is written. Each answer arrives whole.

## Not confirmed

These points come from reading Discord's documentation and were not tried with a real bot. The whole surface has only run against a fake of Discord so far.

- Whether `permissions=0` in the address of step 4 is enough for direct messages.
- Whether a bot that is only installed to your user account, without a shared server, gets your direct messages or can answer them. The setup above assumes that it cannot.
- Whether unticking Public Bot on the Bot page needs the Install Link set to None first. Unticking it is optional.
- How the Discord app shows you a user id. The bot tells you yours in step 7, so you do not need it.
- Whether the connection can be resumed after every close code that Discord does not name as final. The documentation says to reconnect. When a resume is refused, the bot starts a new session, and what was sent in between is lost.

## Notes

- The log is in `<home>/logs/surface-discord.log`. The token is never written to it.
- A message of more than 1900 characters is posted as several.
- Buttons stop working when the surface is started again, for example after the owner changes. Decide such an action in the terminal.
- When Discord refuses a message because it cannot write to you, the message fails with that reason. Check that you and the bot still share a server.
