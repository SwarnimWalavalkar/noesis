// Tests never reach a keychain or systemd-creds: every home they make, also in the processes they
// start, takes this fixed key from the environment.
process.env["NOESIS_SECRETS_KEY"] ??= Buffer.alloc(32, 7).toString("base64");
