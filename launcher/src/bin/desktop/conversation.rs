mod activity;
mod choices;
mod scrollback;
pub(super) use scrollback::Reader;

use super::api::{Operation, Status, Summary, View};
use super::{document::Renderer, images::Images, setup, theme, usage};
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

pub(super) struct Input<'a> {
    pub reader: &'a mut Reader,
    pub can_load: bool,
    pub draft: &'a mut String,
    pub selection: &'a mut Option<usize>,
    pub attachments: &'a [String],
    pub ready: bool,
    pub writing: bool,
    pub opening_editor: bool,
    pub picker: &'a mut super::model_picker::ModelPicker,
}

pub(super) fn show(
    ui: &mut Ui,
    view: &View,
    input: Input<'_>,
    images: &mut Images,
    expand: Option<&mut bool>,
    show_notice: impl FnOnce(&mut Ui),
) -> Option<Operation> {
    let Input {
        reader,
        can_load,
        draft,
        selection,
        attachments,
        ready,
        writing,
        opening_editor,
        picker,
    } = input;
    let c = &view.conversation;
    let mut op = None;
    let width = ui.available_width();
    let compact = width < 500. || ui.available_height() < 445.;
    let show_detail = !c.detail.is_empty() && c.status != Status::Idle;
    let show_status = match c.status {
        Status::Idle => view.question().is_some(),
        Status::Running => true,
        Status::Stopping | Status::Interrupted => true,
    };
    let status_row = show_status || !view.pending_inputs.is_empty();
    ui.allocate_ui_with_layout(
        vec2(width, 30.),
        Layout::right_to_left(Align::Center),
        |ui| {
            if opening_editor {
                ui.spinner().on_hover_text("Remote SSH に接続中");
            } else {
                let more = ui
                    .add_enabled_ui(ready, |ui| {
                        theme::icon(ui, theme::Icon::More, "セッションの操作")
                    })
                    .inner;
                egui::Popup::menu(&more)
                    .align(egui::RectAlign::BOTTOM_END)
                    .show(|ui| {
                        theme::menu(ui);
                        ui.set_min_width(156.);
                        for (label, action) in [
                            ("ファイル", Operation::Files),
                            ("VS Code で開く", Operation::Editor),
                            ("ターミナル", Operation::Terminal),
                        ] {
                            if ui.add_enabled(ready, Button::new(label)).clicked() {
                                op = Some(action);
                                ui.close();
                            }
                        }
                        ui.separator();
                        if theme::danger(ui, ready && !c.status.active(), "セッションを削除")
                            .clicked()
                        {
                            op = Some(Operation::ConfirmDelete);
                            ui.close();
                        }
                    });
            }
            usage::show(ui, &view.usage);
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                if let Some(expand) = expand {
                    // The toggle occupies the sidebar's inset without widening the conversation.
                    let origin = egui::pos2(
                        ui.max_rect().left() - theme::GUTTER as f32 + 12.,
                        ui.max_rect().top(),
                    );
                    let rect =
                        egui::Rect::from_min_size(origin, vec2(theme::CONTROL, theme::CONTROL));
                    let mut toggle = ui.new_child(egui::UiBuilder::new().max_rect(rect));
                    *expand =
                        theme::icon(&mut toggle, theme::Icon::Sidebar, "一覧を開く").clicked();
                    ui.add_space(
                        (rect.right() - ui.next_widget_position().x).max(0.)
                            + ui.spacing().item_spacing.x,
                    );
                }
                ui.add(
                    egui::Label::new(theme::heading(
                        ui,
                        &c.title.replace(['\r', '\n'], " "),
                        if compact {
                            theme::BODY
                        } else {
                            theme::TITLE - 1.
                        },
                    ))
                    .truncate(),
                )
                .on_hover_text(&c.title);
            });
        },
    );
    if status_row {
        ui.horizontal(|ui| {
            let running = c.status == Status::Running;
            if running {
                ui.add(egui::Spinner::new().size(13.).color(theme::GREEN));
            }
            if show_status && (!running || view.progress.compacting) {
                let (label, color) = status(ui, c.status, Some(view));
                ui.colored_label(color, RichText::new(label).size(theme::SMALL));
            }
            if !view.pending_inputs.is_empty() {
                let label = format!("未処理 {} 件", view.pending_inputs.len());
                let link = ui.link(RichText::new(label).size(theme::SMALL));
                egui::Popup::menu(&link)
                    .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside)
                    .show(|ui| {
                        ui.set_width(320.);
                        ScrollArea::vertical().max_height(180.).show(ui, |ui| {
                            for (i, message) in view.pending_inputs.iter().enumerate() {
                                if i > 0 {
                                    ui.separator();
                                }
                                ui.add(egui::Label::new(message).wrap().selectable(true));
                            }
                        });
                    });
            }
            if running && !view.progress.compacting {
                let label = activity::live(view);
                ui.add(egui::Label::new(RichText::new(&label).size(theme::SMALL).color(theme::GREEN)).truncate())
                    .on_hover_text(format!("{label}\n追加の指示は下の入力欄から送信できます。■ で応答の停止を要求できます。"));
            } else if show_detail {
                ui.add(egui::Label::new(RichText::new(&c.detail).weak().size(theme::SMALL)).truncate())
                    .on_hover_text(&c.detail);
            }
        });
    }
    if let Some(action) = activity::work(ui, view, ready) {
        op = Some(action);
    }
    ui.add_space(if compact || status_row { 6. } else { 14. });
    egui::Panel::bottom("input")
        .resizable(false)
        .show_separator_line(false)
        .frame(Frame::NONE.inner_margin(Margin {
            top: 8,
            ..Default::default()
        }))
        .show(ui, |ui| {
            if let Some(input) = composer(
                ui,
                Target::Session(view, selection),
                draft,
                attachments,
                ready,
                writing,
                picker,
            ) {
                op = Some(input);
            }
        });
    show_notice(ui);
    let mut markdown = Renderer::new(ui, images, compact);
    let follow_question = reader.follow_question(view);
    let load = reader.show(
        ui,
        view,
        &mut markdown,
        compact,
        can_load,
        |ui, markdown| {
            if c.status == Status::Running {
                if let Some(note) = &view.progress.note {
                    activity::note(ui, note);
                } else if !view.progress.partial.trim().is_empty() {
                    reply(ui, compact, |ui| markdown.show(ui, &view.progress.partial));
                }
            }
            if let Some(p) = view.current_work() {
                if let Some(result) = view.delivery() {
                    reply(ui, compact, |ui| {
                        ui.strong("成果物");
                        if !p.summary.is_empty()
                            && result.deliverable.as_deref() != Some(&p.summary)
                        {
                            markdown.show(ui, &p.summary);
                        }
                        result_body(ui, result, markdown);
                    });
                } else if !p.summary.trim().is_empty() {
                    reply(ui, compact, |ui| {
                        ui.strong(if p.status == "delivered" {
                            "完了報告"
                        } else {
                            "進捗"
                        });
                        markdown.show(ui, &p.summary);
                    });
                }
            } else if let Some(result) = view.delivery() {
                egui::CollapsingHeader::new("前の依頼の成果物")
                    .id_salt((c.id, result.revision, "previous"))
                    .show(ui, |ui| result_body(ui, result, markdown));
            }
            if let Some(notice) = &c.skill_notice {
                ui.add_space(6.);
                ui.horizontal_wrapped(|ui| {
                    ui.label(notice);
                    if ui
                        .add_enabled(ready, egui::Link::new("Skills を開く"))
                        .clicked()
                    {
                        op = Some(Operation::Configure(setup::Section::Skills, None));
                    }
                });
            }
            if ui.data(|d| d.get_temp::<bool>(applied_id(view)).unwrap_or_default()) {
                ui.colored_label(theme::GREEN, "設定を適用しました");
            } else if let Some(setup) = &view.setup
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
                let response = choices::show(
                    ui,
                    q,
                    markdown,
                    selection,
                    ready && !writing && c.status == Status::Idle,
                );
                if follow_question {
                    response.scroll_to_me(Some(Align::Min));
                }
            }
            if ready && let Some(path) = markdown.open_file.take() {
                op = Some(Operation::Preview(path));
            }
        },
    );
    op.or(load)
}

fn result_body(ui: &mut Ui, result: &super::api::Post, markdown: &mut Renderer<'_>) {
    if let Some(text) = &result.deliverable {
        markdown.show(ui, text);
    }
    if let Some(review) = &result.review {
        egui::CollapsingHeader::new("レビュー内容")
            .id_salt(("review", result.revision))
            .show(ui, |ui| {
                markdown.show(ui, &review.evidence);
                markdown.show(ui, &review.reason);
            });
    }
}

fn body(content: &str, compact: bool) -> egui::Label {
    let size = theme::message_size(compact);
    let text = RichText::new(content)
        .color(theme::STRONG)
        .size(size)
        .line_height(Some(theme::line_height(size, compact)));
    egui::Label::new(text).wrap().selectable(true)
}

fn message_frame(compact: bool) -> Frame {
    Frame::NONE
        .corner_radius(18)
        .inner_margin(if compact {
            Margin::symmetric(12, 8)
        } else {
            Margin::symmetric(16, 10)
        })
        .outer_margin(Margin {
            top: if compact { 6 } else { 12 },
            ..Default::default()
        })
}

fn user_message(ui: &mut Ui, content: &str, compact: bool) {
    ui.with_layout(Layout::right_to_left(Align::Min), |ui| {
        message_frame(compact).fill(theme::REQUEST).show(ui, |ui| {
            ui.set_max_width(ui.available_width() * 0.85);
            ui.add(body(content, compact).halign(Align::Min));
        });
    });
}

// Keep all blocks of a reply in one frame, including while it is streaming.
fn reply(ui: &mut Ui, compact: bool, contents: impl FnOnce(&mut Ui)) {
    message_frame(compact)
        .fill(theme::REPLY)
        .stroke(ui.visuals().window_stroke)
        .show(ui, |ui| {
            ui.set_max_width(ui.available_width().min(880.));
            contents(ui);
        });
}

fn action_icon(ui: &mut Ui, enabled: bool, icon: theme::Icon, label: &str) -> bool {
    // A press that spans a state change must never activate the replacement action.
    ui.push_id(label, |ui| {
        if !enabled {
            ui.disable();
        }
        theme::icon(ui, icon, label).clicked()
    })
    .inner
}

// A local draft uses the same editor, model picker and shortcuts as a conversation.
#[derive(Default)]
pub(super) struct FirstMessage {
    pub instruction: String,
    pub focus: bool,
    model: Option<serde_json::Value>,
}

impl FirstMessage {
    pub fn show(
        &mut self,
        ui: &mut Ui,
        ready: bool,
        writing: bool,
        picker: &mut super::model_picker::ModelPicker,
    ) -> Option<Operation> {
        let selected = self.model.as_ref();
        let field = |key: &str| selected?.get(key)?.as_str().map(str::to_owned);
        let preview = Summary {
            activity_at: 0,
            id: uuid::Uuid::nil(),
            title: String::new(),
            status: Status::Idle,
            detail: String::new(),
            skill_notice: None,
            model_config_id: field("modelId"),
            model: Some(field("model").unwrap_or_else(|| "既定のモデル".into())),
            effort: field("effort"),
        };
        let focus = ready && std::mem::take(&mut self.focus);
        let action = composer(
            ui,
            Target::New(&preview, focus),
            &mut self.instruction,
            &[],
            ready,
            writing,
            picker,
        )?;
        let upload = match action {
            Operation::Model(selection) => {
                self.model = Some(selection);
                return None;
            }
            Operation::Message(_) => None,
            Operation::Transfer(upload) => Some(upload),
            other => return Some(other),
        };
        Some(Operation::Create {
            model: self.model.clone().unwrap_or_else(|| json!({})),
            instruction: self.instruction.clone(),
            upload,
        })
    }
}

enum Target<'a> {
    Session(&'a View, &'a mut Option<usize>),
    New(&'a Summary, bool),
}

fn composer(
    ui: &mut Ui,
    target: Target<'_>,
    draft: &mut String,
    attachments: &[String],
    ready: bool,
    writing: bool,
    picker: &mut super::model_picker::ModelPicker,
) -> Option<Operation> {
    let mut none = None;
    let (c, question, configured, focus, selection) = match target {
        Target::Session(view, selection) => (
            &view.conversation,
            view.question(),
            view.model_configured,
            false,
            selection,
        ),
        Target::New(c, focus) => (c, None, true, focus, &mut none),
    };
    let selected = question.and_then(|q| selection.and_then(|i| q.options.get(i)));
    let mut op = None;
    let answer = question.is_some();
    let can_send = ready
        && configured
        && c.status != Status::Stopping
        && (!answer || (!writing && c.status == Status::Idle));
    let compact = ui.available_width() < 500. || ui.ctx().content_rect().height() < 500.;
    let (placeholder, action) = if answer {
        ("候補を選ぶか、ここに回答を入力", "回答を送信")
    } else if c.status == Status::Running {
        ("追加の指示を入力", "追加の指示を送信")
    } else {
        ("指示を入力", "送信")
    };
    let id = ui.make_persistent_id(("instruction", c.id, question.map(|q| q.entry_id)));
    if focus {
        ui.memory_mut(|m| m.request_focus(id));
    }
    let shortcut_pressed = can_send
        && selected.is_none()
        && ui.memory(|m| m.has_focus(id))
        && ui.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, egui::Key::Enter));
    let border = if ui.memory(|m| m.has_focus(id)) {
        egui::Stroke::new(1., ui.visuals().hyperlink_color)
    } else {
        ui.visuals().window_stroke
    };
    Frame::NONE
        .fill(ui.visuals().text_edit_bg_color())
        .inner_margin(Margin {
            left: 12,
            right: 12,
            top: 15,
            bottom: 10,
        })
        .stroke(border)
        .corner_radius(20)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ScrollArea::vertical()
                .id_salt(("draft", id, *selection))
                .max_height(if compact { 54. } else { 88. })
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    if let Some(goal) = selected {
                        if choices::selection(ui, goal, ready && !writing) {
                            *selection = None;
                            ui.memory_mut(|m| m.request_focus(id));
                            ui.request_repaint();
                        }
                        return;
                    }
                    ui.add_enabled(
                        !writing,
                        TextEdit::multiline(draft)
                            .id(id)
                            .frame(Frame::NONE.inner_margin(Margin::symmetric(6, 0)))
                            .font(egui::FontId::proportional(theme::message_size(compact)))
                            .desired_rows(1)
                            .desired_width(f32::INFINITY)
                            .hint_text(placeholder)
                            .char_limit(if answer {
                                2000
                            } else {
                                super::api::MAX_MESSAGE_CHARS
                            }),
                    );
                });
            ui.horizontal(|ui| {
                let shortcut = if cfg!(target_os = "macos") {
                    "Command + Enter"
                } else {
                    "Ctrl + Enter"
                };
                if !answer {
                    ui.add_enabled_ui(ready, |ui| {
                        if attachments.is_empty() {
                            if theme::icon(ui, theme::Icon::Add, "ファイルを追加").clicked()
                            {
                                op = super::files::pick();
                            }
                        } else if theme::icon(
                            ui,
                            theme::Icon::Attachments(attachments.len()),
                            &format!("添付ファイルを確認（{} 件）", attachments.len()),
                        )
                        .clicked()
                        {
                            op = Some(Operation::Files);
                        }
                    });
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let has_text = !draft.trim().is_empty();
                    if c.status.active() {
                        let running = c.status == Status::Running;
                        let label = if running {
                            "応答を停止"
                        } else {
                            "停止処理中"
                        };
                        if action_icon(ui, ready && running, theme::Icon::Stop, label) {
                            op = Some(Operation::Stop);
                        }
                    } else if !configured {
                        if action_icon(ui, ready, theme::Icon::Settings, "モデル接続を設定")
                        {
                            op = Some(Operation::Configure(setup::Section::Models, None));
                        }
                    } else if c.status == Status::Interrupted
                        && action_icon(ui, ready, theme::Icon::Resume, "再開")
                    {
                        op = Some(Operation::Resume);
                    }
                    if configured
                        && (c.status == Status::Idle || (has_text && c.status != Status::Stopping))
                    {
                        let valid = can_send
                            && if answer && selection.is_some() {
                                selected.is_some()
                            } else {
                                has_text
                            };
                        let label = if selected.is_some() {
                            action.to_owned()
                        } else {
                            format!("{action}  {shortcut}")
                        };
                        // A click must start and end on the same question and answer mode.
                        let send = ui
                            .push_id((id, *selection), |ui| {
                                if answer && ui.available_width() > 320. {
                                    choices::send(ui, valid, &label)
                                } else {
                                    action_icon(ui, valid, theme::Icon::Send, &label)
                                }
                            })
                            .inner;
                        if valid && op.is_none() && (send || shortcut_pressed) {
                            op = Some(if let Some(q) = question {
                                Operation::Answer(match *selection {
                                    Some(index) => json!({"entryId":q.entry_id, "option":index}),
                                    None => json!({"entryId":q.entry_id, "answer": draft.trim()}),
                                })
                            } else {
                                Operation::Message(json!({"text":draft,"attachments":attachments}))
                            });
                        }
                    }
                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                        if let Some(change) = picker.show(ui, c, ready) {
                            op = Some(change);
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
    if status == Status::Running && view.is_some_and(|v| v.progress.compacting) {
        return ("履歴を要約中", theme::GREEN);
    }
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

#[test]
fn composer_switches_in_place_and_never_sends_a_draft_on_stop() {
    use Status::{Idle, Interrupted, Running, Stopping};
    let mut view: View = serde_json::from_value(json!({
        "conversation":{"id":uuid::Uuid::new_v4(),"title":"Test","detail":"","status":"idle"},
        "usage":crate::api::test_usage(0),"transcript":[],"modelConfigured":true,"pendingInputs":[],
        "progress":{"compacting":false,"partial":""}
    }))
    .unwrap();
    let ctx = egui::Context::default();
    theme::style(&ctx);
    let mut frame = |status, text: &str, events| {
        view.conversation.status = status;
        let mut draft = text.to_owned();
        let mut op = None;
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(460., 160.),
            )),
            events,
            ..Default::default()
        };
        let mut output = ctx.run_ui(input, |ui| {
            op = composer(
                ui,
                Target::Session(&view, &mut None),
                &mut draft,
                &[],
                true,
                false,
                &mut Default::default(),
            );
        });
        output.textures_delta.clear();
        assert_eq!(draft, text);
        let buttons = output
            .shapes
            .into_iter()
            .filter_map(|s| match s.shape {
                egui::Shape::Circle(c) if c.radius > theme::CONTROL / 3. => Some(c.center),
                _ => None,
            })
            .collect::<Vec<_>>();
        (op, buttons)
    };
    let [primary] = frame(Idle, "draft", vec![]).1[..] else {
        panic!("expected one send button")
    };
    assert_eq!(frame(Running, "", vec![]).1, [primary]);
    let [stop, send] = frame(Running, "draft", vec![]).1[..] else {
        panic!("expected stop and send")
    };
    assert_eq!(stop, primary);
    assert!(send.x < stop.x);
    let mut click = |pos, press, release| {
        let button = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        frame(press, "draft", vec![]);
        assert!(
            frame(
                press,
                "draft",
                vec![egui::Event::PointerMoved(pos), button(true)]
            )
            .0
            .is_none()
        );
        frame(release, "draft", vec![button(false)]).0
    };
    assert!(matches!(
        click(primary, Idle, Idle),
        Some(Operation::Message(_))
    ));
    assert!(matches!(
        click(primary, Running, Running),
        Some(Operation::Stop)
    ));
    assert!(matches!(
        click(send, Running, Running),
        Some(Operation::Message(_))
    ));
    assert!(matches!(
        click(primary, Interrupted, Interrupted),
        Some(Operation::Resume)
    ));
    assert!(click(primary, Stopping, Stopping).is_none());
    assert!(click(primary, Running, Idle).is_none());
    assert!(click(send, Running, Idle).is_none());
    assert!(click(primary, Idle, Running).is_none());
}

#[test]
fn additional_input_is_available_during_compaction_but_not_while_stopping() {
    let id = uuid::Uuid::new_v4();
    let mut view: View = serde_json::from_value(json!({
        "conversation":{"id":id,"title":"Test","detail":"","status":"running"},
        "usage":crate::api::test_usage(1234),"transcript":[],"modelConfigured":true,"pendingInputs":["first"],
        "progress":{"compacting":true,"partial":""}
    }))
    .unwrap();
    let ctx = egui::Context::default();
    for (state, label, send) in [
        (Status::Running, "履歴を要約中", true),
        (Status::Stopping, "停止処理中", false),
    ] {
        view.conversation.status = state;
        let mut input = egui::RawInput::default();
        input.events.push(egui::Event::Key {
            key: egui::Key::Enter,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers: egui::Modifiers::COMMAND,
        });
        let mut output = ctx.run_ui(input, |ui| {
            assert_eq!(status(ui, state, Some(&view)).0, label);
            let focus = ui.make_persistent_id(("instruction", id, None::<u64>));
            ui.memory_mut(|m| m.request_focus(focus));
            let op = composer(
                ui,
                Target::Session(&view, &mut None),
                &mut "second".to_owned(),
                &[],
                true,
                false,
                &mut Default::default(),
            );
            assert_eq!(matches!(op, Some(Operation::Message(_))), send);
        });
        output.textures_delta.clear();
    }
}

#[cfg(test)]
fn chat_frame(
    ctx: &egui::Context,
    view: &View,
    size: egui::Vec2,
    events: Vec<egui::Event>,
) -> egui::FullOutput {
    let input = egui::RawInput {
        screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, size)),
        events,
        ..Default::default()
    };
    let mut output = ctx.run_ui(input, |ui| {
        assert!(
            show(
                ui,
                view,
                Input {
                    reader: &mut Default::default(),
                    can_load: true,
                    draft: &mut String::new(),
                    selection: &mut None,
                    attachments: &[],
                    ready: true,
                    writing: false,
                    opening_editor: false,
                    picker: &mut Default::default(),
                },
                &mut Default::default(),
                None,
                |_| {},
            )
            .is_none()
        );
    });
    output.textures_delta.clear();
    output
}

#[test]
fn each_reply_keeps_one_bubble_from_streaming_to_history() {
    let ctx = egui::Context::default();
    theme::style(&ctx);
    let mut view: View = serde_json::from_value(json!({
        "conversation":{"id":uuid::Uuid::new_v4(),"title":"Test","detail":"","status":"running"},
        "usage":crate::api::test_usage(0),"modelConfigured":true,"pendingInputs":[],
        "transcript":[{"id":1,"messages":[{"role":"assistant","visibleInTranscript":true,"content":"First"}]}],
        "progress":{"compacting":false,"partial":" "}
    })).unwrap();
    let message = "## Result\n\n```text\ncargo test\n```\n\n[Report](outputs/result.md)";
    for width in [380., 820., 1440.] {
        let render = |view: &View| {
            let frame = chat_frame(&ctx, view, vec2(width, 650.), vec![]);
            let mut replies = vec![];
            let mut blocks = std::collections::HashMap::new();
            for shape in frame.shapes {
                match shape.shape {
                    egui::Shape::Rect(r) if r.fill == theme::REPLY => replies.push(r.rect),
                    egui::Shape::Text(t) => {
                        blocks.insert(t.galley.text().to_owned(), t.visual_bounding_rect());
                    }
                    _ => {}
                }
            }
            (replies, blocks)
        };
        assert_eq!(render(&view).0.len(), 1);
        view.progress.partial = message.into();
        let (live, blocks) = render(&view);
        let [first, second] = live[..] else {
            panic!("one frame per message")
        };
        assert!(first.contains_rect(blocks["First"]));
        assert!(first.bottom() < second.top());
        assert!(first.width() < second.width() && second.right() < width);
        for text in ["Result", "cargo test", "Report"] {
            assert!(second.contains_rect(blocks[text]));
        }
        view.progress.partial.clear();
        view.transcript.insert(0, serde_json::from_value(json!({
            "id":2,"messages":[{"role":"assistant","visibleInTranscript":true,"content":message}]
        })).unwrap());
        assert_eq!(render(&view).0, live);
        view.transcript.remove(0);
    }
}

#[test]
fn narrow_header_keeps_actions_visible_and_opens_pending_inputs_on_click() {
    let view: View = serde_json::from_value(json!({
        "conversation":{"id":uuid::Uuid::new_v4(),"title":"Monthly report","detail":"","status":"running"},
        "usage":{
            "total":{"input":10000,"output":2000,"cacheRead":300,"cacheWrite":45,"totalTokens":12345,"cost":0.013211},
            "models":[{"name":"provider/model","totalTokens":12000,"cost":0.013}],
            "tools":[{"name":"search","totalTokens":345,"cost":0.000211}]
        },
        "transcript":[],"modelConfigured":true,"pendingInputs":["Check currency","Order by date"],
        "progress":{"compacting":true,"partial":""}
    })).unwrap();
    let ctx = egui::Context::default();
    theme::style(&ctx);
    let frame = |events| {
        chat_frame(&ctx, &view, vec2(460., 394.), events)
            .shapes
            .into_iter()
            .filter_map(|s| match s.shape {
                egui::Shape::Text(t) => {
                    Some((t.galley.text().to_owned(), t.visual_bounding_rect()))
                }
                _ => None,
            })
            .collect::<std::collections::HashMap<_, _>>()
    };
    frame(vec![]);
    let header = frame(vec![]);
    let link = header["未処理 2 件"];
    let usage = header["12,345 トークン  ·  $0.0132"];
    assert!(header["Monthly report"].right() < usage.left());
    assert!(usage.right() < 460. - theme::CONTROL);
    assert!(header["Monthly report"].bottom() < link.top());
    assert!(header["履歴を要約中"].right() < link.left());
    assert!(header["追加の指示を入力"].bottom() < 394.);
    assert!(!header.contains_key("Check currency"));
    let click = |pos| {
        let button = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        frame(vec![egui::Event::PointerMoved(pos), button(true)]);
        frame(vec![button(false)]);
        frame(vec![])
    };
    let open = click(link.center());
    assert!(open["Check currency"].bottom() < open["Order by date"].top());
    let details = click(usage.center());
    for label in [
        "合計トークン",
        "$0.013211",
        "10,000",
        "2,000",
        "300",
        "45",
        "provider/model",
        "search",
        "料金（USD）",
    ] {
        assert!(details.contains_key(label), "{label}");
    }
    assert!(!details.contains_key("Check currency"));
}
