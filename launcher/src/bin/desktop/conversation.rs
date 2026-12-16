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
    intent: &mut Option<&'static str>,
    ready: bool,
    writing: bool,
) -> Option<Operation> {
    let c = &view.conversation;
    let mut op = None;
    let width = ui.available_width();
    let compact = width < 500. || ui.available_height() < 445.;
    let archived = c.archived;
    ui.horizontal(|ui| {
        let reserve = match c.status {
            Status::Stopping => 0.,
            Status::Interrupted if !archived => 188.,
            _ => 116.,
        };
        ui.allocate_ui_with_layout(
            vec2((width - reserve).max(96.), 0.),
            Layout::top_down(Align::Min),
            |ui| {
                ui.spacing_mut().item_spacing.y = 3.;
                ui.add(
                    egui::Label::new(
                        RichText::new(c.title.replace(['\r', '\n'], " "))
                            .strong()
                            .size(if compact { 17. } else { 20. }),
                    )
                    .truncate(),
                )
                .on_hover_text(&c.title);
                ui.horizontal(|ui| {
                    let (label, color) = status(ui, c.status, Some(view));
                    theme::dot(ui, color);
                    ui.colored_label(color, RichText::new(label).size(13.));
                    if let Some(p) = &view.project
                        && (view.pending_inputs == 0 || width - reserve >= 250.)
                    {
                        let available =
                            width - reserve - if view.pending_inputs > 0 { 80. } else { 0. };
                        let kind = if p.revision > 0 && available >= 230. {
                            format!("プロジェクト  /  依頼 第{}版", p.revision)
                        } else {
                            "プロジェクト".to_owned()
                        };
                        ui.colored_label(theme::project(ui), RichText::new(kind).size(13.));
                    }
                    if view.pending_inputs > 0 {
                        ui.weak(
                            RichText::new(format!("未処理 {} 件", view.pending_inputs)).size(13.),
                        );
                    }
                });
            },
        );
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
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
        });
    });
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
                if let Some(input) = composer(ui, view, draft, intent, ready, writing) {
                    op = Some(input);
                }
            });
    }
    ScrollArea::vertical()
        .id_salt(("history", c.id))
        .stick_to_bottom(true)
        .auto_shrink([false, false])
        .show(ui, |ui| {
            if view.cursor.is_some() {
                ui.weak("直近の履歴を表示中。以前の履歴は Web GUI で確認できます。");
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
            } else if empty && view.question().is_none() && c.status == Status::Idle && !archived {
                ui.weak(if c.managed_project {
                    "最初の依頼には、目的と必要な成果物を入力してください。"
                } else {
                    "下の入力欄から最初の指示を送信できます。"
                });
            }
            if let Some(p) = &view.project {
                if !p.summary.is_empty() {
                    ui.strong(if p.status == "delivered" {
                        "完了報告"
                    } else {
                        "進捗"
                    });
                    ui.label(&p.summary);
                }
                if let Some(result) = view.delivery() {
                    if let Some(text) = &result.deliverable {
                        ui.separator();
                        ui.strong("成果物");
                        ui.add(body(text, compact));
                    }
                    if let Some(review) = &result.review {
                        egui::CollapsingHeader::new("レビュー内容")
                            .id_salt((c.id, p.revision))
                            .show(ui, |ui| {
                                ui.label(&review.evidence);
                                ui.label(&review.reason);
                            });
                    }
                } else if p.status == "delivered" {
                    ui.weak("過去の成果物は Web GUI で確認できます。");
                }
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

fn body(content: &str, compact: bool) -> egui::Label {
    let text = RichText::new(content)
        .size(if compact { 14. } else { 15. })
        .line_height(Some(if compact { 20. } else { 22. }));
    egui::Label::new(text).wrap().selectable(true)
}

fn message(ui: &mut Ui, user: bool, partial: bool, content: &str, compact: bool) {
    let fill = if user {
        ui.visuals().faint_bg_color
    } else {
        egui::Color32::TRANSPARENT
    };
    Frame::NONE
        .fill(fill)
        .inner_margin(Margin::symmetric(12, if compact { 6 } else { 10 }))
        .corner_radius(7)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.spacing_mut().item_spacing.y = 5.;
            if user {
                ui.weak(RichText::new("自分").size(13.));
            } else {
                ui.horizontal(|ui| {
                    theme::mark(ui, 18.);
                    ui.strong("Agent");
                    if partial {
                        ui.weak("応答中");
                    }
                });
            }
            ui.add(body(content, compact));
        });
}

fn composer(
    ui: &mut Ui,
    view: &View,
    draft: &mut String,
    intent: &mut Option<&'static str>,
    ready: bool,
    writing: bool,
) -> Option<Operation> {
    let c = &view.conversation;
    let mut op = None;
    if !view.model_configured {
        ui.label("「モデル」で接続を選んでください。接続は「保守」→「Web GUI（デバッグ用）」で登録できます。");
    }
    let question = view.question();
    let mut project = None;
    if let Some(p) = &view.project
        && question.is_none()
    {
        if p.revision == 0 {
            *intent = Some("new");
        } else {
            ui.horizontal_wrapped(|ui| {
                if p.status != "delivered" {
                    ui.radio_value(intent, Some("supplement"), "補足")
                        .on_hover_text("現在の依頼に情報を追加します。");
                } else if *intent == Some("supplement") {
                    *intent = None;
                }
                ui.radio_value(intent, Some("change"), "依頼を変更")
                    .on_hover_text("現在の指示を置き換え、最初の依頼を残します。");
                ui.radio_value(intent, Some("new"), "新しい依頼")
                    .on_hover_text("このプロジェクトで別の依頼を始めます。");
            });
        }
        if let Some(kind) = *intent {
            project = Some(json!({"revision":p.revision,"intent":kind}));
        }
    }
    let model = if c.model_config_id.as_deref() == Some("auto") {
        "Auto"
    } else {
        c.model.as_deref().unwrap_or("既定")
    };
    let effort = c.effort.as_deref().unwrap_or("既定");
    let answer = question.is_some();
    let needs_intent = !answer && c.managed_project && project.is_none();
    let can_send = ready
        && view.model_configured
        && !c.status.active()
        && (!answer || c.status == Status::Idle);
    let compact = ui.available_width() < 500.;
    let id = ui.make_persistent_id(("instruction", c.id, question.map(|q| q.entry_id)));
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
            let input = ScrollArea::vertical()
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
                            } else if needs_intent && compact {
                                "上で依頼の種類を選んでください"
                            } else if c.managed_project {
                                "依頼を入力"
                            } else {
                                "指示を入力"
                            })
                            .char_limit(if answer { 2000 } else { 64000 }),
                    )
                })
                .inner;
            ui.horizontal(|ui| {
                let shortcut = if cfg!(target_os = "macos") {
                    "Command + Enter"
                } else {
                    "Ctrl + Enter"
                };
                let width = ui.available_width();
                let model_button = format!("モデル   {model}  /  {effort}  ▾");
                ui.allocate_ui_with_layout(
                    vec2(width - if compact { 90. } else { 200. }, 30.),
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
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let valid = can_send && !draft.trim().is_empty() && !needs_intent;
                    let hint = if needs_intent {
                        "依頼の種類を選択"
                    } else {
                        shortcut
                    };
                    let send = theme::primary(ui, valid, if answer { "回答" } else { "送信" })
                        .on_hover_text(shortcut)
                        .on_disabled_hover_text(hint);
                    if !compact {
                        ui.weak(RichText::new(hint).size(12.));
                    }
                    if send.clicked()
                        || (valid
                            && input.has_focus()
                            && ui.input_mut(|i| {
                                i.consume_key(egui::Modifiers::COMMAND, egui::Key::Enter)
                            }))
                    {
                        op = Some(if let Some(q) = question {
                            Operation::Answer(json!({"entryId":q.entry_id, "answer": draft.trim()}))
                        } else {
                            let mut b = json!({"text":draft});
                            if let Some(p) = project {
                                b["project"] = p;
                            }
                            Operation::Message(b)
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
        if let Some(project) = &view.project {
            match project.status.as_str() {
                "delivered" => return ("完了", theme::running(ui)),
                "waiting" => return ("指示待ち", v.weak_text_color()),
                "draft" => return ("依頼前", v.weak_text_color()),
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
