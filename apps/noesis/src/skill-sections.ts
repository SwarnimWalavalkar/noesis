interface Heading {
  readonly level: number;
  /** Its text, with a number after it when an earlier heading has the same one. */
  readonly title: string;
  readonly start: number;
}

/** What a line says as a Markdown heading. It takes one pass over the line, because anybody may have written it. */
function headingOf(line: string): Omit<Heading, "start"> | undefined {
  const marks = /^ {0,3}(#{1,6})(?=[ \t])/u.exec(line);
  if (!marks?.[1]) return undefined;
  const text = line.slice(marks[0].length).trim();
  let end = text.length;
  while (text[end - 1] === "#") end -= 1;
  const closed = end < text.length && (end === 0 || text[end - 1] === " " || text[end - 1] === "\t");
  const title = closed ? text.slice(0, end).trimEnd() : text;
  return title ? { level: marks[1].length, title } : undefined;
}

/** The Markdown headings of a skill, without its frontmatter and code blocks. */
function headingsOf(text: string): readonly Heading[] {
  const headings: Heading[] = [];
  const titles = new Set<string>();
  const copies = new Map<string, number>();
  const frontmatter = /^---\r?\n[\s\S]*?\n---(?:\r?\n|$)/u.exec(text)?.[0].length ?? 0;
  let start = frontmatter;
  let fence: string | undefined;
  for (const line of text.slice(frontmatter).split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.trimEnd());
    // Code between backticks in one line opens no block.
    if (marker?.[1] && !(marker[1].startsWith("`") && marker[2]?.includes("`"))) {
      if (fence === undefined) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2]) fence = undefined;
    } else if (fence === undefined) {
      const heading = headingOf(line);
      if (heading) {
        let { title } = heading;
        while (titles.has(title.toLowerCase())) {
          const copy = (copies.get(heading.title.toLowerCase()) ?? 1) + 1;
          copies.set(heading.title.toLowerCase(), copy);
          title = `${heading.title} (${String(copy)})`;
        }
        titles.add(title.toLowerCase());
        headings.push({ level: heading.level, title, start });
      }
    }
    start += line.length + 1;
  }
  return headings;
}

interface SkillPart {
  readonly content: string;
  readonly sections?: readonly string[];
}

/**
 * Opens a skill, or one section of it, and gives what fits into a number of bytes as JSON. When it does not fit,
 * that is its start and the titles of the sections that follow. When its headings do not help, it stays whole,
 * and what shows the result cuts it and keeps all of it in a file.
 */
export function openSkill(text: string, section?: string): (room: number) => SkillPart {
  const all = headingsOf(text);
  const end = (heading: Heading): number =>
    all.find(({ level, start }) => start > heading.start && level <= heading.level)?.start ?? text.length;
  let from = 0;
  let to = text.length;
  let inner = all;
  if (section !== undefined) {
    const titled = (title: string): Heading | undefined =>
      all.find((heading) => heading.title.toLowerCase() === title.trim().toLowerCase());
    const found = titled(section) ?? titled(section.replace(/^#+\s+/u, ""));
    if (!found)
      throw new Error(
        `This skill has no section ${JSON.stringify(section)}. Its sections: ${all.map(({ title }) => title).join("; ") || "none"}`,
      );
    from = found.start;
    to = end(found);
    inner = all.filter(({ start }) => start > from && start < to);
  }
  const content = text.slice(from, to);
  return (room) => {
    const fits = (part: SkillPart): boolean => Buffer.byteLength(JSON.stringify(part), "utf8") <= room;
    if (fits({ content })) return { content };
    const levels = [...new Set(inner.map(({ level }) => level))].sort((left, right) => left - right);
    // One heading above all others is the title of the skill and not a section of it.
    const level = levels.find(
      (candidate) => inner.filter((heading) => heading.level === candidate).length > 1,
    );
    const first = inner.find((heading) => heading.level === level);
    if (level === undefined || !first) return { content };
    const part = {
      content: text.slice(from, first.start),
      sections: inner
        .filter((heading) => heading.level <= level && heading.start >= first.start)
        .map(({ title }) => title),
    };
    return fits(part) ? part : { content };
  };
}
