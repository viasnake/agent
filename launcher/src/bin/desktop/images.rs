use crate::{Launcher, VM_ACCESS, api::Client, theme};
use agent_launcher::Config;
use anyhow::{Result, ensure};
use eframe::egui::{self, ColorImage, Context, TextureHandle, Ui, Vec2};
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use std::time::{Duration, Instant};
use std::{collections::HashMap, io::Cursor, sync::mpsc};
use uuid::Uuid;

// Construct the request locally, even when the reference came from the transcript.
fn message_path(id: Uuid, entry: u64, url: &str) -> Option<String> {
    let root = format!("conversations/{id}/images?entry={entry}&message=");
    let (message, block) = url
        .strip_prefix("/api/")?
        .strip_prefix(&root)?
        .split_once("&block=")?;
    let index = |s: &str| s.parse::<u16>().ok().filter(|n| *n <= 1000);
    Some(format!("{root}{}&block={}", index(message)?, index(block)?))
}

pub(super) fn session_file(url: &str) -> Option<String> {
    let path = percent_decode_str(url.strip_prefix("./").unwrap_or(url))
        .decode_utf8()
        .ok()?;
    valid_session_file(&path).then(|| path.into_owned())
}

pub(super) fn valid_session_file(path: &str) -> bool {
    !(path.encode_utf16().count() > 240
        || !path.starts_with("outputs/") && !path.starts_with("attachments/")
        || path.contains(['\\', '?', '#'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| matches!(part, "" | "." | "..")))
}

pub(super) fn decode(bytes: Vec<u8>) -> Result<ColorImage> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    ensure!(
        matches!(
            reader.format(),
            Some(image::ImageFormat::Png | image::ImageFormat::Jpeg | image::ImageFormat::WebP)
        ),
        "未対応の画像形式です。"
    );
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(2048);
    limits.max_image_height = Some(2048);
    limits.max_alloc = Some(64 << 20);
    reader.limits(limits);
    let image = reader.decode()?;
    let pixels = if image.width() > 1600 || image.height() > 1600 {
        image.thumbnail(1600, 1600)
    } else {
        image
    }
    .into_rgba8();
    Ok(ColorImage::from_rgba_unmultiplied(
        [pixels.width() as usize, pixels.height() as usize],
        &pixels,
    ))
}

struct Preview {
    texture: Option<TextureHandle>,
    expanded: bool,
    retry: Option<Instant>,
    seen: u64,
}

struct Loading {
    path: String,
    retrying: bool,
    rx: mpsc::Receiver<(Client, Option<ColorImage>)>,
}

#[derive(Default)]
pub(super) struct Images {
    session: Uuid,
    revision: Option<u64>,
    client: Option<Client>,
    previews: HashMap<String, Preview>,
    layouts: HashMap<String, Vec2>,
    loading: Option<Loading>,
    next: Option<String>,
    frame: u64,
}

impl Images {
    pub fn begin(&mut self, ctx: &Context, id: Uuid, revision: Option<u64>) {
        if self.session != id {
            *self = Self {
                session: id,
                ..Self::default()
            };
        }
        if self.revision != revision {
            self.revision = revision;
            self.previews
                .retain(|path, _| !path.contains("/file-image?"));
            self.layouts
                .retain(|path, _| !path.contains("/file-image?"));
            if self
                .loading
                .as_ref()
                .is_some_and(|p| p.path.contains("/file-image?"))
            {
                self.loading = None;
            }
        }
        self.frame += 1;
        self.next = None;
        if let Some(load) = self.loading.take() {
            let pixels = match load.rx.try_recv() {
                Ok((client, pixels)) => {
                    self.client = Some(client);
                    pixels
                }
                Err(mpsc::TryRecvError::Empty) => {
                    self.loading = Some(load);
                    return;
                }
                Err(mpsc::TryRecvError::Disconnected) => None,
            };
            let texture = pixels.map(|image| {
                ctx.load_texture("session-image", image, egui::TextureOptions::LINEAR)
            });
            self.previews.insert(
                load.path,
                Preview {
                    retry: (texture.is_none() && !load.retrying)
                        .then(|| Instant::now() + Duration::from_secs(4)),
                    texture,
                    expanded: false,
                    seen: self.frame,
                },
            );
        }
    }

    // One visible preview at a time. Keep image decoding out of the UI and VM locks.
    pub fn fetch(&mut self, ctx: &Context, config: &Config) {
        let size = |p: &Preview| p.texture.as_ref().map_or(0, TextureHandle::byte_size);
        let mut bytes: usize = self.previews.values().map(size).sum();
        while bytes > 48 << 20 || self.previews.len() > 32 {
            let Some((key, _)) = self
                .previews
                .iter()
                .filter(|(_, p)| p.seen < self.frame)
                .min_by_key(|(_, p)| p.seen)
            else {
                break;
            };
            let key = key.clone();
            bytes -= size(&self.previews.remove(&key).unwrap());
        }
        let Some(path) = self.next.take() else { return };
        if self.loading.is_some() || bytes >= 64 << 20 || self.previews.len() >= 48 {
            return;
        }
        let verify_peer = self.client.is_none();
        let mut client = self.client.take().unwrap_or_else(|| Client::new(config));
        let config = config.clone();
        let (tx, rx) = mpsc::channel();
        let ctx = ctx.clone();
        self.loading = Some(Loading {
            path: path.clone(),
            retrying: self.previews.contains_key(&path),
            rx,
        });
        std::thread::spawn(move || {
            let bytes = (|| {
                let _guard = VM_ACCESS.lock().unwrap_or_else(|e| e.into_inner());
                Launcher::open()?.check_guest(&config, verify_peer)?;
                client.image(&path)
            })();
            let _ = tx.send((client, bytes.and_then(decode).ok()));
            ctx.request_repaint();
        });
    }

    pub fn message(&mut self, ui: &mut Ui, entry: u64, url: &str, user: bool) {
        if let Some(path) = message_path(self.session, entry, url) {
            self.show(ui, path, "添付画像", user);
        }
    }

    pub fn file(&mut self, ui: &mut Ui, url: &str, alt: &str) {
        let Some(file) = session_file(url) else {
            ui.weak(if alt.is_empty() {
                "［画像］".to_owned()
            } else {
                format!("［画像］{alt}")
            });
            return;
        };
        let path = utf8_percent_encode(&file, NON_ALPHANUMERIC);
        self.show(
            ui,
            format!("conversations/{}/file-image?path={path}", self.session),
            if alt.is_empty() { &file } else { alt },
            false,
        );
    }

    fn show(&mut self, ui: &mut Ui, path: String, alt: &str, user: bool) {
        let align = if user {
            egui::Align::Max
        } else {
            egui::Align::Min
        };
        ui.with_layout(egui::Layout::top_down(align), |ui| {
            let Some(preview) = self.previews.get_mut(&path) else {
                let (rect, _) = ui.allocate_exact_size(
                    self.layouts
                        .get(&path)
                        .copied()
                        .map_or(Vec2::new(ui.available_width(), 64.), |size| {
                            size * (ui.available_width() / size.x).min(1.)
                        }),
                    egui::Sense::hover(),
                );
                if ui.is_rect_visible(rect) {
                    ui.painter().text(
                        rect.center(),
                        egui::Align2::CENTER_CENTER,
                        "画像を読み込み中…",
                        egui::FontId::proportional(14.),
                        theme::MUTED,
                    );
                    if self.loading.is_none() && self.next.is_none() {
                        self.next = Some(path);
                    }
                }
                return;
            };
            if let Some(texture) = &preview.texture {
                let dims = texture.resolution_vec2();
                let scale = (ui.available_width() / dims.x).min(1.);
                let small = scale.min(300. / dims.y).min(520. / dims.x);
                let size = dims * if preview.expanded { scale } else { small };
                // Reserve the same space when scrolling past an evicted texture.
                if self.layouts.len() < 512 || self.layouts.contains_key(&path) {
                    self.layouts.insert(path.clone(), size);
                }
                let image = egui::Image::new((texture.id(), size))
                    .alt_text(alt)
                    .corner_radius(6);
                let response = if scale > small {
                    let r = ui.add(image.sense(egui::Sense::click())).on_hover_cursor(
                        if preview.expanded {
                            egui::CursorIcon::ZoomOut
                        } else {
                            egui::CursorIcon::ZoomIn
                        },
                    );
                    if r.clicked() {
                        preview.expanded = !preview.expanded;
                    }
                    r
                } else {
                    ui.add(image)
                };
                if ui.is_rect_visible(response.rect) {
                    preview.seen = self.frame;
                }
                response.on_hover_text(alt);
            } else {
                let message = if preview.retry.is_some() {
                    "画像を読み込み中"
                } else {
                    "画像を表示できません"
                };
                let response = ui.weak(message).on_hover_text(alt);
                if ui.is_rect_visible(response.rect) {
                    preview.seen = self.frame;
                    if let Some(at) = preview.retry {
                        let wait = at.saturating_duration_since(Instant::now());
                        if !wait.is_zero() {
                            ui.ctx().request_repaint_after(wait);
                        } else if self.loading.is_none() && self.next.is_none() {
                            self.next = Some(path);
                        }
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
    fn transcript_urls_are_bound_to_this_entry_and_session() {
        let id = Uuid::new_v4();
        let url = format!("/api/conversations/{id}/images?entry=7&message=0&block=3");
        assert_eq!(
            message_path(id, 7, &url).as_deref(),
            url.strip_prefix("/api/")
        );
        assert!(message_path(Uuid::new_v4(), 7, &url).is_none());
        assert!(message_path(id, 8, &url).is_none());
        assert!(message_path(id, 7, &format!("{url}&other=true")).is_none());
        assert!(message_path(id, 7, &format!("https://example.org{url}")).is_none());
    }

    #[test]
    fn markdown_images_are_confined_after_decoding() {
        assert_eq!(
            session_file("./outputs/構成%20図.png").as_deref(),
            Some("outputs/構成 図.png")
        );
        assert!(session_file("attachments/input.webp").is_some());
        for path in [
            "outputs/%2e%2e/secret.png",
            "/outputs/a.jpg",
            "file:///etc/passwd",
            "data:image/png;base64,AAAA",
            "https://example.org/outputs/pic.png",
            "outputs/x?id=1",
            "attachments/%00.jpg",
            "attachments/%5c.jpg",
            "outputs/a//b.jpg",
        ] {
            assert!(session_file(path).is_none(), "{path}");
        }
    }

    #[test]
    fn only_bounded_raster_images_enter_the_texture_cache() {
        let png = |side| {
            let mut out = Cursor::new(Vec::new());
            image::RgbaImage::new(side, 1)
                .write_to(&mut out, image::ImageFormat::Png)
                .unwrap();
            out.into_inner()
        };
        assert_eq!(decode(png(4)).unwrap().resolution(), [4, 1]);
        assert!(decode(png(2049)).is_err());
        assert!(decode(b"<svg />".to_vec()).is_err());
        assert!(decode(vec![0; 8]).is_err());
    }
}
