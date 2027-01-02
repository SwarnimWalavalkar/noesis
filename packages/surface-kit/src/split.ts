const HIGH_SURROGATE_FIRST = 0xd800;
const HIGH_SURROGATE_LAST = 0xdbff;

/** Where to cut `text` so that the first part has at most `limit` characters. */
function cutPoint(text: string, limit: number): number {
  const window = text.slice(0, limit);
  const paragraph = window.lastIndexOf("\n\n");
  if (paragraph > 0) return paragraph;
  const line = window.lastIndexOf("\n");
  if (line > 0) return line;
  // A cut inside a pair of code units would leave two broken characters.
  const before = text.charCodeAt(limit - 1);
  return before >= HIGH_SURROGATE_FIRST && before <= HIGH_SURROGATE_LAST && limit > 1 ? limit - 1 : limit;
}

/**
 * Splits text that is longer than a platform takes in one message. It cuts between paragraphs when
 * it can, else between lines, else in the middle of one. A part is never empty.
 */
export function splitText(text: string, limit: number): readonly string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const cut = cutPoint(rest, limit);
    const part = rest.slice(0, cut);
    if (part.trim() !== "") parts.push(part);
    rest = rest.slice(cut).replace(/^\n+/u, "");
  }
  if (rest.trim() !== "") parts.push(rest);
  return parts;
}
