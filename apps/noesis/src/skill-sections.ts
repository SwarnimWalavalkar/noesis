import { MODEL_OUTPUT_BYTES } from "@noesis/runtime-pi";

/** What one `execute` result shows, less the room for the other fields of a loaded skill. */
const PART_BYTES = MODEL_OUTPUT_BYTES - 4096;

interface Heading {
  readonly level: number;
  readonly title: string;
  readonly start: number;
}

/** The Markdown headings of a skill, without its frontmatter and code blocks. */
function headingsOf(text: string): readonly Heading[] {
  const headings: Heading[] = [];
  const frontmatter = /^---\r?\n[\s\S]*?\n---(?:\r?\n|$)/u.exec(text)?.[0].length ?? 0;
  let start = frontmatter;
  let fence: string | undefined;
  for (const line of text.slice(frontmatter).split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.trimEnd());
    if (marker?.[1]) {
      if (fence === undefined) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2]) fence = undefined;
    } else if (fence === undefined) {
      const heading = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/u.exec(line);
      if (heading?.[1] && heading[2]) headings.push({ level: heading[1].length, title: heading[2], start });
    }
    start += line.length + 1;
  }
  return headings;
}

const shownInFull = (text: string): boolean => Buffer.byteLength(JSON.stringify(text), "utf8") <= PART_BYTES;

/**
 * A skill, or one section of it, as the model gets it. When it is longer than one result shows, that is its
 * start and the titles of the sections that follow. Without headings to go by, it stays whole.
 */
export function readSkillPart(
  text: string,
  section?: string,
): { readonly content: string; readonly sections?: readonly string[] } {
  const all = headingsOf(text);
  const end = (heading: Heading): number =>
    all.find(({ level, start }) => start > heading.start && level <= heading.level)?.start ?? text.length;
  let from = 0;
  let to = text.length;
  let inner = all;
  if (section !== undefined) {
    const wanted = section.replace(/^#+\s+/u, "").toLowerCase();
    const found = all.filter(({ title }) => title.toLowerCase() === wanted);
    const [only] = found;
    if (!only)
      throw new Error(
        `This skill has no section ${JSON.stringify(section)}. Its sections: ${all.map(({ title }) => title).join("; ") || "none"}`,
      );
    // Nothing says which one was meant when several have the title, so all of them come back.
    if (found.length > 1)
      return { content: found.map((heading) => text.slice(heading.start, end(heading))).join("\n") };
    from = only.start;
    to = end(only);
    inner = all.filter(({ start }) => start > from && start < to);
  }
  const content = text.slice(from, to);
  if (shownInFull(content)) return { content };
  const levels = [...new Set(inner.map(({ level }) => level))].sort((left, right) => left - right);
  // One heading above all others is the title of the skill and not a section of it.
  const level =
    levels.find((candidate) => inner.filter((heading) => heading.level === candidate).length > 1) ??
    levels[0];
  const first = inner.find((heading) => heading.level === level);
  if (level === undefined || !first) return { content };
  return {
    content: text.slice(from, first.start),
    sections: inner
      .filter((heading) => heading.level <= level && heading.start >= first.start)
      .map(({ title }) => title),
  };
}
