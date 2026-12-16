use super::api::{Client, Operation, Reply, Summary, View};
use super::{conversation, model_picker::ModelPicker, theme};
use agent_launcher::{Config, Launcher};
use anyhow::Result;
use eframe::egui::{
    self, Align, Button, Context, Frame, Layout, Margin, ScrollArea, TextEdit, Ui, vec2,
};
use std::{
    collections::HashMap,
    sync::mpsc,
    time::{Duration, Instant},
};
use uuid::Uuid;

struct Completion {
    client: Client,
    op: Operation,
    selected: Option<Uuid>,
    result: Result<Reply>,
}

#[derive(Default)]
struct Draft {
    instruction: String,
    question: Option<u64>,
    answer: String,
}

impl Draft {
    fn input(&mut self, question: Option<u64>) -> &mut String {
        if self.question != question {
            self.answer.clear();
            self.question = question;
        }
        if question.is_some() {
            &mut self.answer
        } else {
            &mut self.instruction
        }
    }

    fn has_text(&self) -> bool {
        !self.instruction.is_empty() || !self.answer.is_empty()
    }
}

#[derive(Default)]
pub struct Sessions {
    client: Option<Client>,
    pending: Option<mpsc::Receiver<Completion>>,
    writing: bool,
    refresh: Option<Instant>,
    error: Option<String>,
    stale: bool,
    rows: Vec<Summary>,
    selected: Option<Uuid>,
    view: Option<Box<View>>,
    drafts: HashMap<Uuid, Draft>,
    filter: String,
    archived: bool,
    filter_project: Option<bool>,
    create: bool,
    title: String,
    project: bool,
    picker: ModelPicker,
    intent: Option<&'static str>,
}

impl Sessions {
    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }
    pub fn writing(&self) -> bool {
        self.writing
    }
    pub fn refresh_now(&mut self) {
        self.refresh = None;
        self.error = None;
    }
    pub fn disconnect(&mut self) {
        // Keep unsent text across a VM restart, never reuse the connection.
        *self = Self {
            drafts: std::mem::take(&mut self.drafts),
            ..Self::default()
        };
    }
    fn clear_filters(&mut self) {
        self.filter.clear();
        self.archived = false;
        self.filter_project = None;
    }

    fn select(&mut self, id: Option<Uuid>) {
        self.selected = id;
        self.view = None;
        self.intent = None;
        self.refresh_now();
    }

    fn start(&mut self, ctx: &Context, config: &Config, op: Operation) {
        if self.pending.is_some() {
            return;
        }
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        self.writing = !matches!(op, Operation::Refresh | Operation::Models);
        let selected = self.selected;
        let ctx = ctx.clone();
        let config = config.clone();
        let verify_peer = self.client.is_none() || self.stale || self.writing;
        let mut client = self.client.take().unwrap_or_else(|| Client::new(&config));
        std::thread::spawn(move || {
            let result = Launcher::open().and_then(|launcher| {
                launcher.check_guest(&config, verify_peer)?;
                client.execute(selected, &op)
            });
            let _ = tx.send(Completion {
                client,
                op,
                selected,
                result,
            });
            ctx.request_repaint();
        });
    }

    fn failed(&mut self, message: String) {
        self.stale = true;
        self.error = Some(format!(
            "{message}  「一覧を更新」で結果を確認してください。"
        ));
        if self.create {
            // Make refresh reachable and show any session the server already created.
            self.create = false;
            self.clear_filters();
        }
    }

    pub fn poll(&mut self) {
        let Some(rx) = &self.pending else { return };
        let done = match rx.try_recv() {
            Ok(done) => done,
            Err(mpsc::TryRecvError::Empty) => return,
            Err(mpsc::TryRecvError::Disconnected) => {
                self.pending = None;
                self.writing = false;
                self.failed("接続が切れました。".into());
                return;
            }
        };
        self.pending = None;
        self.writing = false;
        self.client = Some(done.client);
        if self.selected != done.selected {
            return;
        }
        self.refresh = None;
        self.error = None;
        match done.result {
            Err(err) => self.failed(err.to_string()),
            Ok(Reply::Snapshot(rows, view)) => {
                let active = rows.iter().any(|r| r.status.active());
                self.rows = rows;
                self.stale = false;
                if view.is_none() {
                    self.selected = None;
                }
                if self
                    .view
                    .as_ref()
                    .and_then(|v| v.project.as_ref().map(|p| p.revision))
                    != view
                        .as_ref()
                        .and_then(|v| v.project.as_ref().map(|p| p.revision))
                {
                    self.intent = None;
                }
                self.view = view;
                self.refresh =
                    Some(Instant::now() + Duration::from_secs(if active { 3 } else { 15 }));
            }
            Ok(Reply::Models(models)) => {
                if let Some(view) = &self.view {
                    self.picker = ModelPicker::open(models, &view.conversation);
                }
            }
            Ok(Reply::Created(id)) => {
                self.title.clear();
                self.project = false;
                self.clear_filters();
                self.create = false;
                self.select(Some(id));
            }
            Ok(Reply::Changed) => {
                if matches!(done.op, Operation::Message(_) | Operation::Answer(_))
                    && let Some(draft) = self.selected.and_then(|id| self.drafts.get_mut(&id))
                {
                    if matches!(done.op, Operation::Answer(_)) {
                        draft.answer.clear();
                    } else {
                        draft.instruction.clear();
                    }
                    self.intent = None;
                }
                if matches!(done.op, Operation::Archive(_)) {
                    self.select(None);
                }
                self.stale = true;
            }
        }
    }

    fn sidebar(&mut self, ui: &mut Ui, free: bool) -> (bool, bool) {
        let shortcuts = !self.create && !self.picker.is_open();
        let ctx = ui.ctx().clone();
        let key =
            |key| shortcuts && ctx.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, key));
        let mut refresh = false;
        ui.horizontal(|ui| {
            ui.add_enabled_ui(!self.writing, |ui| {
                let label = |kind| match kind {
                    None => "すべて",
                    Some(false) => "チャット",
                    Some(true) => "プロジェクト",
                };
                egui::ComboBox::from_id_salt("kind")
                    .width(116.)
                    .selected_text(label(self.filter_project))
                    .show_ui(ui, |ui| {
                        for kind in [None, Some(false), Some(true)] {
                            ui.selectable_value(&mut self.filter_project, kind, label(kind));
                        }
                    })
                    .response
                    .on_hover_text("セッションの種類で絞り込む");
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let enabled = free && !self.stale;
                let create = theme::primary(ui, enabled, "＋ 新規").on_hover_text(
                    if cfg!(target_os = "macos") {
                        "新しいセッションを作成  Command + N"
                    } else {
                        "新しいセッションを作成  Ctrl + N"
                    },
                );
                if create.clicked() || (enabled && key(egui::Key::N)) {
                    self.create = true;
                }
                if !free {
                    ui.add(egui::Spinner::new().size(14.));
                }
            });
        });
        ui.add_space(3.);
        let search = ui.add_enabled(
            !self.writing,
            TextEdit::singleline(&mut self.filter)
                .hint_text("セッションを検索")
                .margin(Margin::symmetric(10, 7))
                .desired_width(f32::INFINITY),
        );
        let search = search.on_hover_text(if cfg!(target_os = "macos") {
            "Command + F"
        } else {
            "Ctrl + F"
        });
        if !self.writing && key(egui::Key::F) {
            search.request_focus();
        }
        egui::Panel::bottom("list-tools")
            .resizable(false)
            .frame(Frame::NONE.inner_margin(Margin {
                top: 10,
                ..Default::default()
            }))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    if ui
                        .add_enabled(
                            !self.writing,
                            egui::Checkbox::new(&mut self.archived, "アーカイブ"),
                        )
                        .changed()
                    {
                        self.select(None);
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.spacing_mut().button_padding.x = 6.;
                        let button = ui
                            .add_enabled(free, Button::new("一覧を更新"))
                            .on_hover_text("F5");
                        refresh = button.clicked()
                            || (shortcuts
                                && free
                                && ui.input_mut(|i| {
                                    i.consume_key(egui::Modifiers::NONE, egui::Key::F5)
                                }));
                    });
                });
            });
        let needle = self.filter.trim().to_lowercase();
        let mut select = None;
        let rows = self
            .rows
            .iter()
            .filter(|r| {
                r.archived == self.archived
                    && self.filter_project.is_none_or(|p| p == r.managed_project)
                    && (needle.is_empty() || r.title.to_lowercase().contains(&needle))
            })
            .collect::<Vec<_>>();
        let hidden = !self.writing
            && self
                .selected
                .is_some_and(|id| !rows.iter().any(|r| r.id == id));
        let empty = rows.is_empty();
        ui.spacing_mut().item_spacing.y = 3.;
        let height = if ui.available_height() < 310. {
            44.
        } else {
            52.
        };
        let mut list = ScrollArea::vertical()
            .id_salt(("list", self.filter_project, self.archived))
            .auto_shrink([false, false]);
        if search.changed() {
            list = list.vertical_scroll_offset(0.);
        }
        list.show_rows(ui, height, rows.len(), |ui, visible| {
            for row in &rows[visible] {
                let draft = self.drafts.get(&row.id).is_some_and(Draft::has_text);
                let selected = self.selected == Some(row.id);
                let view = self.view.as_deref().filter(|_| selected);
                if ui
                    .push_id(row.id, |ui| {
                        session_row(ui, row, selected, view, draft, !self.writing, height)
                    })
                    .inner
                {
                    select = Some(row.id);
                }
            }
        });
        if let Some(id) = select
            && self.selected != Some(id)
        {
            self.select(Some(id));
        } else if hidden && self.view.is_some() {
            self.select(None);
        }
        (refresh, empty)
    }

    pub fn show(&mut self, ui: &mut Ui, config: &Config) {
        if self.pending.is_none() && self.error.is_none() && !self.create && !self.picker.is_open()
        {
            let wait = self.refresh.map_or(Duration::ZERO, |t| {
                t.saturating_duration_since(Instant::now())
            });
            if wait.is_zero() {
                self.start(ui.ctx(), config, Operation::Refresh);
            } else {
                ui.ctx().request_repaint_after(wait);
            }
        }
        let free = self.pending.is_none();
        let mut op = None;
        if !self.create
            && let Some(err) = &self.error
        {
            Frame::NONE
                .inner_margin(Margin::symmetric(16, 8))
                .show(ui, |ui| {
                    ui.colored_label(ui.visuals().error_fg_color, err);
                });
        }
        let width = ui.available_width();
        let compact = width < 800.;
        let sidebar = egui::Panel::left("sessions")
            .default_size(if compact { 240. } else { 278. })
            .size_range(230.0..=(width * 0.42).min(400.))
            .frame(
                Frame::NONE
                    .fill(ui.visuals().faint_bg_color)
                    .inner_margin(Margin::symmetric(12, 14)),
            );
        let (refresh, empty) = sidebar.show(ui, |ui| self.sidebar(ui, free)).inner;
        if refresh {
            op = Some(Operation::Refresh);
        }
        let margin = if compact { 12 } else { 22 };
        egui::CentralPanel::default()
            .frame(Frame::NONE.inner_margin(Margin::symmetric(margin, 14)))
            .show(ui, |ui| {
                if let Some(view) = self.view.as_deref() {
                    let id = view.conversation.id;
                    ui.push_id(id, |ui| {
                        let draft = self
                            .drafts
                            .entry(id)
                            .or_default()
                            .input(view.question().map(|q| q.entry_id));
                        if let Some(action) = conversation::show(
                            ui,
                            view,
                            draft,
                            &mut self.intent,
                            free && !self.stale,
                            self.writing,
                        ) {
                            op = Some(action);
                        }
                    });
                } else if self.error.is_none() {
                    ui.add_space((ui.available_height() * 0.38).max(0.));
                    ui.vertical_centered(|ui| {
                        if !free {
                            ui.spinner();
                            ui.label("読み込み中…");
                        } else if empty
                            && (self.archived
                                || !self.filter.is_empty()
                                || self.filter_project.is_some())
                        {
                            ui.heading("一致するセッションがありません");
                            if ui.button("絞り込みを解除").clicked() {
                                self.clear_filters();
                            }
                        } else if empty && !self.rows.is_empty() {
                            ui.heading("すべてアーカイブ済みです");
                            if ui.button("アーカイブを表示").clicked() {
                                self.archived = true;
                            }
                        } else if empty {
                            ui.heading("最初のセッションを作成");
                            if theme::primary(ui, !self.stale, "＋ 新規").clicked() {
                                self.create = true;
                            }
                        } else {
                            ui.heading("セッションを選択");
                            ui.weak("左の一覧から会話を開けます。");
                        }
                    });
                }
            });
        if self.create {
            let dialog = theme::modal(ui.ctx(), "new").show(ui.ctx(), |ui| {
                ui.set_width(340.);
                ui.heading("セッションを作成");
                let title = ui.add_enabled(
                    free,
                    TextEdit::singleline(&mut self.title)
                        .hint_text("セッション名")
                        .char_limit(200)
                        .desired_width(f32::INFINITY),
                );
                if free
                    && ui.memory(|m| m.focused().is_none())
                    && !ui.input(|i| i.pointer.any_click())
                {
                    title.request_focus();
                }
                ui.add_enabled(
                    free,
                    egui::Checkbox::new(&mut self.project, "プロジェクトとして管理"),
                );
                ui.weak("依頼を版ごとに記録し、成果物をレビューします。");
                ui.add_space(3.);
                ui.horizontal(|ui| {
                    if ui.add_enabled(free, Button::new("キャンセル")).clicked() {
                        self.create = false;
                    }
                    let name = self.title.trim();
                    if theme::primary(ui, free && !name.is_empty(), "作成").clicked() {
                        op = Some(Operation::Create(name.to_owned(), self.project));
                    }
                });
            });
            if dialog.should_close() && free {
                self.create = false;
            }
        }
        if let Some(change) = self.picker.show(ui.ctx()) {
            op = Some(change);
        }
        if let Some(op) = op {
            self.start(ui.ctx(), config, op);
        }
    }
}

fn session_row(
    ui: &mut Ui,
    row: &Summary,
    selected: bool,
    view: Option<&View>,
    draft: bool,
    enabled: bool,
    height: f32,
) -> bool {
    let item = Button::selectable(selected, "").min_size(vec2(ui.available_width(), height));
    let response = ui.add_enabled(enabled, item);
    let (status, color) = conversation::status(ui, row.status, view);
    response.widget_info(|| {
        egui::WidgetInfo::selected(
            egui::Role::Button,
            enabled,
            selected,
            format!("{} {status}", row.title),
        )
    });
    let rect = response.rect;
    let v = ui.visuals();
    let paint = ui.painter_at(rect);
    let origin = rect.left_center() + vec2(12., -19.);
    let mut job = egui::text::LayoutJob::simple_singleline(
        row.title.replace(['\r', '\n'], " "),
        egui::FontId::proportional(14.5),
        v.text_color(),
    );
    job.wrap.max_width = rect.width() - 24.;
    job.wrap.max_rows = 1;
    job.wrap.break_anywhere = true;
    paint.galley(origin, paint.layout_job(job), v.text_color());
    let sub = origin + vec2(0., 29.);
    paint.circle_filled(sub + vec2(3.5, 0.), 3., color);
    paint.text(
        sub + vec2(13., 0.),
        egui::Align2::LEFT_CENTER,
        status,
        egui::FontId::proportional(12.),
        color,
    );
    let mut right = rect.right() - 12.;
    for (visible, text, tint) in [
        (row.managed_project, "プロジェクト", theme::project(ui)),
        (draft, "下書き", v.hyperlink_color),
    ] {
        if visible {
            let label = paint.text(
                egui::pos2(right, sub.y),
                egui::Align2::RIGHT_CENTER,
                text,
                egui::FontId::proportional(12.),
                tint,
            );
            right = label.left() - 8.;
        }
    }
    if selected {
        paint.vline(
            rect.left() + 1.5,
            rect.y_range().shrink(8.),
            egui::Stroke::new(2.5, v.hyperlink_color),
        );
    }
    response.on_hover_text(&row.title).clicked()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_never_inherits_an_instruction_or_another_answer() {
        let mut draft = Draft::default();
        draft.input(None).push_str("next task");
        assert!(draft.input(Some(1)).is_empty());
        draft.input(Some(1)).push_str("first answer");
        assert_eq!(draft.input(Some(1)), "first answer");
        assert!(draft.input(Some(2)).is_empty());
        assert_eq!(draft.input(None), "next task");
    }

    #[test]
    fn failed_creation_exposes_refresh_and_keeps_the_form() {
        let mut sessions = Sessions {
            create: true,
            project: true,
            title: "new project".into(),
            archived: true,
            filter: "old".into(),
            filter_project: Some(false),
            ..Default::default()
        };
        sessions.failed("timeout".into());
        assert!(sessions.stale && sessions.error.is_some() && !sessions.create);
        assert!(
            !sessions.archived && sessions.filter.is_empty() && sessions.filter_project.is_none()
        );
        assert!(sessions.project);
        assert_eq!(sessions.title, "new project");
    }
}
