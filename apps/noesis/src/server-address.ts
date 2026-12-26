import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";

/**
 * Addresses nobody else can read traffic to: this machine, and Tailscale, which encrypts it. The
 * server speaks plain HTTP, so on any other network its token could be read on the way.
 */
const PRIVATE = new BlockList();
PRIVATE.addSubnet("127.0.0.0", 8);
PRIVATE.addAddress("::1", "ipv6");
PRIVATE.addSubnet("100.64.0.0", 10);
PRIVATE.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/** Reads the `HOST:PORT` of `--listen` or the `server.listen` setting and finds the address it stands for. */
export async function resolveListenAddress(
  value: string,
  allowAnyAddress: boolean,
): Promise<{ readonly host: string; readonly address: string; readonly port: number }> {
  const match = /^(?:\[([^\]]+)\]|([^:[\]/\s]+)):(\d{1,5})$/u.exec(value);
  const host = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (!host || port > 65_535)
    throw new Error("The address to listen on is an address and a port, such as 100.101.102.103:4710");
  const { address, family } = await lookup(host).catch(() => {
    throw new Error(`${host} is not an address of this computer.`);
  });
  if (!allowAnyAddress && !PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4"))
    throw new Error(
      `${address} can be reached from outside your tailnet, where the token and everything you send could be read. Listen on this computer's Tailscale address instead (\`tailscale ip -4\` prints it), or start \`noesis serve\` with --listen and --allow-any-address if you protect the connection yourself.`,
    );
  return { host, address, port };
}

/** Reads the address of a server on another device and writes it one way. */
export function serverUrl(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url?.protocol !== "http:" || url.username || url.password || url.pathname !== "/" || url.search)
    throw new Error("A server address looks like http://100.101.102.103:4710");
  return url.origin;
}
