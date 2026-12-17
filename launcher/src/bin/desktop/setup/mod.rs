mod fields;
mod proposal;
mod request;

use crate::theme;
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

pub fn menu(ui: &mut Ui) -> Option<Section> {
    use Section::*;
    let mut selected = None;
    let mut item = |ui: &mut Ui, section: Section| {
        if ui.button(section.title()).clicked() {
            selected = Some(section);
            ui.close();
        }
    };
    item(ui, Models);
    for (group, sections) in [
        ("Agent の動作", &[Instructions, Agent, Auto, Memory][..]),
        ("作業環境", &[Git, Mcp, Credentials, Network, Skills][..]),
    ] {
        ui.menu_button(group, |ui| {
            theme::menu(ui);
            ui.set_min_width(172.);
            for &section in sections {
                item(ui, section);
            }
        });
    }
    selected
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

pub enum Action {
    Send(Request),
    Close,
    Applied,
    Pick,
}

#[derive(Default)]
struct Editor {
    saved: Value,
    draft: Value,
    item: Value,
    selected: Option<String>,
    choosing_provider: bool,
    error: Option<String>,
    notice: String,
    proposed: Option<Section>,
}

impl Editor {
    fn dirty(&self) -> bool {
        self.saved != self.draft || !self.item.is_null()
    }

    fn replace(&mut self, data: Value) {
        self.saved = data.clone();
        self.draft = data;
        self.item = Value::Null;
        self.choosing_provider = false;
        self.error = None;
        self.proposed = None;
    }
}

enum Confirm {
    Discard,
    Reload,
    Request(&'static str, Request),
    Remove(&'static str, usize),
}

pub struct Setup {
    section: Section,
    editor: Editor,
    proposal: Option<Value>,
    pick: bool,
    confirm: Option<Confirm>,
    login: Value,
    callback: String,
    poll: Option<Instant>,
    reload: bool,
    reviewed: bool,
}

impl Setup {
    pub fn new(pick: bool, section: Section, proposal: Option<Value>) -> Self {
        Self {
            section,
            editor: Editor::default(),
            proposal,
            pick,
            confirm: None,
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
                self.poll = None;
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
            Task::Handoff => self.login = json!({"desktop":data}),
            Task::Skill => self.editor.item = data,
            Task::Load | Task::Save | Task::Memory | Task::Inspect => {
                self.reviewed = req.task == Task::Save && self.reviewing();
                self.editor.replace(data);
                if req.task == Task::Save || req.task == Task::Memory {
                    self.editor.notice = "保存しました。".into();
                }
                if let Some(proposal) = self.proposal.take() {
                    self.apply_proposal(proposal);
                }
            }
        }
    }

    fn login_ui(&mut self, ui: &mut Ui, free: bool) -> Option<Request> {
        let mut request = None;
        if let Some(url) = self.login["desktop"].as_str() {
            ui.label("ブラウザーで MCP の認証を完了してから、設定を再読み込みしてください。");
            ui.hyperlink_to("認証ページを開く", url);
            if ui.button("設定に戻って再読み込み").clicked() {
                self.login = Value::Null;
                self.reload = true;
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
            if self.poll.is_none() && free && ui.button("認証状態を再確認").clicked() {
                request = Some(Request::read(Task::Login, &path));
            }
            if self.poll.is_none() && free && ui.button("設定に戻る").clicked() {
                self.login = Value::Null;
                self.callback.clear();
                self.reload = true;
            }
        });
        if free
            && request.is_none()
            && let Some(next) = self.poll
        {
            if next <= Instant::now() {
                request = Some(Request::read(Task::Login, path));
            } else {
                ui.ctx()
                    .request_repaint_after(next.saturating_duration_since(Instant::now()));
            }
        }
        request
    }

    pub fn show(&mut self, ctx: &Context, free: bool) -> Option<Action> {
        if self.reviewed && !self.dirty() {
            return Some(Action::Applied);
        }
        let mut action = None;
        let mut close = false;
        let active = !self.login.is_null();
        let allowed = free && !active && self.confirm.is_none() && !self.reload;
        let bounds = ctx.content_rect().size();
        let review = self.reviewing();
        let choose = self.section == Section::Models
            && self.proposal.is_none()
            && !self.dirty()
            && (self.editor.choosing_provider
                || self.editor.draft["models"]
                    .as_array()
                    .is_none_or(Vec::is_empty));
        let width = (bounds.x - 96.).min(if review { 428. } else { 512. });
        let height = (bounds.y - 80.).min(match self.section {
            Section::Agent if review => 324.,
            Section::Instructions if review => 352.,
            Section::Mcp if review => 396.,
            Section::Models if choose => 268.,
            Section::Models if !active => 372.,
            Section::Git | Section::Instructions | Section::Agent => 360.,
            _ => 428.,
        });
        let dialog = theme::modal(ctx, "agent-settings")
            .frame(egui::Frame::window(&ctx.global_style()).inner_margin(theme::GUTTER))
            .show(ctx, |ui| {
                theme::form(ui);
                ui.set_width(width);
                if !review {
                    ui.set_height(height);
                }
                ui.horizontal(|ui| {
                    if self.editor.choosing_provider
                        && ui.add_enabled(allowed, theme::quiet("戻る")).clicked()
                    {
                        self.editor.choosing_provider = false;
                    }
                    if review {
                        theme::title(ui, &format!("{}の変更案", self.section.title()));
                    } else {
                        theme::title(ui, self.section.title());
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.add_enabled_ui(allowed, |ui| {
                            close = theme::icon(ui, theme::Icon::Close, "閉じる").clicked();
                        });
                        if !free || self.reload {
                            ui.spinner();
                        } else if self.dirty() && !review && self.section != Section::Models {
                            ui.weak("未保存");
                        } else if !self.editor.notice.is_empty() {
                            ui.weak(&self.editor.notice);
                        }
                    });
                });
                ui.separator();
                let footer = !active
                    && !choose
                    && !matches!(self.section, Section::Skills | Section::Memory);
                let body = height - if footer { 148. } else { 76. };
                ScrollArea::vertical()
                    .id_salt(("setup", self.section, review, choose, active))
                    .auto_shrink([false, review])
                    .max_height(body)
                    .show(ui, |ui| {
                        ui.set_min_height(if review { body.min(88.) } else { body });
                        ui.spacing_mut().item_spacing.y = 16.;
                        if let Some(err) = &self.editor.error {
                            ui.colored_label(ui.visuals().error_fg_color, err);
                            if !active
                                && ui
                                    .add_enabled(allowed, theme::quiet("再読み込み"))
                                    .clicked()
                            {
                                if self.dirty() {
                                    self.confirm = Some(Confirm::Reload);
                                } else {
                                    self.reload = true;
                                }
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
                                action = fields::show(
                                    ui,
                                    self.section,
                                    &mut self.editor,
                                    &mut self.confirm,
                                )
                                .map(Action::Send);
                            });
                        }
                    });
                if footer && !self.reload {
                    ui.separator();
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if self.editor.dirty() {
                            let label = if self.section == Section::Models
                                && self.editor.new_model().is_some()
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
                        } else if matches!(self.section, Section::Models | Section::Auto)
                            && self.pick
                            && self.editor.draft["models"]
                                .as_array()
                                .is_some_and(|list| !list.is_empty())
                        {
                            if theme::primary(ui, allowed, "モデルを選ぶ").clicked() {
                                action = Some(Action::Pick);
                            }
                        } else {
                            theme::primary(ui, false, "変更を保存");
                        }
                        if self.section == Section::Models && self.editor.new_model().is_some() {
                            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                                if ui
                                    .add_enabled(allowed, theme::quiet("追加を取り消す"))
                                    .clicked()
                                {
                                    self.editor.cancel_new_model();
                                }
                            });
                        }
                    });
                }
            });
        if self.confirm.is_some() {
            return self.confirmation(ctx);
        }
        if allowed && (close || dialog.should_close()) {
            if self.dirty() {
                self.confirm = Some(Confirm::Discard);
            } else {
                return Some(Action::Close);
            }
        }
        if self.reload && free {
            self.reload = false;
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
                Confirm::Discard => ("未保存の変更を破棄して閉じますか？", "破棄して閉じる"),
                Confirm::Reload => ("この設定の未保存の変更を破棄しますか？", "再読み込み"),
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
                Confirm::Discard => return Some(Action::Close),
                Confirm::Reload => self.reload = true,
                Confirm::Request(_, req) => return Some(Action::Send(req)),
                Confirm::Remove(key, i) => {
                    self.editor.draft[key].as_array_mut().unwrap().remove(i);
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
            true,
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
            true,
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
        assert!(matches!(
            s.show(&Context::default(), true),
            Some(Action::Applied)
        ));
    }

    #[test]
    fn login_completion_discards_the_callback_and_loads_the_current_revision() {
        let mut s = Setup::new(false, Section::Models, None);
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
