use super::{
    Block, Document, HeadingLevel, Line, MAX_BLOCKS, MAX_CELLS, MAX_COLUMNS, MAX_EVENTS, Style,
};
use eframe::egui::Color32;
use html5gum::{DefaultEmitter, StartTag, Token, Tokenizer};

// Only document content reaches egui. URLs, events and active elements are inert.
#[derive(Default)]
struct Table {
    rows: Vec<Vec<Line>>,
    row: Vec<Line>,
    cell: bool,
}

impl Table {
    fn end_cell(&mut self, line: &mut Line) {
        if self.cell {
            self.row.push(std::mem::take(line));
            self.cell = false;
        }
    }

    fn end_row(&mut self, line: &mut Line) {
        self.end_cell(line);
        if !self.row.is_empty() {
            self.rows.push(std::mem::take(&mut self.row));
        }
    }
}

fn attribute<'a>(tag: &'a StartTag<()>, key: &[u8]) -> Option<&'a str> {
    std::str::from_utf8(tag.attributes.get(key)?).ok()
}

fn span_color(tag: &StartTag<()>) -> Option<Color32> {
    attribute(tag, b"style")?.split(';').find_map(|rule| {
        let (key, value) = rule.split_once(':')?;
        let hex = value.trim();
        if !key.trim().eq_ignore_ascii_case("color") || hex.len() != 7 || !hex.starts_with('#') {
            return None;
        }
        let color = Color32::from_hex(hex).ok()?;
        (color.intensity() > 0.45).then_some(color)
    })
}

#[derive(Default)]
struct Builder {
    blocks: Vec<Block>,
    line: Line,
    style: Style,
    colors: Vec<Option<Color32>>,
    lists: Vec<Option<u64>>,
    code: usize,
    space: bool,
    pre: Option<String>,
    table: Option<Table>,
    cells: usize,
}

impl Builder {
    fn flush(&mut self) {
        self.space = self.table.is_some();
        if !self.line.job.text.is_empty() && self.table.is_none() {
            self.blocks
                .push(Block::Text(std::mem::take(&mut self.line)));
        }
    }

    fn text(&mut self, text: &str) {
        if let Some(pre) = &mut self.pre {
            pre.push_str(text);
            return;
        }
        if self.table.as_ref().is_some_and(|t| !t.cell) {
            return;
        }
        // HTML collapses whitespace across inline element boundaries.
        let mut normalized = String::new();
        let prefix = &self.line.job.text;
        for ch in text.chars() {
            if ch.is_ascii_whitespace() {
                self.space = true;
            } else {
                if self.space
                    && (!normalized.is_empty()
                        || !prefix.is_empty() && !prefix.ends_with([' ', '\n']))
                {
                    normalized.push(' ');
                }
                self.space = false;
                normalized.push(ch);
            }
        }
        if !normalized.is_empty() {
            self.style
                .append(&mut self.line, &normalized, self.code > 0);
        }
    }

    fn table_tag(&mut self, name: &str, open: bool) -> Option<()> {
        if name == "table" {
            if open {
                if self.table.is_some() {
                    return None;
                }
                self.flush();
                self.table = Some(Table::default());
            } else if let Some(mut table) = self.table.take() {
                table.end_row(&mut self.line);
                if !table.rows.is_empty() {
                    let columns = table.rows.iter().map(Vec::len).max()?;
                    if columns * table.rows.len() > MAX_CELLS {
                        return None;
                    }
                    self.blocks.push(Block::Table(table.rows));
                }
            }
        } else if let Some(table) = &mut self.table {
            if name == "tr" {
                table.end_row(&mut self.line);
            } else {
                table.end_cell(&mut self.line);
                if open && table.row.len() >= MAX_COLUMNS {
                    return None;
                }
                table.cell = open;
                self.cells += usize::from(open);
            }
        }
        self.style.header = name == "th" && open;
        Some(())
    }

    fn tag(&mut self, name: &str, start: Option<&StartTag<()>>) -> Option<()> {
        let open = start.is_some();
        if self.pre.is_some() {
            if name == "pre"
                && !open
                && let Some(text) = self.pre.take()
            {
                self.blocks
                    .push(Block::Code(text.trim_matches('\n').to_owned()));
            } else if name == "br" {
                self.text("\n");
            }
            return Some(());
        }
        if matches!(name, "th" | "td")
            && let Some(tag) = start
            && [b"rowspan", b"colspan"]
                .iter()
                .any(|attr| attribute(tag, *attr).is_some_and(|value| value != "1"))
        {
            return None;
        }
        if matches!(name, "table" | "tr" | "th" | "td") {
            return self.table_tag(name, open);
        }
        if self.table.as_ref().is_some_and(|t| !t.cell) {
            return Some(());
        }

        let change = |n: &mut usize| *n = if open { *n + 1 } else { n.saturating_sub(1) };
        match name {
            "strong" | "b" => change(&mut self.style.bold),
            "em" | "i" => change(&mut self.style.italic),
            "del" | "s" => change(&mut self.style.strike),
            "code" | "kbd" | "samp" => change(&mut self.code),
            "br" if open => self.style.append(&mut self.line, "\n", false),
            "p" | "div" | "main" | "section" | "article" | "header" | "footer" | "aside" => {
                self.flush()
            }
            "blockquote" => {
                self.flush();
                change(&mut self.style.quote);
            }
            "hr" if open && self.table.is_none() => {
                self.flush();
                self.blocks.push(Block::Rule);
            }
            "pre" if open && self.table.is_none() => {
                self.flush();
                self.pre = Some(String::new());
            }
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                self.flush();
                self.style.heading = open.then_some(match name {
                    "h1" => HeadingLevel::H1,
                    "h2" => HeadingLevel::H2,
                    _ => HeadingLevel::H3,
                });
            }
            "ol" | "ul" => {
                self.flush();
                if let Some(tag) = start {
                    let first = || {
                        attribute(tag, b"start")
                            .and_then(|s| s.parse().ok())
                            .unwrap_or(1)
                    };
                    self.lists.push((name == "ol").then(first));
                } else {
                    self.lists.pop();
                }
            }
            "li" => {
                self.flush();
                if open {
                    self.style.bullet(&mut self.line, &mut self.lists);
                }
            }
            "span" => {
                if let Some(tag) = start {
                    self.colors.push(self.style.color);
                    self.style.color = span_color(tag).or(self.style.color);
                } else {
                    self.style.color = self.colors.pop().flatten();
                }
            }
            "img" => {
                if let Some(alt) = start.and_then(|tag| attribute(tag, b"alt")) {
                    self.text(alt);
                }
            }
            _ => {}
        }
        Some(())
    }
}

impl Document {
    pub(crate) fn html(source: &str) -> Option<Self> {
        let mut emitter = DefaultEmitter::default();
        emitter.naively_switch_states(true);
        let mut doc = Builder::default();
        doc.style.compact = true;
        let mut hidden: Option<(String, usize)> = None;
        for (index, token) in Tokenizer::new_with_emitter(source, emitter).enumerate() {
            // Bound widget creation for small files that contain thousands of tags.
            if index >= MAX_EVENTS || doc.blocks.len() >= MAX_BLOCKS || doc.cells > MAX_CELLS {
                return None;
            }
            let token = token.ok()?;
            let (name, start) = match &token {
                Token::StartTag(t) => (std::str::from_utf8(&t.name).ok()?, Some(t)),
                Token::EndTag(t) => (std::str::from_utf8(&t.name).ok()?, None),
                Token::String(t) if hidden.is_none() => {
                    doc.text(std::str::from_utf8(t).ok()?);
                    continue;
                }
                _ => continue,
            };
            if name == "svg" && start.is_some_and(|tag| tag.self_closing) {
                continue;
            }
            if let Some((skip, depth)) = &mut hidden {
                if name == skip {
                    if start.is_some() {
                        *depth += 1;
                    } else {
                        *depth -= 1;
                    }
                    if *depth == 0 {
                        hidden = None;
                    }
                }
                continue;
            }
            if start.is_some()
                && matches!(
                    name,
                    "title"
                        | "script"
                        | "style"
                        | "template"
                        | "iframe"
                        | "noscript"
                        | "svg"
                        | "object"
                )
            {
                hidden = Some((name.to_owned(), 1));
                continue;
            }
            doc.tag(name, start)?;
        }
        if hidden.is_some() || doc.table.is_some() || doc.pre.is_some() || doc.cells > MAX_CELLS {
            return None;
        }
        doc.flush();
        Some(Self(doc.blocks))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_is_inert_and_never_reinterpreted_as_markdown() {
        let doc = Document::html(r##"<!doctype html><html><head><title>hidden</title>
            <style>body { background: url(https://example.org) }</style></head>
            <script>let hidden = "<h1>injected</h1>"</script>
            <iframe src="https://example.org">hidden</iframe><svg/>
            <H1>月次 &amp; 売上</H1><p>前月比 <span style="color: #79d6b3"><b>15%</b></span></p>
            <p><a href="file:///tmp/file">[literal](outputs/private)</a><img src="https://example.org/image" alt="図"></p>
            <pre><code>1 &lt; 2
  3</code><script>hidden</script></pre></html>"##).unwrap();
        let [
            Block::Text(heading),
            Block::Text(total),
            Block::Text(body),
            Block::Code(code),
        ] = doc.0.as_slice()
        else {
            panic!("only visible document blocks")
        };
        assert!(heading.heading);
        assert_eq!(heading.job.text, "月次 & 売上");
        assert_eq!(total.job.text, "前月比 15%");
        assert_eq!(
            total.job.sections.last().unwrap().format.color,
            crate::theme::GREEN
        );
        assert!(body.links.is_empty());
        assert_eq!(body.job.text, "[literal](outputs/private)図");
        assert_eq!(code, "1 < 2\n  3");
    }

    #[test]
    fn lists_and_tables_preserve_cell_boundaries() {
        let doc = Document::html("<ol start=3><li>項目</li></ol><table><tr><th>A<th>B<tr><td><p>10</p><p>20</p><td>30</table>").unwrap();
        let [Block::Text(item), Block::Table(rows)] = doc.0.as_slice() else {
            panic!()
        };
        assert_eq!(item.job.text, "3.  項目");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0][0].job.text, "A");
        assert_eq!(rows[1][0].job.text, "10 20");
        assert_eq!(rows[1][1].job.text, "30");
    }

    #[test]
    fn ambiguous_or_excessive_tables_and_long_documents_use_source() {
        for html in [
            "<table><tr><td colspan=2>merged</td></tr></table>",
            "<table><td>incomplete",
            &format!(
                "<table><tr>{}</tr></table>",
                "<td>x".repeat(MAX_COLUMNS + 1)
            ),
            &"<p>x</p>".repeat(MAX_BLOCKS + 1),
        ] {
            assert!(Document::html(html).is_none());
        }
        assert!(Document::markdown(&"- a\n".repeat(MAX_BLOCKS + 1)).is_none());
    }
}
