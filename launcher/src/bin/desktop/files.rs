use super::{
    api::{Client, Operation},
    theme,
};
use anyhow::{Context, Result, ensure};
use eframe::egui::{self, Button, Context as Gui, ScrollArea};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
#[cfg(any(windows, target_os = "macos", test))]
use std::io::Write;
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
    Download(String, PathBuf),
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
            Self::Download(path, dest) => {
                ensure!(
                    path.starts_with("outputs/") || path.starts_with("attachments/"),
                    "ダウンロードできないファイルです。"
                );
                let path = utf8_percent_encode(path, NON_ALPHANUMERIC);
                let bytes = client.exchange(
                    Method::GET,
                    &format!("{session}/download?path={path}"),
                    None,
                    true,
                )?;
                let mut temp = tempfile::NamedTempFile::new_in(
                    dest.parent().context("保存先を選択してください。")?,
                )?;
                temp.write_all(&bytes)?;
                temp.flush()?;
                temp.persist_noclobber(dest)
                    .context("保存できません。新しいファイル名を指定してください。")?;
                Ok(true)
            }
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;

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
            Transfer::Download("repo/secret".into(), dest.path().join("save"))
                .execute(&mut client, "conversations")
                .is_err()
        );
        assert!(!dest.path().join("save").exists());
    }
}

#[derive(Default)]
pub struct Files {
    pub listing: Listing,
    pub error: Option<String>,
    pub saved: bool,
}

impl Files {
    pub fn show(
        &mut self,
        ctx: &Gui,
        free: bool,
        attachments: &mut Vec<String>,
    ) -> (bool, Option<Operation>) {
        let mut op = None;
        let mut close = false;
        let dialog = theme::modal(ctx, "files").show(ctx, |ui| {
            ui.set_width((ctx.content_rect().width() - 80.).min(620.));
            ui.horizontal(|ui| {
                ui.heading("セッションのファイル");
                if !free {
                    ui.spinner();
                }
                if self.saved {
                    ui.weak("保存しました。");
                }
            });
            ui.weak("ファイルを1つずつドロップできます。送信するファイルを選んでください。");
            if let Some(error) = &self.error {
                ui.colored_label(ui.visuals().error_fg_color, error);
            }
            ui.separator();
            let height = (ctx.content_rect().height() - 246.).clamp(100., 380.);
            ScrollArea::vertical()
                .max_height(height)
                .min_scrolled_height(100.)
                .show(ui, |ui| {
                    ui.set_min_height(100.);
                    if free && self.listing.files.is_empty() {
                        ui.weak("ファイルはありません。");
                    }
                    for file in &self.listing.files {
                        ui.horizontal(|ui| {
                            let name = display_name(&file.path);
                            if file.path.starts_with("attachments/") {
                                let mut selected = attachments.contains(&file.path);
                                let can_select = free && (selected || attachments.len() < 20);
                                let check = egui::Checkbox::without_text(&mut selected);
                                if ui
                                    .add_enabled(can_select, check)
                                    .on_hover_text("次の指示に添付")
                                    .changed()
                                {
                                    if selected {
                                        attachments.push(file.path.clone());
                                    } else {
                                        attachments.retain(|p| p != &file.path);
                                    }
                                }
                            } else {
                                ui.weak("出力");
                            }
                            ui.add_sized(
                                [ui.available_width() - 170., 28.],
                                egui::Label::new(name).truncate(),
                            )
                            .on_hover_text(&file.path);
                            ui.weak(format!("{} B", file.size));
                            #[cfg(any(windows, target_os = "macos"))]
                            if ui.add_enabled(free, Button::new("保存…")).clicked()
                                && let Some(dest) =
                                    rfd::FileDialog::new().set_file_name(name).save_file()
                            {
                                op = Some(Operation::Transfer(Transfer::Download(
                                    file.path.clone(),
                                    dest,
                                )));
                            }
                        });
                    }
                    if self.listing.truncated {
                        ui.weak("一覧の一部を表示しています。");
                    }
                });
            ui.separator();
            ui.horizontal(|ui| {
                #[cfg(any(windows, target_os = "macos"))]
                if ui
                    .add_enabled(free, Button::new("ファイルを追加…"))
                    .clicked()
                    && let Some(path) = rfd::FileDialog::new().pick_file()
                {
                    op = Some(Operation::Transfer(Transfer::Upload(path)));
                }
                if ui.add_enabled(free, Button::new("更新")).clicked() {
                    op = Some(Operation::Files);
                }
                close = theme::primary(ui, free, "閉じる").clicked();
            });
            if free && ctx.input(|i| i.raw.dropped_files.len() > 1) {
                self.error = Some("ファイルは1つずつ追加してください。".into());
            } else if free
                && let Some(path) = ctx.input(|i| {
                    i.raw
                        .dropped_files
                        .first()
                        .map(|file| file.path().to_owned())
                })
            {
                op = Some(Operation::Transfer(Transfer::Upload(path)));
            }
        });
        if op.is_some() {
            self.error = None;
            self.saved = false;
        }
        (free && (close || dialog.should_close()), op)
    }
}
