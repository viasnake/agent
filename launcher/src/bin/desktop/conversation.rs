use super::api::{Operation, Status, View};
use super::theme;
use eframe::egui::{
    self, Align, Button, Frame, Layout, Margin, RichText, ScrollArea, TextEdit, Ui, vec2,
};
use serde_json::json;

pub(super) fn show(
    ui: &mut Ui,
    view: &View,
    draft: &mut String,
    attachments: &[String],
    ready: bool,
    writing: bool,
) -> Option<Operation> {
    let c = &view.conversation;
    let mut op = None;
    let width = ui.available_width();
    let compact = width < 500. || ui.available_height() < 445.;
    let archived = c.archived;
    ui.allocate_ui_with_layout(
        vec2(width, 30.),
        Layout::right_to_left(Align::Center),
        |ui| {
            if c.status == Status::Running {
                if theme::danger(ui, ready, "応答を停止").clicked() {
                    op = Some(Operation::Stop);
                }
            } else if !c.status.active() {
                if ui
                    .add_enabled(
                        ready,
                        Button::new(if archived {
                            "一覧に戻す"
                        } else {
                            "アーカイブ"
                        })
                        .frame_when_inactive(archived),
                    )
                    .clicked()
                {
                    op = Some(Operation::Archive(!archived));
                }
                if !archived
                    && c.status == Status::Interrupted
                    && theme::primary(ui, ready && view.model_configured, "再開").clicked()
                {
                    op = Some(Operation::Resume);
                }
            }
            let (label, color) = status(ui, c.status, Some(view));
            ui.colored_label(color, RichText::new(label).size(13.));
            if view.pending_inputs > 0 {
                ui.weak(RichText::new(format!("未処理 {} 件", view.pending_inputs)).size(13.));
            } else if let Some(p) = view.current_work()
                && p.revision > 1
                && !compact
            {
                ui.weak(RichText::new(format!("依頼 第{}版", p.revision)).size(13.));
            }
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(c.title.replace(['\r', '\n'], " "))
                            .strong()
                            .size(if compact { 16. } else { 18. }),
                    )
                    .truncate(),
                )
                .on_hover_text(&c.title);
            });
        },
    );
    if !c.detail.is_empty() && c.status != Status::Idle {
        ui.add(egui::Label::new(RichText::new(&c.detail).weak().size(13.)).truncate())
            .on_hover_text(&c.detail);
    }
    ui.separator();
    if !archived {
        egui::Panel::bottom("input")
            .resizable(false)
            .show_separator_line(false)
            .frame(Frame::NONE.inner_margin(Margin {
                top: 8,
                ..Default::default()
            }))
            .show(ui, |ui| {
                if let Some(input) = composer(ui, view, draft, attachments, ready, writing) {
                    op = Some(input);
                }
            });
    }
    ScrollArea::vertical()
        .id_salt(("history", c.id))
        .stick_to_bottom(true)
        .auto_shrink([false, false])
        .show(ui, |ui| {
            if let Some(cursor) = &view.cursor
                && ui
                    .add_enabled(ready, Button::new("以前の履歴を読み込む"))
                    .clicked()
            {
                op = Some(Operation::Older(cursor.clone()));
            }
            let mut empty = true;
            for msg in view
                .transcript
                .iter()
                .rev()
                .flat_map(|entry| &entry.messages)
                .filter(|m| m.visible_in_transcript)
            {
                match msg.role.as_str() {
                    "user" => message(ui, true, false, &msg.content, compact),
                    "assistant" => message(ui, false, false, &msg.content, compact),
                    _ => continue,
                }
                empty = false;
            }
            if !view.progress.partial.is_empty() {
                message(ui, false, true, &view.progress.partial, compact);
            } else if empty
                && view.question().is_none()
                && c.status == Status::Idle
                && !archived
                && view.model_configured
            {
                ui.weak("下の入力欄から最初の指示を送信できます。");
            }
            if let Some(p) = view.current_work() {
                if let Some(result) = view.delivery() {
                    ui.separator();
                    ui.strong("成果物");
                    if !p.summary.is_empty() && result.deliverable.as_deref() != Some(&p.summary) {
                        ui.label(&p.summary);
                    }
                    result_body(ui, result, compact);
                } else {
                    if !p.summary.is_empty() {
                        ui.strong(if p.status == "delivered" {
                            "完了報告"
                        } else {
                            "進捗"
                        });
                        ui.label(&p.summary);
                    }
                }
            } else if let Some(result) = view.delivery() {
                egui::CollapsingHeader::new("前の依頼の成果物")
                    .id_salt((c.id, result.revision, "previous"))
                    .show(ui, |ui| result_body(ui, result, compact));
            }
            if let Some(setup) = &view.setup
                && !archived
            {
                ui.separator();
                ui.horizontal_wrapped(|ui| {
                    ui.strong("Agent からの設定案");
                    if theme::primary(ui, ready, "内容を確認").clicked() {
                        op = Some(Operation::Configure(Some(setup.clone())));
                    }
                });
            }
            if let Some(q) = view.question() {
                ui.add_space(4.);
                ui.strong(&q.question);
                if let Some(context) = &q.context {
                    ui.label(context);
                }
                for (index, option) in q.options.iter().enumerate() {
                    let label = match q.option_details.get(index) {
                        Some(Some(text)) => format!("{option}  {text}"),
                        _ => option.clone(),
                    };
                    if ui
                        .add_enabled(
                            ready
                                && view.model_configured
                                && !archived
                                && c.status == Status::Idle
                                && draft.is_empty(),
                            Button::new(label).wrap(),
                        )
                        .clicked()
                    {
                        op = Some(Operation::Answer(
                            json!({"entryId":q.entry_id,"option":index}),
                        ));
                    }
                }
            }
        });
    op
}

fn result_body(ui: &mut Ui, result: &super::api::Post, compact: bool) {
    if let Some(text) = &result.deliverable {
        ui.add(body(text, compact));
    }
    if let Some(review) = &result.review {
        egui::CollapsingHeader::new("レビュー内容")
            .id_salt(("review", result.revision))
            .show(ui, |ui| {
                ui.label(&review.evidence);
                ui.label(&review.reason);
            });
    }
}

fn body(content: &str, compact: bool) -> egui::Label {
    let text = RichText::new(content)
        .size(if compact { 14. } else { 15. })
        .line_height(Some(if compact { 20. } else { 22. }));
    egui::Label::new(text).wrap().selectable(true)
}

fn message(ui: &mut Ui, user: bool, partial: bool, content: &str, compact: bool) {
    ui.horizontal_top(|ui| {
        let author = if user {
            RichText::new("自分").weak()
        } else if partial {
            RichText::new("応答中").color(ui.visuals().hyperlink_color)
        } else {
            RichText::new("Agent").color(ui.visuals().hyperlink_color)
        };
        ui.allocate_ui_with_layout(vec2(46., 0.), Layout::top_down(Align::Min), |ui| {
            ui.set_min_width(46.);
            ui.label(
                author
                    .size(13.)
                    .line_height(Some(if compact { 20. } else { 22. })),
            );
        });
        ui.add(body(content, compact));
    });
}

fn composer(
    ui: &mut Ui,
    view: &View,
    draft: &mut String,
    attachments: &[String],
    ready: bool,
    writing: bool,
) -> Option<Operation> {
    let c = &view.conversation;
    let mut op = None;
    if !view.model_configured {
        ui.horizontal_wrapped(|ui| {
            ui.strong("モデルが未設定です");
            if theme::primary(ui, ready, "接続を設定").clicked() {
                op = Some(Operation::Configure(None));
            }
        });
    }
    let question = view.question();
    let model = if c.model_config_id.as_deref() == Some("auto") {
        "Auto"
    } else {
        c.model.as_deref().unwrap_or(if view.model_configured {
            "既定"
        } else {
            "選択"
        })
    };
    let answer = question.is_some();
    let can_send = ready
        && view.model_configured
        && !c.status.active()
        && (!answer || c.status == Status::Idle);
    let compact = ui.available_width() < 500.;
    let id = ui.make_persistent_id(("instruction", c.id, question.map(|q| q.entry_id)));
    let shortcut_pressed = ready
        && ui.memory(|m| m.has_focus(id))
        && ui.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, egui::Key::Enter));
    let border = if ui.memory(|m| m.has_focus(id)) {
        egui::Stroke::new(1.5, ui.visuals().hyperlink_color)
    } else {
        ui.visuals().window_stroke
    };
    Frame::NONE
        .fill(ui.visuals().text_edit_bg_color())
        .inner_margin(10)
        .stroke(border)
        .corner_radius(8)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ScrollArea::vertical()
                .id_salt("draft")
                .max_height(if compact { 54. } else { 88. })
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    ui.add_enabled(
                        !writing,
                        TextEdit::multiline(draft)
                            .id(id)
                            .frame(Frame::NONE)
                            .desired_rows(if compact { 1 } else { 2 })
                            .desired_width(f32::INFINITY)
                            .hint_text(if answer {
                                "回答を入力"
                            } else {
                                "指示を入力"
                            })
                            .char_limit(if answer { 2000 } else { 64000 }),
                    )
                });
            ui.horizontal(|ui| {
                let shortcut = if cfg!(target_os = "macos") {
                    "Command + Enter"
                } else {
                    "Ctrl + Enter"
                };
                let width = ui.available_width();
                let model_button = match &c.effort {
                    Some(effort) => format!("モデル   {model}  /  {effort}  ▾"),
                    None => format!("モデル   {model}  ▾"),
                };
                ui.allocate_ui_with_layout(
                    vec2((width - if compact { 160. } else { 330. }).max(76.), 30.),
                    Layout::left_to_right(Align::Center),
                    |ui| {
                        if ui
                            .add_enabled(
                                ready && !c.status.active(),
                                Button::new(RichText::new(&model_button).size(13.)).truncate(),
                            )
                            .on_hover_text(&model_button)
                            .on_disabled_hover_text("応答の終了後に変更できます。")
                            .clicked()
                        {
                            op = Some(Operation::Models);
                        }
                    },
                );
                let menu = if attachments.is_empty() {
                    "操作 ▾".into()
                } else {
                    format!("添付 {} ▾", attachments.len())
                };
                ui.add_enabled_ui(ready, |ui| {
                    ui.menu_button(menu, |ui| {
                        for (label, action) in [
                            ("ファイル・添付", Operation::Files),
                            ("ターミナル", Operation::Terminal),
                            ("モデル接続・作業設定", Operation::Configure(None)),
                        ] {
                            if !compact && matches!(action, Operation::Configure(_)) {
                                continue;
                            }
                            if ui.button(label).clicked() {
                                op = Some(action);
                                ui.close();
                            }
                        }
                    });
                    if !compact
                        && ui
                            .button("設定")
                            .on_hover_text("モデル接続・作業設定")
                            .clicked()
                    {
                        op = Some(Operation::Configure(None));
                    }
                });
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let valid = can_send && !draft.trim().is_empty();
                    let send = theme::primary(ui, valid, if answer { "回答" } else { "送信" })
                        .on_hover_text(shortcut);
                    if !compact {
                        ui.weak(RichText::new(shortcut).size(12.));
                    }
                    if send.clicked() || (valid && shortcut_pressed) {
                        op = Some(if let Some(q) = question {
                            Operation::Answer(json!({"entryId":q.entry_id, "answer": draft.trim()}))
                        } else {
                            Operation::Message(json!({"text":draft,"attachments":attachments}))
                        });
                    }
                });
            });
        });
    op
}

pub(super) fn status(
    ui: &Ui,
    status: Status,
    view: Option<&View>,
) -> (&'static str, egui::Color32) {
    let v = ui.visuals();
    if status == Status::Idle
        && let Some(view) = view
    {
        if view.question().is_some() {
            return ("回答待ち", v.warn_fg_color);
        }
        if let Some(project) = view.current_work() {
            match project.status.as_str() {
                "delivered" => return ("完了", theme::running(ui)),
                "waiting" => return ("指示待ち", v.weak_text_color()),
                _ => {}
            }
        }
    }
    let color = match status {
        Status::Running => theme::running(ui),
        Status::Interrupted | Status::Stopping => ui.visuals().warn_fg_color,
        Status::Idle => ui.visuals().weak_text_color(),
    };
    (status.label(), color)
}
