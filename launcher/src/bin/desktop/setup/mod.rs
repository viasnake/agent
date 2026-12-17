mod fields;
mod proposal;
mod request;

use crate::{Tab, theme};
use eframe::egui::{self, Align, Button, Context, Layout, RichText, ScrollArea, Ui};
pub use request::Request;
use request::Task;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use ureq::http::Method;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Section {
    Models,
    Auto,
    Mcp,
    Credentials,
    Git,
    Network,
    Skills,
    Instructions,
    Agent,
    Memory,
}

#[derive(Clone, Copy)]
pub(super) enum Destination {
    Section(Section),
    Tab(Tab),
}

pub(super) fn sidebar(ui: &mut Ui, current: Option<Section>, running: bool) -> Option<Destination> {
    use Section::*;
    let mut target = None;
    ui.spacing_mut().item_spacing.y = 3.;
    let row = |ui: &mut Ui, selected: bool, title: &str| {
        let button = Button::selectable(
            selected,
            egui::RichText::new(title).color(if selected {
                theme::BLUE
            } else {
                ui.visuals().text_color()
            }),
        )
        .min_size(egui::vec2(ui.available_width(), theme::CONTROL));
        ui.add(button)
    };
    egui::Panel::bottom("desktop-link")
        .resizable(false)
        .show_separator_line(false)
        .frame(egui::Frame::NONE)
        .show(ui, |ui| {
            ui.separator();
            ui.add_space(4.);
            if row(ui, current.is_none(), "管理アプリ").clicked() && current.is_some() {
                target = Some(Destination::Tab(Tab::Settings));
            }
        });
    let layout = (current, ui.available_height());
    let reveal = ui.data_mut(|d| {
        let id = egui::Id::unique("settings-sidebar-layout");
        let previous = d.get_temp::<(Option<Section>, f32)>(id);
        d.insert_temp(id, layout);
        previous != Some(layout)
    });
    ScrollArea::vertical()
        .id_salt("settings-sections")
        .show(ui, |ui| {
            for (heading, sections) in [
                ("モデル", &[Models, Auto][..]),
                ("Agent", &[Instructions, Agent, Memory, Skills][..]),
                ("作業環境", &[Mcp, Credentials, Git, Network][..]),
            ] {
                ui.weak(egui::RichText::new(heading).small());
                ui.add_enabled_ui(running, |ui| {
                    for &section in sections {
                        let selected = current == Some(section);
                        let link = row(ui, selected, section.title());
                        if selected && reveal {
                            link.scroll_to_me(None);
                        }
                        if link.clicked() && (!selected || section.collection().is_some()) {
                            target = Some(Destination::Section(section));
                        }
                    }
                })
                .response
                .on_disabled_hover_text("VM の起動後に設定できます。");
                ui.add_space(10.);
            }
        });
    target
}

impl Section {
    fn title(self) -> &'static str {
        match self {
            Self::Models => "モデル接続",
            Self::Auto => "モデルの自動選択",
            Self::Mcp => "MCP",
            Self::Credentials => "認証情報",
            Self::Git => "Git",
            Self::Network => "ネットワーク",
            Self::Skills => "Skills",
            Self::Instructions => "追加の指示",
            Self::Agent => "実行上限",
            Self::Memory => "記憶",
        }
    }

    fn collection(self) -> Option<&'static str> {
        match self {
            Self::Models => Some("models"),
            Self::Mcp => Some("mcp"),
            Self::Credentials => Some("workCredentials"),
            _ => None,
        }
    }

    fn path(self) -> &'static str {
        match self {
            Self::Git => "settings/git",
            Self::Network => "settings/network",
            Self::Skills => "skills",
            Self::Memory => "memories",
            _ => "settings",
        }
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

pub(super) enum Action {
    Send(Request),
    Navigate(Tab),
    Applied,
}

#[derive(Default)]
struct Editor {
    saved: Value,
    draft: Value,
    item: Value,
    original_item: Value,
    selected: Option<String>,
    choosing_provider: bool,
    error: Option<String>,
    notice: String,
    proposed: Option<Section>,
}

impl Editor {
    fn dirty(&self) -> bool {
        self.saved != self.draft || (!self.item.is_null() && self.item != self.original_item)
    }

    fn replace(&mut self, data: Value) {
        self.saved = data.clone();
        self.draft = data;
        self.item = Value::Null;
        self.original_item = Value::Null;
        self.choosing_provider = false;
        self.error = None;
        self.proposed = None;
    }
}

enum Confirm {
    Discard(Destination),
    DiscardEdits,
    Request(&'static str, Request),
    Remove(&'static str, usize),
}

pub struct Setup {
    section: Section,
    editor: Editor,
    proposal: Option<Value>,
    confirm: Option<Confirm>,
    destination: Option<Destination>,
    login: Value,
    callback: String,
    poll: Option<Instant>,
    reload: bool,
    reviewed: bool,
}

impl Setup {
    pub fn new(section: Section, proposal: Option<Value>) -> Self {
        Self {
            section,
            editor: Editor::default(),
            proposal,
            confirm: None,
            destination: None,
            login: Value::Null,
            callback: String::new(),
            poll: None,
            reload: true,
            reviewed: false,
        }
    }

    fn dirty(&self) -> bool {
        self.editor.dirty()
    }

    pub fn complete(&mut self, req: Request, result: anyhow::Result<Value>) {
        if req.task != Task::Load {
            self.editor.notice.clear();
        }
        self.editor.error = None;
        let data = match result {
            Ok(data) => data,
            Err(err) => {
                self.editor.error = Some(err.to_string());
                if !self.login.is_null() || (req.task == Task::Load && !self.dirty()) {
                    self.poll = Some(Instant::now() + Duration::from_secs(3));
                }
                return;
            }
        };
        match req.task {
            Task::Login => {
                self.poll = None;
                match text(&data, "state") {
                    "waiting" | "exchanging" => {
                        self.login = data;
                        self.poll = Some(Instant::now() + Duration::from_secs(2));
                    }
                    state => {
                        self.login = Value::Null;
                        self.callback.clear();
                        if state == "complete" {
                            self.reload = true;
                            self.editor.notice = "認証が完了しました。".into();
                        } else {
                            self.editor.error = Some(text(&data, "message").into());
                        }
                    }
                }
            }
            Task::Handoff => {
                self.login = json!({"desktop":data});
                self.poll = Some(Instant::now() + Duration::from_secs(2));
            }
            Task::Skill => {
                self.editor.original_item = data.clone();
                self.editor.item = data;
            }
            Task::Load | Task::Save | Task::Memory | Task::Inspect => {
                if req.task == Task::Load {
                    self.poll = None;
                    if self.login["desktop"].is_string() {
                        let connected = data["mcp"].as_array().is_some_and(|rows| {
                            rows.iter().any(|r| {
                                r["id"].as_str() == self.editor.selected.as_deref()
                                    && r["authorized"] == true
                            })
                        });
                        if !connected {
                            self.poll = Some(Instant::now() + Duration::from_secs(2));
                            return;
                        }
                        self.login = Value::Null;
                        self.editor.notice = "認証が完了しました。".into();
                    }
                }
                self.reviewed = req.task == Task::Save && self.reviewing();
                self.editor.replace(data);
                if self.editor.detail_title(self.section).is_none() {
                    self.editor.selected = None;
                }
                if req.task == Task::Save || req.task == Task::Memory {
                    self.editor.notice = "保存しました。".into();
                }
                if let Some(proposal) = self.proposal.take() {
                    self.apply_proposal(proposal);
                }
            }
        }
    }

    fn poll_due(&self, ui: &Ui) -> bool {
        let Some(next) = self.poll else { return false };
        let wait = next.saturating_duration_since(Instant::now());
        if wait.is_zero() {
            return true;
        }
        ui.ctx().request_repaint_after(wait);
        false
    }

    fn login_ui(&mut self, ui: &mut Ui, free: bool) -> Option<Request> {
        let mut request = None;
        if let Some(url) = self.login["desktop"].as_str() {
            ui.hyperlink_to("認証ページを開く", url);
            if ui.add_enabled(free, theme::quiet("設定に戻る")).clicked() {
                self.login = Value::Null;
                self.poll = None;
                self.reload = true;
            } else if free && self.poll_due(ui) {
                return Some(Request::read(Task::Load, self.section.path()));
            }
            return None;
        }
        let path = format!("settings/model-login/{}", text(&self.login, "id"));
        let copilot = self.login["provider"] == "github-copilot";
        ui.strong(if copilot {
            "GitHub Copilot に接続"
        } else {
            "ChatGPT に接続"
        });
        ui.label(text(&self.login, "message"));
        let url = text(&self.login, "url");
        let expected = if copilot {
            "https://github.com/"
        } else {
            "https://auth.openai.com/"
        };
        if url.starts_with(expected) && self.login["state"] == "waiting" {
            ui.hyperlink_to("認証ページを開く", url);
            if copilot {
                ui.horizontal(|ui| {
                    let code = text(&self.login, "userCode");
                    ui.heading(code);
                    if ui.button("コードをコピー").clicked() {
                        ui.ctx().copy_text(code.to_owned());
                    }
                });
            } else {
                ui.label("認証後、ページが開けなくてもアドレス欄の URL 全体を貼り付けてください。");
                let response = ui.add(
                    egui::TextEdit::singleline(&mut self.callback)
                        .password(true)
                        .hint_text("コールバック URL")
                        .desired_width(f32::INFINITY),
                );
                fields::forget_undo(ui, response.id);
                if theme::primary(ui, free && !self.callback.trim().is_empty(), "認証を完了")
                    .clicked()
                {
                    request = Some(Request::write(
                        Task::Login,
                        Method::POST,
                        &path,
                        json!({"url":self.callback.trim()}),
                    ));
                    self.callback.clear();
                }
            }
        }
        ui.horizontal(|ui| {
            if ui.add_enabled(free, Button::new("認証を中止")).clicked() {
                request = Some(Request::write(
                    Task::Login,
                    Method::POST,
                    format!("{path}/cancel"),
                    json!({}),
                ));
            }
            if self.editor.error.is_some() && free && ui.button("設定に戻る").clicked() {
                self.login = Value::Null;
                self.callback.clear();
                self.poll = None;
                self.reload = true;
            }
        });
        if free && request.is_none() && self.poll_due(ui) {
            request = Some(Request::read(Task::Login, path));
        }
        request
    }

    pub(super) fn section(&self) -> Section {
        self.section
    }

    pub(super) fn can_navigate(&self) -> bool {
        self.login.is_null() && self.confirm.is_none()
    }

    pub(super) fn navigate(&mut self, dest: Destination) {
        if !self.can_navigate() {
            return;
        }
        if self.dirty() {
            self.confirm = Some(Confirm::Discard(dest));
        } else {
            self.destination = Some(dest);
        }
    }

    fn switch(&mut self, section: Section) {
        let same_source = self.section.path() == section.path()
            && !self.editor.saved.is_null()
            && self.editor.error.is_none();
        let saved = std::mem::take(&mut self.editor.saved);
        *self = Self::new(section, None);
        if same_source {
            self.editor.replace(saved);
            self.reload = false;
        }
    }

    pub(super) fn show(&mut self, ui: &mut Ui, free: bool) -> Option<Action> {
        if self.reviewed && !self.dirty() {
            return Some(Action::Applied);
        }
        if free && let Some(dest) = self.destination.take() {
            match dest {
                Destination::Tab(tab) => return Some(Action::Navigate(tab)),
                Destination::Section(section) => {
                    self.switch(section);
                    ui.ctx().request_discard("Switch settings section");
                }
            }
        }
        let mut action = None;
        let popup_open = egui::Popup::is_any_open(ui.ctx());
        let active = !self.login.is_null();
        let allowed = free && self.can_navigate() && !self.reload;
        let review = self.reviewing();
        let detail_title = self.editor.detail_title(self.section);
        let detail = (detail_title.is_some() || !self.editor.item.is_null()) && !review;
        let title = if review {
            format!("{}の変更案", self.section.title())
        } else {
            detail_title.unwrap_or(self.section.title()).to_owned()
        };
        theme::form(ui);
        ui.horizontal(|ui| {
            ui.set_min_height(theme::CONTROL);
            if detail && !active {
                ui.add_enabled_ui(allowed, |ui| {
                    if theme::icon(ui, theme::Icon::Back, "一覧へ戻る").clicked() {
                        self.navigate(Destination::Section(self.section));
                    }
                });
            }
            theme::title(ui, &title);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if !free || self.reload {
                    ui.spinner();
                } else if !active && !self.editor.draft.is_null() {
                    if matches!(self.section, Section::Skills | Section::Memory) {
                        action = fields::item_action(ui, self.section, &mut self.editor, allowed)
                            .map(Action::Send);
                    } else if let Some(key) = self.section.collection()
                        && !detail
                        && !self.dirty()
                    {
                        fields::add_connection(ui, self.section, key, &mut self.editor);
                    } else if self.dirty() {
                        let label = if self.section == Section::Models && self.editor.adding_model()
                        {
                            "接続を保存"
                        } else if review {
                            "変更を適用"
                        } else {
                            "変更を保存"
                        };
                        if theme::primary(ui, allowed, label).clicked() {
                            match request::payload(&self.editor.draft, self.section) {
                                Ok(body) => {
                                    action = Some(Action::Send(Request::write(
                                        Task::Save,
                                        Method::PUT,
                                        self.section.path(),
                                        body,
                                    )))
                                }
                                Err(err) => self.editor.error = Some(err.to_string()),
                            }
                        }
                        if review && ui.add_enabled(allowed, theme::quiet("編集")).clicked() {
                            self.editor.proposed = None;
                        }
                    } else if !self.editor.notice.is_empty() {
                        ui.weak(&self.editor.notice);
                    }
                }
            });
        });
        ui.separator();
        ScrollArea::vertical()
            .id_salt((
                "setup",
                self.section,
                review,
                self.editor.selected.clone(),
                self.editor.choosing_provider,
                detail,
                active,
            ))
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.set_max_width((ui.available_width() - 12.).max(1.));
                ui.spacing_mut().item_spacing.y = 20.;
                if let Some(err) = &self.editor.error {
                    ui.colored_label(ui.visuals().error_fg_color, err);
                    if !active
                        && self.dirty()
                        && ui
                            .add_enabled(allowed, theme::quiet("変更を破棄"))
                            .clicked()
                    {
                        self.confirm = Some(Confirm::DiscardEdits);
                    }
                }
                if active {
                    action = self.login_ui(ui, free).map(Action::Send);
                } else if !self.editor.draft.is_null() && !self.reload {
                    ui.add_enabled_ui(allowed, |ui| {
                        if review {
                            self.review(ui);
                            return;
                        }
                        if let Some(req) =
                            fields::show(ui, self.section, &mut self.editor, &mut self.confirm)
                        {
                            action = Some(Action::Send(req));
                        }
                    });
                }
            });
        if self.confirm.is_some() {
            return self.confirmation(ui.ctx());
        }
        if detail
            && allowed
            && action.is_none()
            && !popup_open
            && ui.input_mut(|i| i.consume_key(egui::Modifiers::NONE, egui::Key::Escape))
        {
            self.navigate(Destination::Section(self.section));
            ui.ctx().request_repaint();
        }
        if free
            && (self.reload || (!active && action.is_none() && !self.dirty() && self.poll_due(ui)))
        {
            self.reload = false;
            self.poll = None;
            return Some(Action::Send(Request::read(Task::Load, self.section.path())));
        }
        action
    }

    fn confirmation(&mut self, ctx: &Context) -> Option<Action> {
        let mut accept = false;
        let mut cancel = false;
        let dialog = theme::modal(ctx, "settings-confirm").show(ctx, |ui| {
            theme::form(ui);
            ui.set_width(404.);
            let (message, label) = match self.confirm.as_ref().unwrap() {
                Confirm::Discard(_) => ("未保存の変更を破棄して移動しますか？", "破棄して移動"),
                Confirm::DiscardEdits => ("この設定の未保存の変更を破棄しますか？", "変更を破棄"),
                Confirm::Request(message, _) => (*message, "実行"),
                Confirm::Remove(..) => (
                    "一覧から削除しますか？ 保存すると全セッションに反映されます。",
                    "削除",
                ),
            };
            ui.label(RichText::new(message).strong());
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                accept = theme::danger(ui, true, label).clicked();
                cancel = ui.add(theme::quiet("キャンセル")).clicked();
            });
        });
        if accept {
            match self.confirm.take().unwrap() {
                Confirm::Discard(dest) => {
                    self.destination = Some(dest);
                    ctx.request_repaint();
                }
                Confirm::DiscardEdits => self.switch(self.section),
                Confirm::Request(_, req) => return Some(Action::Send(req)),
                Confirm::Remove(key, i) => {
                    self.editor.draft[key].as_array_mut().unwrap().remove(i);
                    self.editor.selected = None;
                    self.editor.notice.clear();
                }
            }
        } else if cancel || dialog.should_close() {
            self.confirm = None;
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model_draft(revision: u64) -> Setup {
        let mut s = Setup::new(
            Section::Models,
            Some(json!({"target":"chatgpt","revision":revision})),
        );
        s.complete(
            Request::read(Task::Load, "settings"),
            Ok(json!({
                "revision":4,"models":[],"mcp":[],"instructions":"","limits":{},"workCredentials":[]
            })),
        );
        s
    }

    #[test]
    fn proposals_are_reviewable_and_cannot_replace_newer_settings() {
        let s = model_draft(4);
        assert!(s.dirty());
        assert_eq!(s.editor.draft["models"][0]["provider"], "openai");
        assert_eq!(s.editor.draft["models"][0]["auth"], "oauth");
        assert_eq!(s.editor.saved["models"], json!([]));
        let stale = model_draft(3);
        assert!(!stale.dirty());
        assert!(stale.editor.error.is_some());
    }

    #[test]
    fn review_is_dismissed_only_after_the_change_is_saved() {
        let mut s = Setup::new(
            Section::Agent,
            Some(json!({"target":"agent","runSeconds":90,"revision":3})),
        );
        let original = json!({"revision":3,"limits":{"runSeconds":120,"modelRequests":10}});
        s.complete(Request::read(Task::Load, "settings"), Ok(original.clone()));
        assert_eq!(s.editor.proposed, Some(Section::Agent));
        assert_eq!(s.editor.saved, original);
        assert_eq!(
            s.editor.draft["limits"],
            json!({"runSeconds":90,"modelRequests":10})
        );
        let save = || Request::write(Task::Save, Method::PUT, "settings", Value::Null);
        s.complete(save(), Err(anyhow::anyhow!("conflict")));
        assert!(s.editor.dirty() && !s.reviewed);
        s.complete(save(), Ok(s.editor.draft.clone()));
        let mut frame = Context::default().run_ui(Default::default(), |ui| {
            assert!(matches!(s.show(ui, true), Some(Action::Applied)));
        });
        frame.textures_delta.clear();
    }

    #[test]
    fn a_draft_guards_both_the_section_list_and_main_tabs() {
        let mut s = model_draft(4);
        s.reload = false;
        let original = s.editor.saved.clone();
        s.navigate(Destination::Tab(Tab::Vm));
        assert!(s.destination.is_none());
        assert!(matches!(
            s.confirm.take(),
            Some(Confirm::Discard(Destination::Tab(Tab::Vm)))
        ));
        assert!(s.dirty() && s.editor.detail_title(s.section).is_some());
        s.navigate(Destination::Section(Section::Agent));
        assert!(matches!(
            s.confirm.take(),
            Some(Confirm::Discard(Destination::Section(Section::Agent)))
        ));
        s.switch(Section::Agent);
        assert!(!s.dirty() && !s.reload && s.editor.selected.is_none());
        assert_eq!(s.editor.draft, original);
        s.switch(Section::Network);
        assert!(s.reload && s.editor.draft.is_null());
    }

    #[test]
    fn a_pending_read_keeps_the_destination_and_never_populates_another_section() {
        let mut s = Setup::new(Section::Git, None);
        s.reload = false;
        s.navigate(Destination::Section(Section::Memory));
        let ctx = Context::default();
        let mut frame = ctx.run_ui(Default::default(), |ui| {
            assert!(s.show(ui, false).is_none());
        });
        frame.textures_delta.clear();
        assert_eq!(s.section, Section::Git);
        s.complete(
            Request::read(Task::Load, "settings/git"),
            Ok(json!({"name":"test"})),
        );
        let mut loads = 0;
        let mut frame = ctx.run_ui(Default::default(), |ui| {
            if let Some(Action::Send(req)) = s.show(ui, loads == 0) {
                assert!(req.task == Task::Load);
                loads += 1;
            }
        });
        frame.textures_delta.clear();
        assert_eq!(loads, 1);
        assert_eq!(s.section, Section::Memory);
        assert!(s.editor.draft.is_null());
    }

    #[test]
    fn opening_an_item_or_returning_to_its_original_text_does_not_create_a_draft() {
        let mut s = Setup::new(Section::Skills, None);
        s.complete(
            Request::read(Task::Skill, "skills/demo"),
            Ok(json!({"content":"Example"})),
        );
        assert!(!s.dirty());
        s.editor.item["content"] = json!("New");
        assert!(s.dirty());
        s.editor.item["content"] = json!("Example");
        assert!(!s.dirty());
    }

    #[test]
    fn handoff_waits_for_the_selected_server_and_recovers_from_read_failures() {
        let mut s = Setup::new(Section::Mcp, None);
        s.editor.selected = Some("one".into());
        s.complete(
            Request::read(Task::Handoff, "settings/mcp/one/oauth"),
            Ok(json!("test")),
        );
        let load = || Request::read(Task::Load, "settings");
        s.complete(load(), Err(anyhow::anyhow!("offline")));
        assert!(s.poll.is_some() && !s.login.is_null());
        s.complete(load(), Ok(json!({"mcp":[{"id":"two","authorized":true}]})));
        assert!(s.poll.is_some() && !s.login.is_null());
        s.complete(load(), Ok(json!({"mcp":[{"id":"one","authorized":true}]})));
        assert!(s.poll.is_none() && s.login.is_null());
        assert_eq!(s.editor.saved["mcp"][0]["authorized"], true);
    }

    #[test]
    fn login_completion_discards_the_callback_and_loads_the_current_revision() {
        let mut s = Setup::new(Section::Models, None);
        s.reload = false;
        s.complete(
            Request::read(Task::Login, "settings/model-login"),
            Ok(json!({"state":"waiting","id":uuid::Uuid::new_v4()})),
        );
        assert!(s.poll.is_some());
        s.callback = "one-time-callback".into();
        s.complete(
            Request::read(Task::Login, "settings/model-login"),
            Ok(json!({"state":"complete"})),
        );
        assert!(s.callback.is_empty() && s.login.is_null() && s.reload && s.poll.is_none());
    }
}
