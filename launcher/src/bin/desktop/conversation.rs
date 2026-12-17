use super::api::{Operation, Status, View};
use super::{setup, theme};
use eframe::egui::{
    self, Align, Button, Frame, Layout, Margin, RichText, ScrollArea, TextEdit, Ui, vec2,
};
use serde_json::json;

pub(super) fn applied_id(view: &View) -> egui::Id {
    egui::Id::unique((
        "setup-applied",
        view.conversation.id,
        view.transcript.first().map(|e| e.id),
    ))
}

pub(super) fn show(
    ui: &mut Ui,
    view: &View,
    draft: &mut String,
    attachments: &[String],
    ready: bool,
    writing: bool,
    toggle_list: &mut bool,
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
            let menu = theme::icon(ui, theme::Icon::More, "セッションの操作");
            egui::Popup::menu(&menu).show(|ui| {
                theme::menu(ui);
                ui.set_min_width(176.);
                ui.add_enabled_ui(ready, |ui| {
                    if ui.button("設定").clicked() {
                        op = Some(Operation::Configure(setup::Section::Models, None));
                        ui.close();
                    }
                    ui.separator();
                    if !archived && ui.button("ターミナル").clicked() {
                        op = Some(Operation::Terminal);
                        ui.close();
                    }
                    if !archived && !c.status.active() {
                        ui.separator();
                        if ui.button("アーカイブ").clicked() {
                            op = Some(Operation::Archive(true));
                            ui.close();
                        }
                    }
                });
            });
            if c.status == Status::Running {
                if theme::danger(ui, ready, "応答を停止").clicked() {
                    op = Some(Operation::Stop);
                }
            } else if archived && !c.status.active() {
                if ui.add_enabled(ready, Button::new("一覧に戻す")).clicked() {
                    op = Some(Operation::Archive(false));
                }
            } else if c.status == Status::Interrupted
                && theme::primary(ui, ready && view.model_configured, "再開").clicked()
            {
                op = Some(Operation::Resume);
            }
            if c.status != Status::Idle || view.question().is_some() {
                let (label, color) = status(ui, c.status, Some(view));
                ui.colored_label(color, RichText::new(label).size(13.));
            }
            if view.pending_inputs > 0 {
                ui.weak(RichText::new(format!("未処理 {} 件", view.pending_inputs)).size(13.));
            }
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                *toggle_list =
                    theme::icon(ui, theme::Icon::Sidebar, "セッション一覧の表示を切り替え")
                        .clicked();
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
    ui.add_space(if compact { 6. } else { 16. });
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
            }
            if !view.progress.partial.is_empty() {
                message(ui, false, true, &view.progress.partial, compact);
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
            if ui.data(|d| d.get_temp::<bool>(applied_id(view)).unwrap_or_default()) {
                ui.colored_label(theme::GREEN, "設定を適用しました");
            } else if let Some(setup) = &view.setup
                && !archived
                && ui
                    .add_enabled(ready, Button::new("設定案を確認").min_size(vec2(120., 36.)))
                    .clicked()
            {
                op = Some(Operation::Configure(
                    setup::Section::target(setup),
                    Some(setup.clone()),
                ));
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
        .size(if compact { 15. } else { 16. })
        .line_height(Some(if compact { 23. } else { 26. }));
    egui::Label::new(text).wrap().selectable(true)
}

fn message(ui: &mut Ui, user: bool, partial: bool, content: &str, compact: bool) {
    ui.add_space(if compact { 6. } else { 12. });
    if user {
        ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
            Frame::NONE
                .fill(theme::REQUEST)
                .corner_radius(16)
                .inner_margin(Margin::symmetric(16, 10))
                .show(ui, |ui| {
                    ui.set_max_width(ui.available_width() * 0.85);
                    ui.add(body(content, compact).halign(Align::Min));
                });
        });
    } else {
        if partial {
            ui.weak("応答中");
        }
        ui.add(body(content, compact));
    }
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
    let question = view.question();
    let model = if c.model_config_id.as_deref() == Some("auto") {
        "Auto"
    } else {
        c.model.as_deref().unwrap_or(if view.model_configured {
            "既定"
        } else {
            "モデルを選ぶ"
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
        .inner_margin(Margin::symmetric(14, 12))
        .stroke(border)
        .corner_radius(16)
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
                            .font(egui::FontId::proportional(16.))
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
                let file_label = "ファイル・添付";
                ui.add_enabled_ui(ready, |ui| {
                    let files = if attachments.is_empty() {
                        theme::icon(ui, theme::Icon::Add, file_label)
                    } else {
                        ui.add(theme::quiet(format!("添付 {}", attachments.len())))
                    };
                    if files.clicked() {
                        op = Some(Operation::Files);
                    }
                });
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let valid = can_send && !draft.trim().is_empty();
                    if !view.model_configured {
                        if theme::primary(ui, ready, "接続を設定").clicked() {
                            op = Some(Operation::Configure(setup::Section::Models, None));
                        }
                    } else {
                        let send = theme::primary(ui, valid, if answer { "回答" } else { "送信" })
                            .on_hover_text(shortcut);
                        if send.clicked() || (valid && shortcut_pressed) {
                            op = Some(if let Some(q) = question {
                                Operation::Answer(
                                    json!({"entryId":q.entry_id, "answer": draft.trim()}),
                                )
                            } else {
                                Operation::Message(json!({"text":draft,"attachments":attachments}))
                            });
                        }
                    }
                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                        let label = match &c.effort {
                            Some(effort) => format!("{model}  /  {effort}  ▾"),
                            None => format!("{model}  ▾"),
                        };
                        if ui
                            .add_enabled(
                                ready && !c.status.active(),
                                theme::quiet(&label).truncate(),
                            )
                            .on_hover_text(format!("モデルを変更  {model}"))
                            .on_disabled_hover_text("応答の終了後に変更できます。")
                            .clicked()
                        {
                            op = Some(Operation::Models);
                        }
                    });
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
                "delivered" => return ("完了", theme::GREEN),
                "waiting" => return ("指示待ち", v.weak_text_color()),
                _ => {}
            }
        }
    }
    let color = match status {
        Status::Running => theme::GREEN,
        Status::Interrupted | Status::Stopping => ui.visuals().warn_fg_color,
        Status::Idle => ui.visuals().weak_text_color(),
    };
    (status.label(), color)
}
