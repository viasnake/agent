mod json;
mod table;

use super::{
    api::{Client, Operation},
    document::{Document, Renderer},
    notice::{Feedback, Notice},
    theme,
};
use anyhow::{Context, Result, ensure};
use eframe::egui::{self, Align, Layout, ScrollArea, Ui, vec2};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use sha2::{Digest, Sha256};
#[cfg(any(windows, target_os = "macos", test))]
use std::io::Write;
use std::time::Instant;
use std::{fs::File, io::Read, path::PathBuf};
use ureq::http::Method;
use uuid::Uuid;

#[derive(Deserialize)]
struct Entry {
    path: String,
    size: u64,
}

#[derive(Default, Deserialize)]
pub struct Listing {
    files: Vec<Entry>,
    truncated: bool,
}

pub enum Transfer {
    Upload(PathBuf),
    #[cfg(any(windows, target_os = "macos", test))]
    Download(String, PathBuf, Option<String>),
}

impl Transfer {
    pub fn execute(&self, client: &mut Client, session: &str) -> Result<bool> {
        match self {
            Self::Upload(path) => {
                let name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .context("ファイル名を確認してください。")?;
                let file = File::open(path).context("ファイルを開けません。")?;
                ensure!(file.metadata()?.is_file(), "通常ファイルを選んでください。");
                let mut bytes = Vec::new();
                file.take((20 << 20) + 1).read_to_end(&mut bytes)?;
                ensure!(
                    bytes.len() <= 20 << 20,
                    "20 MiB 以下のファイルを選んでください。"
                );
                let name = utf8_percent_encode(name, NON_ALPHANUMERIC);
                client.exchange(
                    Method::POST,
                    &format!("{session}/uploads?requestId={}&name={name}", Uuid::new_v4()),
                    Some(&bytes),
                    true,
                )?;
                Ok(false)
            }
            #[cfg(any(windows, target_os = "macos", test))]
            Self::Download(path, dest, expected) => {
                let bytes = read(client, session, path, expected.as_deref())?;
                save_copy(dest, &bytes)?;
                Ok(true)
            }
        }
    }
}

#[cfg(any(windows, target_os = "macos", test))]
fn save_copy(dest: &std::path::Path, bytes: &[u8]) -> Result<()> {
    let mut temp =
        tempfile::NamedTempFile::new_in(dest.parent().context("保存先を選択してください。")?)?;
    temp.write_all(bytes)?;
    temp.flush()?;
    temp.persist_noclobber(dest)
        .context("保存できません。新しいファイル名を指定してください。")?;
    Ok(())
}

fn display_name(path: &str) -> &str {
    let base = path.rsplit('/').next().unwrap_or_default();
    if path.starts_with("attachments/")
        && let Some(prefix) = base.get(..36)
        && prefix.parse::<Uuid>().is_ok()
        && let Some(name) = base[36..].strip_prefix('-')
    {
        name
    } else {
        base
    }
}

pub(super) fn read(
    client: &mut Client,
    session: &str,
    path: &str,
    expected: Option<&str>,
) -> Result<Vec<u8>> {
    ensure!(
        super::images::valid_session_file(path),
        "ファイルのパスが不正です。"
    );
    let path = utf8_percent_encode(path, NON_ALPHANUMERIC);
    let mut url = format!("{session}/download?path={path}");
    if let Some(hash) = expected {
        url.push_str("&sha256=");
        url.push_str(hash);
    }
    client.exchange(Method::GET, &url, None, true)
}

pub struct Preview {
    pub sha256: String,
    content: Content,
}

impl Preview {
    pub fn new(path: &str, bytes: Vec<u8>) -> Self {
        Self {
            sha256: format!("{:x}", Sha256::digest(&bytes)),
            content: Content::new(path, bytes),
        }
    }
}

enum Content {
    Text(String),
    Document(String, Document),
    Table(String, table::Table),
    Json(String, Box<egui::text::LayoutJob>),
    Image(egui::ColorImage),
    Texture(egui::TextureHandle),
    Unsupported,
}

impl Content {
    fn new(path: &str, bytes: Vec<u8>) -> Self {
        let ext = path
            .rsplit_once('.')
            .map_or("", |(_, ext)| ext)
            .to_ascii_lowercase();
        if matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp") {
            return super::images::decode(bytes).map_or(Self::Unsupported, Self::Image);
        }
        if bytes.len() > 256 * 1024 || bytes.contains(&0) {
            return Self::Unsupported;
        }
        let Ok(source) = String::from_utf8(bytes) else {
            return Self::Unsupported;
        };
        let text = source.strip_prefix('\u{feff}').unwrap_or(&source);
        if text.is_empty() {
            return Self::Text(String::new());
        }
        match ext.as_str() {
            "md" | "markdown" if let Some(doc) = Document::markdown(text) => {
                Self::Document(source, doc)
            }
            "html" | "htm" if let Some(doc) = Document::html(text) => Self::Document(source, doc),
            "csv" | "tsv"
                if let Some(table) =
                    table::Table::parse(text, if ext == "csv" { b',' } else { b'\t' }) =>
            {
                Self::Table(source, table)
            }
            "json" if let Some(job) = json::format(text) => Self::Json(source, Box::new(job)),
            _ => Self::Text(source),
        }
    }

    fn source(&self) -> Option<&str> {
        match self {
            Self::Document(text, _) | Self::Table(text, _) | Self::Json(text, _) => Some(text),
            _ => None,
        }
    }

    fn show(
        &mut self,
        ui: &mut Ui,
        images: &mut super::images::Images,
        source: bool,
    ) -> Option<Operation> {
        if matches!(self, Self::Image(_))
            && let Self::Image(image) = std::mem::replace(self, Self::Unsupported)
        {
            *self = Self::Texture(
                ui.ctx()
                    .load_texture("session-file", image, Default::default()),
            );
        }
        if !source && let Self::Table(_, table) = self {
            table.show(ui);
            return None;
        }
        let mut open = None;
        ScrollArea::vertical()
            .auto_shrink([false, false])
            .show(ui, |ui| match self {
                Self::Document(_, doc) if !source => {
                    let mut renderer = Renderer::new(ui, images, true);
                    renderer.preview(ui, doc);
                    open = renderer.open_file.map(Operation::Preview);
                }
                Self::Json(_, job) if !source => {
                    ui.add(egui::Label::new((**job).clone()).wrap().selectable(true));
                }
                Self::Texture(texture) => {
                    ui.add(egui::Image::from_texture(&*texture).max_width(ui.available_width()));
                }
                Self::Unsupported => {
                    ui.weak("プレビューできません。保存して開いてください。");
                }
                Self::Text(text)
                | Self::Json(text, _)
                | Self::Table(text, _)
                | Self::Document(text, _) => plain(ui, text),
                Self::Image(_) => unreachable!(),
            });
        open
    }
}

fn plain(ui: &mut Ui, text: &str) {
    if text.is_empty() {
        ui.weak("空のファイルです");
    } else {
        ui.add(
            egui::Label::new(
                egui::RichText::new(text)
                    .monospace()
                    .size(14.)
                    .line_height(Some(21.)),
            )
            .selectable(true)
            .wrap(),
        );
    }
}

fn size_label(size: u64) -> String {
    match size {
        0..=1023 => format!("{size} B"),
        1024..=1048575 => format!("{:.1} KiB", size as f64 / 1024.),
        _ => format!("{:.1} MiB", size as f64 / 1048576.),
    }
}

fn save(ui: &mut Ui, path: &str, free: bool, expected: Option<&str>) -> Option<Operation> {
    let clicked = ui
        .add_enabled_ui(free, |ui| theme::icon(ui, theme::Icon::Download, "保存"))
        .inner
        .clicked();
    #[cfg(any(windows, target_os = "macos"))]
    if clicked
        && let Some(dest) = rfd::FileDialog::new()
            .set_file_name(display_name(path))
            .save_file()
    {
        return Some(Operation::Transfer(Transfer::Download(
            path.to_owned(),
            dest,
            expected.map(str::to_owned),
        )));
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = (path, clicked, expected);
    None
}

fn file_row(
    ui: &mut Ui,
    file: &Entry,
    free: bool,
    selectable: bool,
    attachments: &mut Vec<String>,
) -> Option<Operation> {
    let path = &file.path;
    let mut op = None;
    ui.allocate_ui_with_layout(
        vec2(ui.available_width(), theme::CONTROL),
        Layout::right_to_left(Align::Center),
        |ui| {
            if let Some(next) = save(ui, path, free, None) {
                op = Some(next);
            }
            ui.allocate_ui_with_layout(
                vec2(72., theme::CONTROL),
                Layout::right_to_left(Align::Center),
                |ui| {
                    ui.set_width(72.);
                    ui.label(egui::RichText::new(size_label(file.size)).weak().small());
                },
            );
            if selectable {
                let mut selected = attachments.contains(path);
                let allowed = free && (selected || attachments.len() < 20);
                if ui
                    .add_enabled(allowed, egui::Checkbox::without_text(&mut selected))
                    .on_hover_text("次の指示に添付")
                    .changed()
                {
                    if selected {
                        attachments.push(path.clone());
                    } else {
                        attachments.retain(|p| p != path);
                    }
                }
            }
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                let name = egui::Button::new((display_name(path), egui::Atom::grow()))
                    .frame_when_inactive(false)
                    .truncate()
                    .min_size(vec2(ui.available_width(), theme::CONTROL));
                if ui.add_enabled(free, name).on_hover_text(path).clicked() {
                    op = Some(Operation::Preview(path.clone()));
                }
            });
        },
    );
    op
}

pub(super) fn pick() -> Option<Operation> {
    #[cfg(any(windows, target_os = "macos"))]
    if let Some(file) = rfd::FileDialog::new().pick_file() {
        return Some(Operation::Transfer(Transfer::Upload(file)));
    }
    None
}

#[derive(Default)]
pub struct Files {
    pub listing: Listing,
    pub load_error: Option<String>,
    pub transfer: Feedback,
    pub path: Option<String>,
    pub preview: Option<Preview>,
    pub source: bool,
    pub next_list: Option<Instant>,
}

impl Files {
    pub fn begin(&mut self, op: &Operation) {
        // Background listings should not dismiss a transfer failure.
        if matches!(op, Operation::Files) && self.path.is_none() {
            return;
        }
        self.transfer.clear();
        self.path = match op {
            Operation::Preview(path) => Some(path.clone()),
            Operation::Files | Operation::Transfer(Transfer::Upload(_)) => None,
            _ => return,
        };
        self.source = false;
        self.preview = None;
        self.load_error = None;
    }

    pub fn show(
        &mut self,
        ui: &mut Ui,
        free: bool,
        attachments: &mut Vec<String>,
        images: &mut super::images::Images,
    ) -> (bool, Option<Operation>) {
        let mut op = None;
        let mut close = false;
        let mut back = false;
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 4.;
            if self.path.is_some() {
                back = theme::icon(ui, theme::Icon::Back, "ファイル一覧").clicked();
            }
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                close = theme::icon(ui, theme::Icon::Close, "ファイルを閉じる").clicked();
                if let Some(path) = &self.path {
                    let preview = self.preview.as_ref();
                    op = save(
                        ui,
                        path,
                        free && preview.is_some(),
                        preview.map(|p| p.sha256.as_str()),
                    );
                    if preview.and_then(|p| p.content.source()).is_some() {
                        let (icon, label) = if self.source {
                            (theme::Icon::Preview, "プレビューを表示")
                        } else {
                            (theme::Icon::Source, "ソースを表示")
                        };
                        if theme::icon(ui, icon, label).clicked() {
                            self.source = !self.source;
                        }
                    }
                } else {
                    let add = ui
                        .add_enabled_ui(free, |ui| {
                            theme::icon(ui, theme::Icon::Add, "ファイルを追加")
                        })
                        .inner;
                    if add.clicked() {
                        op = pick();
                    }
                }
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    if let Some(path) = &self.path {
                        ui.add(
                            egui::Label::new(
                                egui::RichText::new(display_name(path)).strong().size(16.),
                            )
                            .truncate(),
                        )
                        .on_hover_text(path);
                    } else {
                        theme::title(ui, "ファイル");
                    }
                });
            });
        });
        ui.separator();
        if let Some(error) = &self.load_error {
            Notice::Error(error).show(ui);
        }
        self.transfer.show(ui);
        if let Some(path) = &self.path {
            if let Some(preview) = &mut self.preview {
                let next = ui
                    .push_id((path, self.source), |ui| {
                        preview.content.show(ui, images, self.source)
                    })
                    .inner;
                if free {
                    op = op.or(next);
                }
            } else if self.load_error.is_none() {
                ui.spinner();
            }
        } else {
            ScrollArea::vertical()
                .id_salt("files")
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    if self.listing.files.is_empty() && self.load_error.is_none() {
                        if self.next_list.is_none() {
                            ui.spinner();
                        } else {
                            ui.weak("ファイルはありません");
                        }
                    }
                    for (prefix, group) in [("outputs/", "出力"), ("attachments/", "添付")] {
                        let mut files = self
                            .listing
                            .files
                            .iter()
                            .filter(|f| f.path.starts_with(prefix))
                            .peekable();
                        if files.peek().is_none() {
                            continue;
                        }
                        ui.add_space(6.);
                        ui.weak(group);
                        ui.scope(|ui| {
                            ui.spacing_mut().item_spacing = vec2(4., 4.);
                            for file in files {
                                let path = &file.path;
                                ui.push_id(path, |ui| {
                                    let selectable = prefix == "attachments/";
                                    if let Some(next) =
                                        file_row(ui, file, free, selectable, attachments)
                                    {
                                        op = Some(next);
                                    }
                                });
                            }
                        });
                    }
                    if self.listing.truncated {
                        ui.weak("一覧の一部を表示しています。");
                    }
                    // A deleted or unlisted file must still be removable from the draft.
                    if self.next_list.is_some() {
                        attachments.retain(|path| {
                            if self.listing.files.iter().any(|file| &file.path == path) {
                                return true;
                            }
                            let mut selected = true;
                            let label = format!("一覧にない添付　{}", display_name(path));
                            ui.add_enabled(free, egui::Checkbox::new(&mut selected, label))
                                .on_hover_text(path);
                            selected
                        });
                    }
                });
        }
        if ui.input_mut(|i| i.consume_key(egui::Modifiers::NONE, egui::Key::Escape)) {
            if self.path.is_some() {
                back = true;
            } else {
                close = true;
            }
        }
        if back && free {
            op = Some(Operation::Files);
        }
        if free && ui.ctx().input(|i| i.raw.dropped_files.len() > 1) {
            self.transfer = Feedback::Error("ファイルは1つずつ追加してください。".into());
        } else if free
            && let Some(path) = ui
                .ctx()
                .input(|i| i.raw.dropped_files.first().map(|f| f.path().to_owned()))
        {
            op = Some(Operation::Transfer(Transfer::Upload(path)));
        }
        (close, op)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_switch_is_local_and_resets_for_the_next_file() {
        let path = "outputs/report.HTM";
        let html = "<h1>Report</h1>";
        let mut files = Files {
            path: Some(path.into()),
            preview: Some(Preview::new(path, html.as_bytes().to_vec())),
            ..Default::default()
        };
        let ctx = egui::Context::default();
        theme::style(&ctx);
        let mut frame = |events| {
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(320., 420.),
                    )),
                    events,
                    ..Default::default()
                },
                |ui| {
                    let (closed, op) = files.show(ui, true, &mut vec![], &mut Default::default());
                    assert!(!closed && op.is_none());
                },
            );
            output.textures_delta.clear();
            output
                .shapes
                .into_iter()
                .filter_map(|s| match s.shape {
                    egui::Shape::Text(t) => Some(t.galley.text().to_owned()),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        assert!(frame(vec![]).iter().any(|s| s == "Report"));
        let pos = egui::pos2(320. - 2.5 * theme::CONTROL - 8., theme::CONTROL / 2.);
        for expected in [html, "Report", html] {
            let click = |pressed| egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            };
            frame(vec![egui::Event::PointerMoved(pos), click(true)]);
            assert!(frame(vec![click(false)]).iter().any(|s| s == expected));
        }
        assert!(files.source);
        files.begin(&Operation::Preview("outputs/next.csv".into()));
        assert!(!files.source && files.preview.is_none());
    }

    #[test]
    fn missing_attachment_can_be_unchecked_without_dropping_other_files() {
        let ctx = egui::Context::default();
        let mut files = Files {
            next_list: Some(Instant::now()),
            ..Default::default()
        };
        files.listing.files.push(Entry {
            path: "attachments/keep.csv".into(),
            size: 42,
        });
        let mut selected = vec!["attachments/keep.csv".into(), "attachments/gone.csv".into()];
        let mut frame = |events| {
            let mut frame = ctx.run_ui(
                egui::RawInput {
                    events,
                    ..Default::default()
                },
                |ui| {
                    files.show(ui, true, &mut selected, &mut Default::default());
                },
            );
            frame.textures_delta.clear();
            frame
                .shapes
                .into_iter()
                .find_map(|shape| match shape.shape {
                    egui::Shape::Text(t) if t.galley.text().contains("gone.csv") => {
                        Some(t.galley.rect.translate(t.pos.to_vec2()).center())
                    }
                    _ => None,
                })
        };
        let pos = frame(vec![]).expect("selection visible after file was removed");
        let click = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        frame(vec![egui::Event::PointerMoved(pos), click(true)]);
        frame(vec![click(false)]);
        assert_eq!(selected, ["attachments/keep.csv"]);
    }

    #[test]
    fn names_share_a_left_edge_and_sizes_share_a_right_edge() {
        let ctx = egui::Context::default();
        for width in [292., 550.] {
            let mut frame = ctx.run_ui(Default::default(), |ui| {
                ui.set_width(width);
                let mut attachments = Vec::new();
                for (path, size) in [
                    ("outputs/a", 2),
                    ("outputs/settings.json", 421),
                    ("attachments/note.md", 1024),
                ] {
                    file_row(
                        ui,
                        &Entry {
                            path: path.into(),
                            size,
                        },
                        true,
                        path.starts_with("attachments/"),
                        &mut attachments,
                    );
                }
            });
            frame.textures_delta.clear();
            let bounds = |label: &str| {
                frame
                    .shapes
                    .iter()
                    .find_map(|shape| match &shape.shape {
                        egui::Shape::Text(t) if t.galley.text() == label => {
                            Some(t.galley.rect.translate(t.pos.to_vec2()))
                        }
                        _ => None,
                    })
                    .expect("visible file column")
            };
            let first = bounds("a");
            assert!(first.left() < 30.);
            for name in ["settings.json", "note.md"] {
                let row = bounds(name);
                assert_eq!(first.left(), row.left());
                assert!(row.top() > first.bottom() && row.top() < 120.);
            }
            let right = bounds("2 B").right();
            assert!((right - bounds("421 B").right()).abs() < 1.);
            assert!((right - bounds("1.0 KiB").right()).abs() < 1.);
        }
    }

    #[test]
    fn refreshing_a_listing_preserves_transfer_failures_and_expires_successes() {
        let mut files = Files {
            transfer: Feedback::Error("upload failed".into()),
            ..Default::default()
        };
        files.begin(&Operation::Files);
        assert!(matches!(files.transfer, Feedback::Error(_)));
        files.begin(&Operation::Transfer(Transfer::Upload("draft".into())));
        assert!(matches!(files.transfer, Feedback::None));
        files.transfer = Feedback::Success("saved", Instant::now());
        files.begin(&Operation::Files);
        assert!(matches!(files.transfer, Feedback::Success(..)));
        egui::Context::default()
            .run_ui(Default::default(), |ui| files.transfer.show(ui))
            .textures_delta
            .clear();
        assert!(matches!(files.transfer, Feedback::None));
    }

    #[test]
    fn downloads_never_overwrite_local_edits() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("あ & b.txt");
        save_copy(&file, b"draft").unwrap();
        assert!(save_copy(&file, b"new").is_err());
        assert_eq!(std::fs::read(file).unwrap(), b"draft");
    }

    #[test]
    fn text_previews_are_bounded_and_selected_by_extension() {
        assert!(matches!(
            Content::new("outputs/demo.MD", b"**x**".to_vec()),
            Content::Document(_, _)
        ));
        assert!(matches!(
            Content::new("outputs/demo.json", b"{}".to_vec()),
            Content::Json(_, _)
        ));
        for (ext, text) in [
            ("html", "<p>あ</p>"),
            ("CSV", "n,x\n1,2"),
            ("tsv", "n\tx\n1\t2"),
            ("json", "{\"n\":1}"),
        ] {
            let input = format!("\u{feff}{text}");
            let preview = Content::new(&format!("attachments/x.{ext}"), input.as_bytes().to_vec());
            assert_eq!(preview.source(), Some(input.as_str()));
        }
        for (ext, text) in [
            ("csv", "a,b\nc"),
            ("json", "[bad]"),
            ("txt", "<p>literal</p>"),
        ] {
            assert!(
                matches!(Content::new(&format!("outputs/x.{ext}"), text.as_bytes().to_vec()), Content::Text(original) if original == text)
            );
        }
        for bytes in [vec![0], vec![255], vec![b'x'; 256 * 1024 + 1]] {
            assert!(matches!(
                Content::new("outputs/demo", bytes),
                Content::Unsupported
            ));
        }
        for path in [
            "outputs/../secret",
            "attachments//b",
            "outputs/./demo",
            "/outputs/test",
        ] {
            assert!(!super::super::images::valid_session_file(path));
        }
    }

    #[test]
    fn transfer_paths_and_labels_remain_scoped() {
        assert_eq!(
            display_name(&format!("attachments/{}-テスト.txt", Uuid::new_v4())),
            "テスト.txt"
        );
        let mut client = Client::new(
            &serde_json::from_value(serde_json::json!({
                "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
            }))
            .unwrap(),
        );
        let dest = tempfile::tempdir().unwrap();
        assert!(
            Transfer::Download("repo/secret".into(), dest.path().join("save"), None)
                .execute(&mut client, "conversations")
                .is_err()
        );
        assert!(!dest.path().join("save").exists());
    }
}
