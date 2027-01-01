//! A row is a single radio target. The recommendation is information, not a selection.
use crate::{
    api::{OptionInfo, Question},
    document::Renderer,
    theme,
};
use eframe::egui::{self, Align, Frame, Label, Layout, Margin, RichText, Sense, Ui, vec2};

pub(super) fn show(
    ui: &mut Ui,
    q: &Question,
    markdown: &mut Renderer<'_>,
    selection: &mut Option<usize>,
    enabled: bool,
) -> egui::Response {
    let compact = ui.available_width() < 570.;
    super::message_frame(compact)
        .inner_margin(if compact {
            Margin::symmetric(14, 8)
        } else {
            Margin::symmetric(20, 10)
        })
        .fill(theme::REPLY)
        .stroke(ui.visuals().window_stroke)
        .show(ui, |ui| {
            ui.set_width(ui.available_width().min(880.));
            ui.add_space(6.);
            ui.horizontal_top(|ui| {
                let width = ui.available_width();
                ui.vertical(|ui| {
                    ui.set_width(if compact { width } else { width - 86. });
                    ui.add(Label::new(theme::heading(ui, &q.question, theme::TITLE)).wrap());
                });
                if !compact {
                    ui.with_layout(Layout::top_down(Align::Max), |ui| {
                        ui.add_space(3.);
                        ui.label(
                            RichText::new("1 つ選択")
                                .size(theme::SMALL)
                                .color(theme::MUTED),
                        );
                    });
                }
            });
            if let Some(index) = list(ui, q, markdown, *selection, Some(enabled)) {
                *selection = Some(index);
                ui.request_repaint();
            }
        })
        .response
}

pub(super) fn history(ui: &mut Ui, q: &Question, markdown: &mut Renderer<'_>) {
    egui::CollapsingHeader::new(&q.question)
        .id_salt(("past-question", q.entry_id))
        .show(ui, |ui| {
            ui.set_width(ui.available_width().min(880.));
            list(ui, q, markdown, None, None);
        });
}

fn list(
    ui: &mut Ui,
    q: &Question,
    markdown: &mut Renderer<'_>,
    selected: Option<usize>,
    enabled: Option<bool>,
) -> Option<usize> {
    if let Some(context) = &q.context {
        markdown.show(ui, context);
    }
    let width = ui.available_width();
    let compact = width < 540.;
    // Reserve the same column for every row, including those without metadata.
    let column = if !compact && q.option_info.iter().any(Option::is_some) {
        (width * 0.23).min(180.)
    } else {
        0.
    };
    ui.spacing_mut().item_spacing.y = 0.;
    let mut clicked = None;
    for (i, goal) in q.options.iter().enumerate() {
        let item = Candidate {
            goal,
            effect: q.option_details.get(i).and_then(Option::as_deref),
            info: q.option_info.get(i).and_then(Option::as_ref),
            reason: q
                .recommendation
                .as_ref()
                .filter(|r| r.index == i && !r.reason.trim().is_empty())
                .map(|r| r.reason.as_str()),
        };
        let active = selected == Some(i);
        let bg = ui.painter().add(egui::Shape::Noop);
        let row = Frame::NONE
            .inner_margin(Margin {
                left: if enabled.is_some() { 36 } else { 8 },
                right: 8,
                top: 11,
                bottom: 11,
            })
            .show(ui, |ui| item.contents(ui, compact, column))
            .response
            .rect;
        ui.painter()
            .hline(row.x_range(), row.top(), ui.visuals().window_stroke);
        let Some(enabled) = enabled else { continue };
        let response = ui.interact(
            row,
            ui.make_persistent_id(("option", q.entry_id, i)),
            if enabled {
                Sense::click()
            } else {
                Sense::hover()
            },
        );
        response.widget_info(|| {
            egui::WidgetInfo::selected(egui::Role::RadioButton, enabled, active, item.caption())
        });
        if response.clicked() && enabled {
            clicked = Some(i);
        }
        let hover = enabled && response.hovered();
        if active || hover {
            ui.painter().set(
                bg,
                egui::Shape::rect_filled(
                    row.shrink(1.),
                    8,
                    if active { theme::REQUEST } else { theme::HOVER },
                ),
            );
        }
        let center = egui::pos2(
            row.left() + 14.,
            if compact {
                row.top() + 21.
            } else {
                row.center().y
            },
        );
        let color = if active || hover {
            theme::BLUE
        } else {
            theme::MUTED
        };
        ui.painter().circle_stroke(center, 8., (1.5, color));
        if active {
            ui.painter().circle_filled(center, 4., color);
        }
        theme::focus_ring(ui, &response);
    }
    clicked
}

struct Candidate<'a> {
    goal: &'a str,
    effect: Option<&'a str>,
    info: Option<&'a OptionInfo>,
    reason: Option<&'a str>,
}

impl Candidate<'_> {
    fn caption(&self) -> String {
        [
            Some(self.goal),
            self.effect,
            self.info.map(|info| info.name.as_str()),
            self.info.and_then(|info| info.detail.as_deref()),
            self.reason.map(|_| "おすすめ"),
            self.reason,
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("、")
    }

    fn contents(&self, ui: &mut Ui, compact: bool, column: f32) {
        let label = |text: RichText| Label::new(text).wrap().selectable(false);
        let size = theme::message_size(compact);
        ui.spacing_mut().item_spacing = vec2(10., 4.);
        ui.spacing_mut().interact_size.y = 20.;
        ui.set_width(ui.available_width());
        ui.horizontal_top(|ui| {
            let body = (ui.available_width() - column).max(1.);
            ui.vertical(|ui| {
                ui.set_width(body);
                ui.horizontal_wrapped(|ui| {
                    ui.add(label(theme::heading(ui, self.goal, size + 1.)));
                    if self.reason.is_some() {
                        Frame::NONE
                            .corner_radius(10)
                            .fill(theme::SUGGESTION)
                            .inner_margin(Margin::symmetric(9, 2))
                            .show(ui, |ui| {
                                ui.add(label(
                                    RichText::new("おすすめ")
                                        .size(theme::SMALL)
                                        .color(theme::GREEN),
                                ));
                            });
                    }
                });
                if let Some(text) = self.effect {
                    ui.add(label(RichText::new(text).size(size).color(theme::TEXT)));
                }
                if compact && let Some(info) = self.info {
                    let text = match &info.detail {
                        Some(detail) => format!("{}  {detail}", info.name),
                        None => info.name.clone(),
                    };
                    ui.add(label(
                        RichText::new(text).size(theme::SMALL).color(theme::MUTED),
                    ));
                }
                if let Some(text) = self.reason {
                    ui.add(label(
                        RichText::new(format!("理由：{text}"))
                            .size(theme::UI)
                            .color(theme::GREEN),
                    ));
                }
            });
            if !compact && let Some(info) = self.info {
                ui.with_layout(Layout::top_down(Align::Max), |ui| {
                    ui.add(label(
                        RichText::new(&info.name).size(size).color(theme::STRONG),
                    ));
                    if let Some(text) = &info.detail {
                        ui.add(label(
                            RichText::new(text).size(theme::UI).color(theme::MUTED),
                        ));
                    }
                });
            }
        });
    }
}

pub(super) fn selection(ui: &mut Ui, goal: &str, enabled: bool) -> bool {
    ui.set_min_height(32.);
    ui.allocate_ui_with_layout(
        vec2(ui.available_width(), 32.),
        Layout::right_to_left(Align::Min),
        |ui| {
            let custom = ui.add_enabled(enabled, egui::Link::new("自由に回答する"));
            ui.with_layout(Layout::top_down(Align::Min), |ui| {
                ui.add(
                    egui::Label::new(
                        RichText::new(format!("選択中：{goal}"))
                            .color(theme::BLUE)
                            .size(theme::BODY),
                    )
                    .wrap(),
                );
            });
            custom.clicked()
        },
    )
    .inner
}

pub(super) fn send(ui: &mut Ui, enabled: bool, tooltip: &str) -> bool {
    let color = if enabled { theme::RAIL } else { theme::TEXT };
    let arrow = egui::Atom::paint(vec2(24., 18.), move |ui, args| {
        theme::glyph(ui.painter(), theme::Icon::Send, args.rect.center(), color);
    });
    let label = theme::heading(ui, "回答を送信", theme::UI).color(color);
    let button = egui::Button::new((label, arrow))
        .min_size(vec2(122., theme::CONTROL))
        .corner_radius(18)
        .fill(if enabled { theme::BLUE } else { theme::HOVER });
    let response = ui
        .add_enabled(enabled, button)
        .on_hover_text(tooltip)
        .on_disabled_hover_text(tooltip);
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, enabled, tooltip));
    response.clicked()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::{Operation, View},
        conversation::{Input, Reader},
    };
    use egui::{Event, Pos2, Rect};
    use serde_json::json;
    use std::collections::HashMap;

    struct Form {
        ctx: egui::Context,
        view: View,
        size: egui::Vec2,
        reader: Reader,
        selection: Option<usize>,
        draft: String,
        writing: bool,
        text: HashMap<String, Rect>,
    }

    impl Form {
        fn new(width: f32) -> Self {
            let ctx = egui::Context::default();
            theme::style(&ctx);
            let q = json!({"entryId":7,"question":"How will you use the results?", "context":"82 tests",
                "options":["Filter rows","Aggregate","Read here"],
                "optionDetails":["Column filters included","Set filters on import",null],
                "optionInfo":[{"name":"Excel","detail":".xlsx"},{"name":"CSV","detail":".csv"},null],
                "recommendation":{"index":0,"reason":"You need filters"}});
            let view=serde_json::from_value(json!({
                "conversation":{"id":uuid::Uuid::new_v4(),"title":"Results","detail":"","status":"idle"},
                "usage":crate::api::test_usage(0),"question":q,"modelConfigured":true,"pendingInputs":[],
                "transcript":[{"id":7,"messages":[{"role":"toolResult","visibleInTranscript":false,"content":"","question":q,"toolCallId":"call"}]},
                {"id":6,"messages":[{"role":"assistant","visibleInTranscript":false,"content":"","toolCalls":[{"id":"call","name":"request_user_input"}]}]}],
                "progress":{"compacting":false,"partial":""}
            })).unwrap();
            Self {
                ctx,
                view,
                size: vec2(width, 800.),
                reader: Reader::default(),
                selection: None,
                draft: String::new(),
                writing: false,
                text: HashMap::new(),
            }
        }

        fn frame(&mut self, events: Vec<Event>) -> Option<Operation> {
            let input = egui::RawInput {
                screen_rect: Some(Rect::from_min_size(Pos2::ZERO, self.size)),
                events,
                ..Default::default()
            };
            let mut op = None;
            let mut frame = self.ctx.run_ui(input, |ui| {
                op = crate::conversation::show(
                    ui,
                    &self.view,
                    Input {
                        reader: &mut self.reader,
                        can_load: false,
                        draft: &mut self.draft,
                        selection: &mut self.selection,
                        attachments: &[],
                        ready: !self.writing,
                        writing: self.writing,
                        opening_editor: false,
                        picker: &mut Default::default(),
                    },
                    &mut Default::default(),
                    None,
                    |_| {},
                );
            });
            frame.textures_delta.clear();
            self.text = frame
                .shapes
                .into_iter()
                .filter_map(|s| match s.shape {
                    egui::Shape::Text(t) => {
                        Some((t.galley.text().to_owned(), t.visual_bounding_rect()))
                    }
                    _ => None,
                })
                .collect();
            op
        }

        fn draw(&mut self) {
            for _ in 0..3 {
                assert!(self.frame(vec![]).is_none());
            }
        }

        fn click(&mut self, label: &str) -> Option<Operation> {
            self.draw();
            let pos = self.text[label].center();
            let button = |pressed| Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            };
            assert!(
                self.frame(vec![Event::PointerMoved(pos), button(true)])
                    .is_none()
            );
            self.frame(vec![button(false)])
        }
    }

    #[test]
    fn compare_goals_before_selecting_with_metadata_beside_or_below_them() {
        for width in [390., 800., 1440.] {
            let mut form = Form::new(width);
            form.draw();
            let text = &form.text;
            let title = text["How will you use the results?"];
            assert!(text["82 tests"].top() - title.bottom() < 25.);
            assert!(!text.contains_key("質問を準備"));
            assert!(text["Filter rows"].bottom() < text["Column filters included"].top());
            assert!(text["おすすめ"].left() > text["Filter rows"].right());
            assert!(text["理由：You need filters"].bottom() < text["Aggregate"].top());
            assert!(text["Set filters on import"].bottom() < text["Read here"].top());
            assert!((text["Filter rows"].left() - text["Aggregate"].left()).abs() < 2.);
            if width < 500. {
                assert!(text["CSV  .csv"].top() > text["Set filters on import"].bottom());
                assert!(text["CSV  .csv"].bottom() < text["Read here"].top());
            } else {
                assert!(text["CSV"].left() > text["Aggregate"].right());
                assert!(text[".csv"].top() > text["CSV"].bottom());
                assert!((text["CSV"].right() - text["Excel"].right()).abs() < 3.);
            }
            assert!(form.selection.is_none());
            assert!(form.click("回答を送信").is_none());
        }
    }

    #[test]
    fn row_clicks_only_change_selection_and_send_uses_the_original_index() {
        let mut form = Form::new(760.);
        form.draft = "Custom".into();
        assert!(form.click("Column filters included").is_none());
        assert_eq!(form.selection, Some(0));
        assert!(form.click(".csv").is_none());
        assert_eq!(form.selection, Some(1));
        form.writing = true;
        assert!(form.click("Read here").is_none());
        assert!(form.click("回答を送信").is_none());
        assert_eq!(form.selection, Some(1));
        form.writing = false;
        let Some(Operation::Answer(choice)) = form.click("回答を送信") else {
            panic!("expected an answer")
        };
        assert_eq!(choice, json!({"entryId":7,"option":1}));
        assert_eq!(form.draft, "Custom");
    }

    #[test]
    fn switching_back_to_a_custom_answer_restores_the_draft_not_the_recommendation() {
        let mut form = Form::new(410.);
        form.draft = "  Both  ".into();
        assert!(form.click("Aggregate").is_none());
        assert!(form.click("自由に回答する").is_none());
        assert!(form.selection.is_none());
        assert_eq!(form.draft, "  Both  ");
        let Some(Operation::Answer(choice)) = form.click("回答を送信") else {
            panic!("expected a custom answer")
        };
        assert_eq!(choice, json!({"entryId":7,"answer":"Both"}));
    }

    #[test]
    fn a_question_change_between_press_and_release_never_confirms_the_new_question() {
        let mut form = Form::new(800.);
        form.draft = "Not submitted".into();
        form.draw();
        let pos = form.text["回答を送信"].center();
        let button = |pressed| Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        assert!(
            form.frame(vec![Event::PointerMoved(pos), button(true)])
                .is_none()
        );
        form.view.question.as_mut().unwrap().entry_id = 8;
        form.draft = "Different answer".into();
        assert!(form.frame(vec![button(false)]).is_none());
    }

    #[test]
    fn keyboard_shortcut_submits_only_the_focused_custom_answer() {
        let mut form = Form::new(800.);
        let enter = Event::Key {
            key: egui::Key::Enter,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers: egui::Modifiers::COMMAND,
        };
        form.draw();
        assert!(form.frame(vec![enter.clone()]).is_none());
        assert!(form.click("候補を選ぶか、ここに回答を入力").is_none());
        assert!(form.frame(vec![Event::Text("New reply".into())]).is_none());
        let Some(Operation::Answer(choice)) = form.frame(vec![enter]) else {
            panic!("expected a custom answer")
        };
        assert_eq!(choice, json!({"entryId":7,"answer":"New reply"}));
    }

    #[test]
    fn past_questions_expand_only_for_reading() {
        let mut form = Form::new(800.);
        form.view.question = None;
        form.draw();
        assert!(!form.text.contains_key("回答を送信"));
        assert!(!form.text.contains_key("Filter rows"));
        assert!(form.click("How will you use the results?").is_none());
        assert!(form.click("Filter rows").is_none());
        assert!(form.selection.is_none());
        assert!(form.text.contains_key(".xlsx"));
    }

    #[test]
    fn five_long_options_wrap_and_open_at_the_heading() {
        for width in [365., 760.] {
            let mut form = Form::new(width);
            let q = form.view.question.as_mut().unwrap();
            q.options.extend(["Fourth".to_owned(), "Fifth".to_owned()]);
            let goal = "Review all ".repeat(17);
            let effect = "Details ".repeat(49);
            q.options[0] = goal.clone();
            q.option_details[0] = Some(effect.clone());
            let name = "A".repeat(60);
            q.option_info[0].as_mut().unwrap().name = name.clone();
            form.size.y = 470.;
            form.draw();
            let text = &form.text;
            assert!(text["How will you use the results?"].top() > text["回答待ち"].bottom());
            assert!(text[&goal].bottom() < text[&effect].top());
            assert!(text[&goal].right() < width && text[&effect].right() < width);
            if width > 500. {
                assert!(text[&name].right() < width && text[&name].left() > text[&goal].right());
            }
        }
    }
}
