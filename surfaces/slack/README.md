# Slack surface

Lets Noesis reach you in the direct message of a Slack bot of your own. You can write to it there, it answers in a thread, and an action that waits for approval gets Approve and Deny buttons. Only text is taken for now.

The bot connects outward to Slack with Socket Mode, so your computer needs no public address. Only one account, the owner, counts as you. Everybody else is ignored.

This is not the `slack` integration that comes with Noesis. That one signs in as you and lets the agent search, read, and post in your name. This one, `slack-bot`, is a bot that talks only to you. You can use either without the other.

## Setup

The short way is to ask Noesis in the terminal to set you up here. It installs the integration, tells you the steps that only you can do, and opens an input for each token and for your ID. The steps below are the same by hand.

1. **Create the app.** Open <https://api.slack.com/apps>, choose **Create New App**, then **From a manifest**, pick your workspace, and paste this as JSON:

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

2. **Create the app-level token.** In the app's settings, open **Basic Information**, go to **App-Level Tokens**, and generate a token with the scope `connections:write`. It starts with `xapp-`.
3. **Install the app to your workspace.** Open **Install App** and install it. Slack then shows the **Bot User OAuth Token**, which starts with `xoxb-`.
4. **Store the two tokens.** On the computer that runs Noesis:

   ```sh
   noesis secrets set slack-bot-token
   noesis secrets set slack-app-token
   ```

   Paste the `xoxb-` token for the first and the `xapp-` token for the second. They are kept in the protected credential store and given only to this surface's program.

5. **Install the integration.** It comes with Noesis:

   ```sh
   noesis integrations install slack-bot
   ```

   Installing it is the consent to run its program. In a checkout of the repository, run `pnpm build:surfaces` once before, which writes the integration folders to `surfaces/dist/`.

6. **Learn your id.** In Slack, find the app under **Apps**, open its **Messages** tab, and send any message. As long as no owner is set, the bot answers with your id and the exact command for the next step, and nothing else happens.
7. **Say that this account is you.** On the computer that runs Noesis:

   ```sh
   noesis surfaces owner slack-bot <id>
   ```

   Only you decide this. The agent cannot choose the owner. It can only open an input in the terminal where you enter the ID yourself.

8. Write to the bot again. Your message starts a session, and the answer comes back in a thread under it.

## How conversations work

- Each message you write outside a thread starts a new session, and its answer is in the thread under your message. Write in that thread to go on with the same session.
- A message that a session sends you by its own choice is posted outside any thread. Answer in its thread to reach that session.
- An action of a trigger that waits for you is forwarded only when you say where. Set `surfaces.notify` to `slack-bot` in the configuration of Noesis.

## What it does not do yet

- Files. The text of a message with a file is taken and the bot says that the attachment was left out.
- Channels and group messages. Everything outside the direct message with the bot is ignored.
- Showing that the agent is working. Slack has no typing sign for a plain bot, and only an app that is declared as an agent can show a status. The answer simply arrives when it is done.
- Catching up on what you wrote while the computer slept or Noesis did not run. Slack does not keep those messages for the bot. Write again.

## What is not confirmed

Nobody has run this against the real Slack yet. These points come from reading Slack's documentation and may need a correction:

- The manifest above was put together from the manifest reference and was not run through Slack's validator. In particular it is not confirmed that `interactivity.is_enabled` is accepted without a `request_url` when Socket Mode is on. If Slack refuses the manifest, create the app without the `interactivity` part and turn on **Interactivity & Shortcuts** in the app's settings.
- Whether a message with a file still arrives with the subtype `file_share`. The documentation says both. If it does not, such a message is ignored without a note.
- How fast Slack wants an event acknowledged over the socket. The surface acknowledges each one before it does anything else and ignores one that comes a second time.
- A connection that died without a word is only noticed when the clock jumps, as it does after sleep, or when the connection is older than Slack said it would last. Until then messages can be late.

## Notes

- The log is in `<home>/logs/surface-slack-bot.log`. The tokens are never written to it.
- Buttons stop working when the surface is started again, for example after the owner changes. A click on one then gets a line in the thread that says so. Decide such an action in the terminal.
- When Slack does not accept a token, or Socket Mode is turned off for the app, the surface ends and is not started again until its files or settings change. The log says why.
