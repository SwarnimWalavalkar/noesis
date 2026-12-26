import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { z } from "zod";

/** AES-256 takes a key of this many bytes. */
export const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The key of a home, as a process holds it once it has read it. */
export interface HeldKey {
  readonly bytes: Buffer;
  /** A short digest that names the key without revealing it. */
  readonly id: string;
}

export const keyIdOf = (key: Uint8Array): string =>
  createHash("sha256").update("noesis secrets key id\0").update(key).digest("hex").slice(0, 16);

export function holdKey(bytes: Buffer): HeldKey {
  if (bytes.length !== KEY_BYTES) throw new Error(`A secrets key has ${String(KEY_BYTES)} bytes.`);
  return Object.freeze({ bytes, id: keyIdOf(bytes) });
}

/** BOUNDARY: What a sealed credential file holds instead of its JSON. */
const EnvelopeSchema = z.strictObject({
  noesis: z.literal("sealed"),
  v: z.literal(1),
  key: z.string().regex(/^[0-9a-f]{16}$/u),
  nonce: z.base64(),
  data: z.base64(),
});
export type Envelope = z.infer<typeof EnvelopeSchema>;

/** What the bytes of a credential file are. */
export type FileContent =
  | { readonly form: "sealed"; readonly envelope: Envelope }
  | { readonly form: "plain"; readonly json: unknown }
  | { readonly form: "damaged" };

export function readContent(text: string): FileContent {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { form: "damaged" };
  }
  const envelope = EnvelopeSchema.safeParse(json);
  if (envelope.success) return { form: "sealed", envelope: envelope.data };
  // A sealed file that lost a part is not plain credentials, so nothing may seal over it.
  const marked = typeof json === "object" && json !== null && "noesis" in json && json.noesis === "sealed";
  return marked ? { form: "damaged" } : { form: "plain", json };
}

/**
 * The file's name and the key's id are authenticated with the content, so a sealed file cannot stand in
 * for another one. The home is bound through its key, which no other home has unless it was imported.
 */
const associatedData = (fileName: string, keyId: string): Buffer =>
  Buffer.from(`noesis sealed v1\0${fileName}\0${keyId}`, "utf8");

/** The envelope's text for this JSON text. Every call takes a fresh nonce. */
export function seal(text: string, fileName: string, key: HeldKey): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.bytes, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(fileName, key.id));
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]);
  const envelope: Envelope = {
    noesis: "sealed",
    v: 1,
    key: key.id,
    nonce: nonce.toString("base64"),
    data: data.toString("base64"),
  };
  return `${JSON.stringify(envelope)}\n`;
}

export type Unsealed =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "wrong-key"; readonly sealedWith: string }
  | { readonly ok: false; readonly reason: "damaged" };

export function unseal(envelope: Envelope, fileName: string, key: HeldKey): Unsealed {
  if (envelope.key !== key.id) return { ok: false, reason: "wrong-key", sealedWith: envelope.key };
  const data = Buffer.from(envelope.data, "base64");
  if (data.length < TAG_BYTES) return { ok: false, reason: "damaged" };
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.bytes, Buffer.from(envelope.nonce, "base64"), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(associatedData(fileName, key.id));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    const text = Buffer.concat([
      decipher.update(data.subarray(0, data.length - TAG_BYTES)),
      decipher.final(),
    ]);
    return { ok: true, text: text.toString("utf8") };
  } catch {
    return { ok: false, reason: "damaged" };
  }
}
