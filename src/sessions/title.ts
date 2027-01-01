export function initialTitle(redacted: string): string {
  let title = "";
  for (const raw of redacted.split(/[\r\n\u2028\u2029]+/u)) {
    const line = raw
      .replace(/[\t\v\f]/g, " ")
      .replace(/[\p{Cc}\p{Bidi_Control}\u200b\u2060\ufeff]/gu, "")
      .trim()
      .replace(/^#+\s*/u, "")
      .replace(/\s+/gu, " ");
    if (!line) continue;

    // Keep the first link as a fallback until we find descriptive text.
    const linkOnly = /^https?:\/\/\S*$/i.test(line);
    if (linkOnly && title) continue;
    title = line.replace(/https?:\/\/\S*/gi, (link) => {
      try {
        return new URL(link).hostname || "リンク";
      } catch {
        return "リンク";
      }
    });
    if (!linkOnly) break;
  }
  if (!title) return "新しいセッション";

  const segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });
  let count = 0;
  for (const { index, segment } of segmenter.segment(title)) {
    const end = index + segment.length;
    // Reserve one grapheme and one UTF-16 unit for a possible ellipsis.
    const reserve = end < title.length ? 1 : 0;
    if (++count + reserve > 40 || end + reserve > 160) {
      return title.slice(0, index) + "…";
    }
  }
  return title;
}
