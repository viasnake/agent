mod html;

use crate::{
    images::{self, Images},
    theme,
};
use eframe::egui::{self, FontId, Frame, Margin, Stroke, TextFormat, Ui, text::LayoutJob};
use pulldown_cmark::{Alignment, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use std::{ops::Range, sync::Arc};

const MAX_BLOCKS: usize = 1024;
const MAX_CELLS: usize = 2048;
const MAX_COLUMNS: usize = 64;
const MAX_EVENTS: usize = 16384;

pub(crate) struct Document(Vec<Block>);

impl Document {
    pub fn markdown(source: &str) -> Option<Self> {
        parse(source, true).map(Self)
    }
}

#[derive(Default)]
struct Line {
    heading: bool,
    job: LayoutJob,
    links: Vec<(Range<usize>, Arc<str>)>,
}

enum Block {
    Text(Line),
    Code(String),
    Image(String, String),
    Table(Vec<Vec<Line>>),
    Rule,
}

#[derive(Default)]
struct Style {
    compact: bool,
    color: Option<egui::Color32>,
    heading: Option<HeadingLevel>,
    bold: usize,
    italic: usize,
    strike: usize,
    quote: usize,
    header: bool,
    link: Option<Arc<str>>,
}

impl Style {
    fn bullet(&self, line: &mut Line, lists: &mut [Option<u64>]) {
        let mut marker = "　".repeat(lists.len().saturating_sub(1).min(8));
        if let Some(Some(n)) = lists.last_mut() {
            marker.push_str(&format!("{n}.  "));
            *n = n.saturating_add(1);
        } else {
            marker.push_str("•  ");
        }
        self.append(line, &marker, false);
    }

    fn append(&self, line: &mut Line, text: &str, code: bool) {
        line.heading |= self.heading.is_some();
        let strong = self.bold > 0 || self.heading.is_some() || self.header;
        let size = match self.heading {
            Some(HeadingLevel::H1) => theme::HEADING,
            Some(HeadingLevel::H2) => theme::TITLE,
            Some(_) => theme::BODY + 1.,
            None => theme::message_size(self.compact),
        };
        let font_id = if code {
            FontId::monospace(size - 1.)
        } else if strong {
            FontId::new(size, theme::bold_family())
        } else {
            FontId::proportional(size)
        };
        let color = if self.link.is_some() {
            theme::BLUE
        } else if code {
            theme::GREEN
        } else if strong {
            theme::STRONG
        } else if self.quote > 0 {
            theme::MUTED
        } else {
            theme::TEXT
        };
        let color = self.color.unwrap_or(color);
        let mut format = TextFormat {
            font_id,
            color,
            line_height: Some(theme::line_height(size, self.compact)),
            italics: self.italic > 0,
            ..Default::default()
        };
        if code {
            format.background = theme::SIDEBAR;
            format.background_margin = Margin::symmetric(4, 1);
            format.background_corner_radius = 4.into();
        }
        if self.strike > 0 {
            format.strikethrough = Stroke::new(1., color);
        }
        if let Some(url) = &self.link {
            let start = line.job.text.len();
            line.links.push((start..start + text.len(), url.clone()));
            format.underline = Stroke::new(1., color);
        }
        line.job.append(text, 0., format);
    }
}

fn external(url: &str) -> bool {
    if url.contains(['\\', '@']) || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    url.parse::<ureq::http::Uri>().is_ok_and(|uri| {
        matches!(uri.scheme_str(), Some("https" | "http"))
            && uri.host().is_some_and(|host| !host.is_empty())
    })
}

fn parse(source: &str, compact: bool) -> Option<Vec<Block>> {
    let mut style = Style {
        compact,
        ..Default::default()
    };
    let mut blocks = vec![];
    let mut line = Line::default();
    let mut lists = Vec::new();
    let mut cells = vec![];
    let mut rows = vec![];
    let mut columns = vec![];
    let flush = |blocks: &mut Vec<Block>, line: &mut Line| {
        if !line.job.text.is_empty() {
            blocks.push(Block::Text(std::mem::take(line)));
        }
    };
    let mut events = Parser::new_ext(
        source,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS,
    );
    let mut total_cells = 0;
    let mut count = 0;
    while let Some(event) = events.next() {
        count += 1;
        if blocks.len() >= MAX_BLOCKS || count > MAX_EVENTS {
            return None;
        }
        match event {
            Event::Start(Tag::Strong) => style.bold += 1,
            Event::End(TagEnd::Strong) => style.bold -= 1,
            Event::Start(Tag::Emphasis) => style.italic += 1,
            Event::End(TagEnd::Emphasis) => style.italic -= 1,
            Event::Start(Tag::Strikethrough) => style.strike += 1,
            Event::End(TagEnd::Strikethrough) => style.strike -= 1,
            Event::Start(Tag::Heading { level, .. }) => style.heading = Some(level),
            Event::Start(Tag::Link { dest_url, .. }) => {
                if external(&dest_url) || images::session_file(&dest_url).is_some() {
                    style.link = Some(dest_url.into_string().into());
                }
            }
            Event::End(TagEnd::Link) => style.link = None,
            Event::Start(Tag::List(start)) => {
                flush(&mut blocks, &mut line);
                lists.push(start);
            }
            Event::End(TagEnd::List(_)) => {
                lists.pop();
            }
            Event::Start(Tag::Item) => {
                style.bullet(&mut line, &mut lists);
            }
            Event::TaskListMarker(done) => {
                style.append(&mut line, if done { "☑ " } else { "☐ " }, false)
            }
            Event::Start(Tag::BlockQuote(_)) => style.quote += 1,
            Event::Start(Tag::Paragraph) if style.quote > 0 => style.append(&mut line, "▏ ", false),
            Event::End(TagEnd::BlockQuote(_)) => style.quote -= 1,
            Event::End(
                TagEnd::Paragraph | TagEnd::Item | TagEnd::Heading(_) | TagEnd::HtmlBlock,
            ) => {
                flush(&mut blocks, &mut line);
                style.heading = None;
            }
            Event::Start(Tag::CodeBlock(_)) => {
                flush(&mut blocks, &mut line);
                let mut text = String::new();
                for event in events.by_ref() {
                    match event {
                        Event::End(TagEnd::CodeBlock) => break,
                        Event::Text(s) => text.push_str(&s),
                        _ => (),
                    }
                }
                if text.ends_with('\n') {
                    text.pop();
                }
                blocks.push(Block::Code(text));
            }
            Event::Start(Tag::Image { dest_url, .. }) => {
                let mut alt = String::new();
                let mut depth = 1;
                for event in events.by_ref() {
                    match event {
                        Event::Start(Tag::Image { .. }) => depth += 1,
                        Event::End(TagEnd::Image) => {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        Event::Text(s) | Event::Code(s) => alt.push_str(&s),
                        _ => (),
                    }
                }
                flush(&mut blocks, &mut line);
                blocks.push(Block::Image(dest_url.into_string(), alt));
            }
            Event::Start(Tag::Table(alignments)) => {
                if alignments.len() > MAX_COLUMNS {
                    return None;
                }
                columns = alignments;
            }
            Event::Start(Tag::TableHead) => style.header = true,
            Event::End(TagEnd::TableCell) => {
                total_cells += 1;
                if total_cells > MAX_CELLS {
                    return None;
                }
                line.job.halign = match columns.get(cells.len()) {
                    Some(Alignment::Right) => egui::Align::RIGHT,
                    Some(Alignment::Center) => egui::Align::Center,
                    _ => egui::Align::LEFT,
                };
                cells.push(std::mem::take(&mut line));
            }
            Event::End(TagEnd::TableHead | TagEnd::TableRow) => {
                rows.push(std::mem::take(&mut cells));
                style.header = false;
            }
            Event::End(TagEnd::Table) => blocks.push(Block::Table(std::mem::take(&mut rows))),
            Event::Text(s) | Event::Html(s) | Event::InlineHtml(s) => {
                style.append(&mut line, &s, false)
            }
            Event::Code(s) => style.append(&mut line, &s, true),
            Event::SoftBreak | Event::HardBreak => style.append(&mut line, "\n", false),
            Event::Rule => blocks.push(Block::Rule),
            _ => (),
        }
    }
    flush(&mut blocks, &mut line);
    Some(blocks)
}

#[derive(Default)]
struct Markdown;

impl egui::cache::ComputerMut<(&str, bool), Arc<Vec<Block>>> for Markdown {
    fn compute(&mut self, (source, compact): (&str, bool)) -> Arc<Vec<Block>> {
        Arc::new(parse(source, compact).unwrap_or_else(|| {
            let mut line = Line::default();
            Style {
                compact,
                ..Default::default()
            }
            .append(&mut line, source, false);
            vec![Block::Text(line)]
        }))
    }
}

pub(super) struct Renderer<'a> {
    pub images: &'a mut Images,
    pub open_file: Option<String>,
    compact: bool,
    bold: bool,
}

impl<'a> Renderer<'a> {
    pub fn new(ui: &Ui, images: &'a mut Images, compact: bool) -> Self {
        let bold = ui.fonts(|fonts| fonts.families().contains(&theme::bold_family()));
        Self {
            images,
            open_file: None,
            compact,
            bold,
        }
    }

    fn line(&mut self, ui: &mut Ui, line: &Line) {
        let mut job = line.job.clone();
        // Documents can be parsed on the worker before the UI fonts are available.
        if !self.bold {
            for section in &mut job.sections {
                let font = &mut section.format.font_id;
                if matches!(font.family, egui::FontFamily::Name(_)) {
                    font.family = egui::FontFamily::Proportional;
                }
            }
        }
        job.wrap.max_width = ui.available_width().max(1.);
        let galley = ui.painter().layout_job(job);
        let response = ui.add(egui::Label::new(galley.clone()).selectable(true));
        if !line.links.is_empty()
            && response.hovered()
            && let Some(pos) = ui.ctx().pointer_hover_pos()
        {
            let anchor = egui::Align2::LEFT_TOP.with_x(line.job.halign);
            let cursor = galley.cursor_from_pos(pos - anchor.pos_in_rect(&response.rect));
            let ix = cursor
                .index
                .saturating_sub(usize::from(!cursor.prefer_next_row));
            let Some((offset, _)) = line.job.text.char_indices().nth(ix.into()) else {
                return;
            };
            if let Some((_, url)) = line.links.iter().find(|(range, _)| range.contains(&offset)) {
                if response.clicked() {
                    if external(url) {
                        ui.ctx().open_url(egui::OpenUrl::new_tab(url.as_ref()));
                    } else {
                        self.open_file = images::session_file(url);
                    }
                }
                response
                    .on_hover_cursor(egui::CursorIcon::PointingHand)
                    .on_hover_text(url.as_ref());
            }
        }
    }

    pub fn show(&mut self, ui: &mut Ui, source: &str) {
        type Cache = egui::cache::FrameCache<Arc<Vec<Block>>, Markdown>;
        let blocks = ui.memory_mut(|m| {
            m.caches
                .cache::<Cache>()
                .get((source, self.compact))
                .clone()
        });
        self.blocks(ui, &blocks);
    }

    pub fn preview(&mut self, ui: &mut Ui, document: &Document) {
        if document.0.is_empty() {
            ui.weak("表示できる本文がありません。");
        } else {
            self.blocks(ui, &document.0);
        }
    }

    fn blocks(&mut self, ui: &mut Ui, blocks: &[Block]) {
        ui.scope(|ui| {
            ui.spacing_mut().item_spacing.y = if self.compact { 4. } else { 6. };
            for (i, block) in blocks.iter().enumerate() {
                match block {
                    Block::Text(line) => {
                        if i > 0 && line.heading {
                            ui.add_space(10.);
                        }
                        self.line(ui, line);
                    }
                    Block::Rule => {
                        ui.separator();
                    }
                    Block::Image(url, alt) => self.images.file(ui, url, alt),
                    Block::Code(code) => {
                        Frame::NONE
                            .fill(theme::RAIL)
                            .inner_margin(14)
                            .corner_radius(8)
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.add(
                                    egui::Label::new(
                                        egui::RichText::new(code)
                                            .monospace()
                                            .size(theme::UI)
                                            .line_height(Some(22.)),
                                    )
                                    .wrap()
                                    .selectable(true),
                                );
                            });
                    }
                    Block::Table(rows) => {
                        let gap = if self.compact { 8. } else { 12. };
                        ui.add_space(gap * 0.5);
                        let columns = rows.iter().map(Vec::len).max().unwrap_or(0).max(1);
                        let width = ui.available_width().max(columns as f32 * 112.);
                        egui::ScrollArea::horizontal()
                            .id_salt(ui.next_auto_id())
                            .show(ui, |ui| {
                                ui.set_width(width);
                                ui.spacing_mut().item_spacing.y = gap;
                                for (index, cells) in rows.iter().enumerate() {
                                    if index > 0 {
                                        let mut rule = ui.visuals().window_stroke;
                                        if index > 1 {
                                            rule.color = rule.color.gamma_multiply(0.5);
                                        }
                                        ui.painter().hline(
                                            ui.max_rect().x_range(),
                                            ui.cursor().top() - gap * 0.5,
                                            rule,
                                        );
                                    }
                                    ui.columns(columns, |cols| {
                                        for (col, cell) in cols.iter_mut().zip(cells) {
                                            col.with_layout(
                                                egui::Layout::top_down(cell.job.halign),
                                                |ui| self.line(ui, cell),
                                            );
                                        }
                                    });
                                }
                            });
                        ui.add_space(gap * 0.5);
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn japanese_text_keeps_real_bold_and_code_faces_without_markup() {
        let blocks = parse(
            "## 設定\n\nこの**確認できる範囲**です。\n\n- **OS**: Fedora\n- **添付**: `attachments/`",
            false,
        ).unwrap();
        let Block::Text(sentence) = &blocks[1] else {
            panic!()
        };
        assert_eq!(sentence.job.text, "この確認できる範囲です。");
        assert_eq!(
            sentence.job.sections[1].format.font_id.family,
            theme::bold_family()
        );
        let Block::Text(bullet) = &blocks[3] else {
            panic!()
        };
        assert_eq!(bullet.job.text, "•  添付: attachments/");
        assert_eq!(
            bullet.job.sections.last().unwrap().format.font_id.family,
            egui::FontFamily::Monospace
        );
    }

    #[test]
    fn code_stays_literal_and_only_safe_links_become_interactive() {
        let blocks = parse(
            "```txt\n**literal** ![not an image](outputs/file.png)\n```\n\n[Web](https://example.org/) [bad](javascript:alert) [file](outputs/report.pdf)\n\n![画像](./outputs/test.png)",
            false,
        ).unwrap();
        assert!(matches!(&blocks[0], Block::Code(code) if code.starts_with("**literal**")));
        let Block::Text(line) = &blocks[1] else {
            panic!()
        };
        assert_eq!(line.links.len(), 2);
        assert_eq!(line.job.text, "Web bad file");
        assert!(
            matches!(&blocks[2], Block::Image(path, label) if path == "./outputs/test.png" && label == "画像")
        );
        for bad in [
            "file:///tmp/a",
            "data:text/html,hello",
            "javascript:alert(1)",
            "https://",
            "//example.org",
            "https://host\\evil",
        ] {
            assert!(!external(bad));
        }
    }

    #[test]
    fn table_cells_and_links_follow_their_column_alignment() {
        let ctx = egui::Context::default();
        let frame = |events| {
            let mut open_file = None;
            let mut output = ctx.run_ui(egui::RawInput { events, ..Default::default() }, |ui| {
                ui.set_width(480.);
                let mut images = Images::default();
                let mut renderer = Renderer::new(ui, &mut images, false);
                renderer.show(ui, "| Name | Count | File |\n|:---|:---:|---:|\n| Tokyo | 2 | see [report](outputs/report.pdf) now |");
                open_file = renderer.open_file;
            });
            output.textures_delta.clear();
            (output.shapes, open_file)
        };
        let (shapes, _) = frame(vec![]);
        let bounds = |name| {
            shapes
                .iter()
                .find_map(|s| match &s.shape {
                    egui::Shape::Text(t) if t.galley.text() == name => {
                        Some(t.galley.rect.translate(t.pos.to_vec2()))
                    }
                    _ => None,
                })
                .unwrap()
        };
        let file = bounds("see report now");
        assert!((bounds("Name").left() - bounds("Tokyo").left()).abs() < 1.);
        assert!((bounds("Count").center().x - bounds("2").center().x).abs() < 1.);
        assert!((bounds("File").right() - file.right()).abs() < 1.);
        let pos = file.center();
        let button = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        frame(vec![egui::Event::PointerMoved(pos), button(true)]);
        assert_eq!(
            frame(vec![button(false)]).1.as_deref(),
            Some("outputs/report.pdf")
        );
    }

    #[test]
    fn an_incomplete_reply_and_table_can_be_rendered_on_a_narrow_screen() {
        let ctx = egui::Context::default();
        let mut images = Images::default();
        let mut output = ctx.run_ui(Default::default(), |ui| {
            ui.set_width(320.);
            let mut renderer = Renderer::new(ui, &mut images, true);
            renderer.show(ui, "| A | B |\n|---|---|\n| 1 | 2 |\n\n**未完");
            renderer.show(ui, "1. A\n   - nested\n2. B\n\n```sh\necho");
        });
        output.textures_delta.clear();
        assert!(
            output
                .shapes
                .iter()
                .any(|s| matches!(&s.shape, egui::Shape::Text(t) if t.galley.text() == "echo"))
        );
    }
}
