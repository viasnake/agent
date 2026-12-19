use super::theme::{self, Icon};
use eframe::egui::{self, Align, Frame, Layout, Margin, ScrollArea, Ui, vec2};
use std::time::{Duration, Instant};

// The operation owns its error. Only successful confirmations expire on a timer.
#[derive(Clone, Copy)]
pub enum Notice<'a> {
    Error(&'a str),
    Dismissible(&'a str),
    Retry(&'a str),
    Reconnecting(&'a str),
    Success(&'a str),
}

impl Notice<'_> {
    pub fn footer(self, ui: &mut Ui, id: &'static str) -> bool {
        egui::Panel::bottom(ui.scope_id().with(id))
            .resizable(false)
            .show_separator_line(false)
            .frame(Frame::NONE.inner_margin(Margin {
                top: 8,
                ..Default::default()
            }))
            .show(ui, |ui| self.show(ui))
            .inner
    }

    pub fn show(self, ui: &mut Ui) -> bool {
        let (message, action) = match self {
            Self::Dismissible(text) => (text, Some((Icon::Close, "エラーを閉じる"))),
            Self::Retry(text) => (text, Some((Icon::Retry, "セッションを再読み込み"))),
            Self::Error(text) | Self::Reconnecting(text) | Self::Success(text) => (text, None),
        };
        let gap = 8.;
        let icon = 20.;
        let button = if action.is_some() {
            theme::CONTROL + gap
        } else {
            0.
        };
        let margin = Margin {
            left: 12,
            right: if action.is_some() { 4 } else { 12 },
            top: 4,
            bottom: 4,
        };
        let width = (ui.available_width() - margin.sum().x - icon - gap - button).clamp(1., 640.);
        let text = ui.painter().layout(
            message.to_owned(),
            egui::FontId::proportional(14.),
            theme::TEXT,
            width,
        );
        let size = text.size();
        let height = size.y.clamp(theme::CONTROL, 88.);
        let layout = Layout::left_to_right(Align::Center);
        Frame::NONE
            .fill(ui.visuals().text_edit_bg_color())
            .corner_radius(12)
            .inner_margin(margin)
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing.x = gap;
                ui.allocate_ui_with_layout(
                    vec2(icon + gap + size.x + button, height),
                    layout,
                    |ui| {
                        if matches!(self, Self::Reconnecting(_)) {
                            ui.add(egui::Spinner::new().size(icon));
                        } else {
                            let (mark, color) = if matches!(self, Self::Success(_)) {
                                (Icon::Check, theme::GREEN)
                            } else {
                                (Icon::Error, ui.visuals().error_fg_color)
                            };
                            let (_, rect) = ui.allocate_space(vec2(icon, icon));
                            theme::glyph(ui.painter(), mark, rect.center(), color);
                        }
                        let label = egui::Label::new(text).selectable(true);
                        if size.y <= height {
                            ui.add(label);
                        } else {
                            ui.allocate_ui_with_layout(
                                vec2(size.x, height),
                                Layout::top_down(Align::Min),
                                |ui| {
                                    ScrollArea::vertical()
                                        .id_salt(("notice", message))
                                        .max_height(height)
                                        .show(ui, |ui| ui.add(label));
                                },
                            );
                        }
                        action.is_some_and(|(icon, label)| {
                            ui.push_id(label, |ui| theme::icon(ui, icon, label).clicked())
                                .inner
                        })
                    },
                )
                .inner
            })
            .inner
    }
}

#[derive(Default)]
pub enum Feedback {
    #[default]
    None,
    Error(String),
    Success(&'static str, Instant),
}

impl Feedback {
    pub fn success(&mut self, text: &'static str) {
        *self = Self::Success(text, Instant::now() + Duration::from_secs(4));
    }

    pub fn clear(&mut self) {
        *self = Self::None;
    }

    pub fn show(&mut self, ui: &mut Ui) {
        match self {
            Self::None => {}
            Self::Error(text) => {
                if Notice::Dismissible(text).footer(ui, "feedback") {
                    self.clear();
                }
            }
            Self::Success(text, until) => {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    self.clear();
                } else {
                    ui.ctx().request_repaint_after(left);
                    Notice::Success(text).footer(ui, "feedback");
                }
            }
        }
    }
}
