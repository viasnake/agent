mod fields;
mod request;

use crate::theme;
use eframe::egui::{self, Align, Button, Context, Layout, RichText, ScrollArea, Ui};
pub use request::Request;
use request::Task;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use ureq::http::Method;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Section {
    Models,
    Auto,
    Mcp,
    Credentials,
    Git,
    Network,
    Skills,
    Agent,
    Memory,
}

const SECTIONS: [(Section, &str, &str); 9] = [
    (Section::Models, "models", "モデル接続"),
    (Section::Auto, "auto", "Auto"),
    (Section::Mcp, "mcp", "MCP"),
    (Section::Credentials, "credentials", "認証情報"),
    (Section::Git, "git", "Git"),
    (Section::Network, "network", "ネットワーク"),
    (Section::Skills, "skills", "Skills"),
    (Section::Agent, "agent", "指示・制限"),
    (Section::Memory, "memory", "記憶"),
];

impl Section {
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
    Pick,
}

#[derive(Default)]
struct Editor {
    saved: Value,
    draft: Value,
    item: Value,
    selected: Option<String>,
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
    others: HashMap<&'static str, Editor>,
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
    pub fn new(pick: bool, proposal: Option<Value>) -> Self {
        let target = proposal
            .as_ref()
            .map(|p| text(p, "target"))
            .unwrap_or_default();
        let section = SECTIONS
            .iter()
            .find(|(_, name, _)| *name == target)
            .map_or(Section::Models, |s| s.0);
        Self {
            section,
            editor: Editor::default(),
            others: HashMap::new(),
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

    fn switch(&mut self, section: Section) {
        if self.section.path() != section.path() {
            self.others
                .insert(self.section.path(), std::mem::take(&mut self.editor));
            self.editor = self.others.remove(section.path()).unwrap_or_default();
            self.reload = self.editor.draft.is_null();
        }
        self.section = section;
    }

    fn dirty(&self) -> bool {
        self.editor.dirty() || self.others.values().any(Editor::dirty)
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
                self.reviewed = req.task == Task::Save
                    && self.section == Section::Agent
                    && self.editor.proposed == Some(Section::Agent);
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

    fn apply_proposal(&mut self, proposal: Value) {
        if self.section.path() == "settings"
            && self.editor.draft["revision"] != proposal["revision"]
        {
            self.editor.error =
                Some("設定が更新されたため、提案を反映せずに現在の設定を表示しています。".into());
            return;
        }
        if self.section == Section::Models {
            let target = text(&proposal, "target");
            if let Some(&(_, provider, auth)) =
                fields::PROVIDERS.iter().find(|(_, provider, auth)| {
                    if target == "chatgpt" {
                        *provider == "openai" && *auth == "oauth"
                    } else {
                        *provider == target
                    }
                })
            {
                fields::add_model(&mut self.editor, provider, auth);
            }
        } else if self.section == Section::Agent {
            for (key, limit) in fields::LIMITS.map(|(k, _, limit)| (k, limit)) {
                if let Some(n) = proposal[key].as_u64().filter(|n| (1..=limit).contains(n)) {
                    self.editor.draft["limits"][key] = json!(n);
                }
            }
        }
        if self.editor.dirty() {
            self.editor.proposed = Some(self.section);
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
            return Some(Action::Close);
        }
        let mut action = None;
        let mut close = false;
        let active = !self.login.is_null();
        let allowed = free && !active && self.confirm.is_none() && !self.reload;
        let bounds = ctx.content_rect().size();
        let review = self.section == Section::Agent
            && (self.editor.proposed == Some(Section::Agent)
                || self
                    .proposal
                    .as_ref()
                    .is_some_and(|p| fields::LIMITS.iter().any(|(key, _, _)| p[*key].is_u64())));
        let choose = self.section == Section::Models
            && self.proposal.is_none()
            && !self.dirty()
            && self.editor.draft["models"]
                .as_array()
                .is_none_or(Vec::is_empty);
        let width = (bounds.x - 96.).min(if review { 404. } else { 520. });
        let height = (bounds.y - 88.).min(if review {
            242.
        } else if choose {
            254.
        } else {
            412.
        });
        let dialog = theme::modal(ctx, "agent-settings").show(ctx, |ui| {
            ui.set_width(width);
            ui.set_height(height);
            ui.horizontal(|ui| {
                if review {
                    ui.heading("設定案を確認");
                } else {
                    let title = SECTIONS.iter().find(|s| s.0 == self.section).unwrap().2;
                    ui.add_enabled_ui(allowed, |ui| {
                        egui::containers::menu::MenuButton::from_button(theme::quiet(
                            RichText::new(format!("{title}  ▾")).size(18.).strong(),
                        ))
                        .ui(ui, |ui| {
                            ui.set_min_width(172.);
                            ScrollArea::vertical()
                                .id_salt("sections")
                                .max_height((bounds.y - 160.).min(420.))
                                .show(ui, |ui| {
                                    for (section, _, name) in SECTIONS {
                                        if ui
                                            .selectable_label(section == self.section, name)
                                            .clicked()
                                        {
                                            self.switch(section);
                                            ui.close();
                                        }
                                    }
                                    ui.separator();
                                    if ui.button("再読み込み").clicked() {
                                        if self.editor.dirty() {
                                            self.confirm = Some(Confirm::Reload);
                                        } else {
                                            self.reload = true;
                                        }
                                        ui.close();
                                    }
                                });
                        })
                        .0
                        .on_hover_text("設定項目を切り替え");
                    });
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.add_enabled_ui(allowed, |ui| {
                        close = theme::icon(ui, theme::Icon::Close, "閉じる").clicked();
                    });
                    if !free || self.reload {
                        ui.spinner();
                    } else if self.dirty() && !review {
                        ui.weak("未保存");
                    } else if !self.editor.notice.is_empty() {
                        ui.weak(&self.editor.notice);
                    }
                });
            });
            ui.add_space(8.);
            let body = height - if choose { 56. } else { 104. };
            ScrollArea::vertical()
                .id_salt(("setup", self.section, review))
                .auto_shrink([false, false])
                .max_height(body)
                .show(ui, |ui| {
                    ui.set_min_height(body);
                    ui.spacing_mut().item_spacing.y = 12.;
                    if let Some(err) = &self.editor.error {
                        ui.colored_label(ui.visuals().error_fg_color, err);
                    }
                    if active {
                        action = self.login_ui(ui, free).map(Action::Send);
                    } else if !self.editor.draft.is_null() && !self.reload {
                        ui.add_enabled_ui(allowed, |ui| {
                            if self.editor.proposed == Some(self.section) {
                                ui.weak("全セッションに適用されます。");
                                if self.section == Section::Agent {
                                    for (key, label, _) in fields::LIMITS {
                                        let old = &self.editor.saved["limits"][key];
                                        let new = &self.editor.draft["limits"][key];
                                        if old != new {
                                            ui.horizontal(|ui| {
                                                ui.label(label);
                                                ui.weak(format!("{old}  →"));
                                                ui.strong(RichText::new(new.to_string()).size(18.));
                                            });
                                        }
                                    }
                                    return;
                                }
                            }
                            action =
                                fields::show(ui, self.section, &mut self.editor, &mut self.confirm)
                                    .map(Action::Send);
                        });
                    }
                });
            if !active && !self.reload && !choose {
                ui.add_space(4.);
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if !matches!(self.section, Section::Memory | Section::Skills)
                        && self.editor.dirty()
                    {
                        if theme::primary(ui, allowed, "変更を保存").clicked() {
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
                        && !self.dirty()
                        && self.editor.draft["models"]
                            .as_array()
                            .is_some_and(|list| !list.is_empty())
                        && ui
                            .add_enabled(allowed, Button::new("モデルを選ぶ"))
                            .clicked()
                    {
                        action = Some(Action::Pick);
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
            ui.set_width(380.);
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
            ui.horizontal(|ui| {
                cancel = ui.button("キャンセル").clicked();
                accept = theme::danger(ui, true, label).clicked();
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
        let mut s = Setup::new(true, Some(json!({"target":"chatgpt","revision":revision})));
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
        let mut s = model_draft(4);
        assert!(s.dirty());
        assert_eq!(s.editor.draft["models"][0]["provider"], "openai");
        assert_eq!(s.editor.draft["models"][0]["auth"], "oauth");
        assert_eq!(s.editor.saved["models"], json!([]));
        s.switch(Section::Git);
        assert!(s.dirty());
        s.switch(Section::Models);
        assert_eq!(s.editor.draft["models"][0]["auth"], "oauth");
        let stale = model_draft(3);
        assert!(!stale.dirty());
        assert!(stale.editor.error.is_some());
    }

    #[test]
    fn review_is_dismissed_only_after_the_change_is_saved() {
        let mut s = Setup::new(
            true,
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
            Some(Action::Close)
        ));
    }

    #[test]
    fn login_completion_discards_the_callback_and_loads_the_current_revision() {
        let mut s = Setup::new(false, None);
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
