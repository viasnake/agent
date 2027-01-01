//! Paginate by Pi cursor, but anchor by rendered row, not total document height:
//! the reply at the other end of the scroll area can grow in the same frame.
use super::{
    activity::{self, Row},
    reply, user_message,
};
use crate::{
    api::{Operation, Page, View},
    document::Renderer,
    theme,
};
use eframe::egui::{self, Id, RichText, ScrollArea, Ui, vec2};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(crate) struct Reader {
    pub loading: bool,
    pub details: activity::Details,
    error: Option<(String, String)>,
    anchor: Option<(Id, f32)>,
    question: Option<u64>,
    prepended: bool,
    layout: (f32, f32, bool),
    heights: HashMap<Id, f32>,
}

impl Reader {
    pub fn finish(&mut self, view: &mut View, cursor: String, page: Result<Page, String>) {
        self.loading = false;
        if view.cursor.as_ref() != Some(&cursor) {
            return;
        }
        let page = page.and_then(|page| {
            // Do not spin on an empty/repeated cursor or splice overlapping records.
            let mut previous = view.transcript.last().map(|entry| entry.id);
            if page.cursor.as_ref() == Some(&cursor)
                || (page.transcript.is_empty() && page.cursor.is_some())
                || page
                    .transcript
                    .iter()
                    .any(|e| previous.replace(e.id).is_some_and(|id| id <= e.id))
            {
                return Err("履歴の続きが一致しません。".to_owned());
            }
            Ok(page)
        });
        match page {
            Ok(page) => {
                view.transcript.extend(page.transcript);
                view.cursor = page.cursor;
                self.prepended = true;
                self.error = None;
            }
            Err(error) => self.error = Some((cursor, error)),
        }
    }

    // A long new question should open at its heading, unless the user is reading history.
    pub(super) fn follow_question(&mut self, view: &View) -> bool {
        let next = view.question().map(|q| q.entry_id);
        let follow = self.question != next && self.anchor.is_none() && !self.prepended;
        self.question = next;
        follow
    }

    pub(super) fn show(
        &mut self,
        ui: &mut Ui,
        view: &View,
        markdown: &mut Renderer<'_>,
        compact: bool,
        can_load: bool,
        tail: impl FnOnce(&mut Ui, &mut Renderer<'_>),
    ) -> Option<Operation> {
        let mut request = None;
        let mut expanded = HashSet::new();
        let mut anchor = None;
        let mut adjusted = false;
        let error = self
            .error
            .as_ref()
            .filter(|(at, _)| view.cursor.as_ref() == Some(at));
        let gutter = (ui.available_width() * 0.02).round().clamp(8., 20.) as i8;
        let scroll = ScrollArea::vertical()
            .id_salt(("history", view.conversation.id))
            .content_margin(egui::Margin::symmetric(gutter, 0))
            .stick_to_bottom(true)
            .animated(false)
            .auto_shrink([false, false])
            .show_viewport(ui, |ui, viewport| {
                let origin = ui.next_widget_position().y;
                if let Some(cursor) = &view.cursor {
                    ui.allocate_ui(vec2(ui.available_width(), 22.), |ui| {
                        ui.horizontal(|ui| {
                            if self.loading {
                                ui.spinner();
                                ui.weak("以前のメッセージを読み込んでいます…");
                            } else if let Some((_, message)) = error {
                                if ui
                                    .add_enabled(can_load, egui::Link::new("再試行"))
                                    .clicked()
                                {
                                    request = Some(Operation::Older(cursor.clone()));
                                }
                                ui.add(
                                    egui::Label::new(
                                        RichText::new("履歴を取得できませんでした")
                                            .color(ui.visuals().error_fg_color)
                                            .size(theme::SMALL),
                                    )
                                    .truncate(),
                                )
                                .on_hover_text(message);
                            }
                        });
                    });
                }
                let layout = (ui.available_width(), ui.ctx().pixels_per_point(), compact);
                if self.layout != layout {
                    self.layout = layout;
                    self.heights.clear();
                }
                let mut adjustment = 0.;
                for row in activity::rows(view) {
                    let key = match &row {
                        Row::Message(id, index, _) => Id::unique(("message", id, index)),
                        Row::Note(id, index, _) => Id::unique(("note", id, index)),
                        Row::Question(q) => Id::unique(("question", q.entry_id)),
                        Row::Group(steps) => steps.last().unwrap().row_id(),
                    };
                    // The newest step stays put when a group gains older members.
                    let anchor_key = match &row {
                        Row::Group(steps) => steps[0].row_id(),
                        _ => key,
                    };
                    let y = ui.next_widget_position().y - origin;
                    if self.prepended
                        && let Some((old, at)) = self.anchor
                        && old == anchor_key
                    {
                        adjustment = at - y;
                    }
                    // Immutable text outside the viewport only needs its measured height.
                    // Revisit image and activity rows: they can change after a network read.
                    let cache = match &row {
                        Row::Message(_, _, msg) => {
                            msg.images.is_empty() && !msg.content.contains("![")
                        }
                        Row::Note(..) => true,
                        Row::Group(..) | Row::Question(..) => false,
                    };
                    if cache
                        && let Some(&h) = self.heights.get(&key)
                        && (y + h < viewport.top() - 100. || y > viewport.bottom() + 100.)
                    {
                        ui.add_space(h);
                        continue;
                    }
                    ui.push_id(key, |ui| match row {
                        Row::Note(_, _, text) => activity::note(ui, text),
                        Row::Question(q) => super::choices::history(ui, q, markdown),
                        Row::Group(steps) => {
                            let op = activity::group(ui, &steps, &self.details, &mut expanded);
                            if request.is_none() {
                                request = op;
                            }
                        }
                        Row::Message(id, _, msg) => {
                            let user = msg.role == "user";
                            let has_text = !msg.content.trim().is_empty();
                            let images = |ui: &mut Ui, markdown: &mut Renderer<'_>| {
                                for image in msg.images.iter().take(8) {
                                    markdown.images.message(ui, id, &image.url, user);
                                }
                            };
                            if user {
                                if has_text {
                                    user_message(ui, &msg.content, compact);
                                }
                                images(ui, markdown);
                            } else if has_text || !msg.images.is_empty() {
                                reply(ui, compact, |ui| {
                                    if has_text {
                                        markdown.show(ui, &msg.content);
                                    }
                                    images(ui, markdown);
                                });
                            }
                        }
                    });
                    let end = ui.next_widget_position().y - origin;
                    if cache {
                        self.heights.insert(key, end - y);
                    }
                    if anchor.is_none() && end > viewport.top() {
                        anchor = Some((anchor_key, y));
                    }
                }
                tail(ui, markdown);
                if adjustment.abs() > 0.5 {
                    ui.scroll_with_delta(vec2(0., adjustment));
                    ui.ctx()
                        .request_discard("Preserve the reading position after a prepend");
                    adjusted = true;
                }
            });
        // Forget the record when its card closes, including previous live snapshots.
        self.details.retain(|key, _| expanded.contains(key));
        self.prepended = false;
        let offset = scroll.state.clamped_offset().y;
        let height = scroll.inner_rect.height();
        self.anchor = if offset + height < scroll.content_size.y - 0.5 {
            anchor
        } else {
            None
        };
        if !can_load || self.loading || adjusted {
            return None;
        }
        // Use the *settled* offset: an initial sticky-bottom frame starts at y=0.
        // Short and metadata-only pages keep filling until the reader can scroll.
        if request.is_none() && error.is_none() && offset <= (height * 0.75).clamp(160., 540.) {
            request = view.cursor.clone().map(Operation::Older);
        }
        request
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Entry;
    use egui::{Context, Event, Rect};
    use serde_json::json;

    fn record(id: u64) -> Entry {
        serde_json::from_value(json!({"id":id,"messages":[{"role":"assistant","visibleInTranscript":true,"content":format!("Line {id}")}]})).unwrap()
    }

    fn sample() -> View {
        serde_json::from_value(json!({
            "conversation":{"id":uuid::Uuid::new_v4(),"title":"Reader","detail":"","status":"running"},
            "usage":crate::api::test_usage(0),"transcript":[],"cursor":"earlier","modelConfigured":true,
            "pendingInputs":[],"progress":{"compacting":false,"partial":""}
        })).unwrap()
    }

    fn frame(
        ctx: &Context,
        reader: &mut Reader,
        view: &View,
        events: Vec<Event>,
    ) -> (Option<Operation>, HashMap<String, Rect>) {
        let mut op = None;
        let mut images = Default::default();
        let mut output = ctx.run_ui(
            egui::RawInput {
                screen_rect: Some(Rect::from_min_size(egui::Pos2::ZERO, vec2(540., 340.))),
                events,
                ..Default::default()
            },
            |ui| {
                let mut markdown = Renderer::new(ui, &mut images, false);
                op = reader.show(ui, view, &mut markdown, false, true, |_, _| {});
            },
        );
        output.textures_delta.clear();
        let positions = output
            .shapes
            .into_iter()
            .filter_map(|s| match s.shape {
                egui::Shape::Text(t) => {
                    Some((t.galley.text().to_owned(), t.visual_bounding_rect()))
                }
                _ => None,
            })
            .collect();
        (op, positions)
    }

    fn wheel(y: f32) -> Vec<Event> {
        vec![
            Event::PointerMoved(egui::pos2(210., 120.)),
            Event::MouseWheel {
                unit: egui::MouseWheelUnit::Point,
                delta: vec2(0., y),
                phase: if y == 0. {
                    egui::TouchPhase::End
                } else {
                    egui::TouchPhase::Move
                },
                source: egui::MouseWheelSource::Trackpad,
                modifiers: egui::Modifiers::NONE,
            },
        ]
    }

    #[test]
    fn wheel_prefetch_preserves_the_read_row_while_the_tail_grows() {
        let ctx = Context::default();
        let mut view = sample();
        view.transcript = (41..=80).rev().map(record).collect();
        let mut reader = Reader::default();
        for _ in 0..3 {
            assert!(frame(&ctx, &mut reader, &view, vec![]).0.is_none());
        }
        let (_, tail) = frame(&ctx, &mut reader, &view, vec![]);
        assert!(tail.contains_key("Line 80"));
        let mut requested = false;
        for _ in 0..60 {
            if let Some(Operation::Older(cursor)) = frame(&ctx, &mut reader, &view, wheel(40.)).0 {
                assert_eq!(cursor, "earlier");
                requested = true;
                break;
            }
        }
        assert!(requested);
        reader.loading = true;
        // End the trackpad gesture before comparing the same screen coordinates.
        assert!(frame(&ctx, &mut reader, &view, wheel(0.)).0.is_none());
        for _ in 0..4 {
            assert!(frame(&ctx, &mut reader, &view, vec![]).0.is_none());
        }
        let (_, before) = frame(&ctx, &mut reader, &view, vec![]);
        let (line, rect) = before
            .iter()
            .find(|(s, r)| s.starts_with("Line ") && (30.0..300.0).contains(&r.top()))
            .unwrap();
        let (_, settled) = frame(&ctx, &mut reader, &view, vec![]);
        assert_eq!(*rect, settled[line]);
        view.transcript.insert(0, record(81));
        reader.finish(
            &mut view,
            "earlier".into(),
            Ok(Page {
                transcript: (1..=40).rev().map(record).collect(),
                cursor: None,
            }),
        );
        for _ in 0..3 {
            let (op, after) = frame(&ctx, &mut reader, &view, vec![]);
            assert!(op.is_none());
            assert!(
                (after[line].top() - rect.top()).abs() < 1.,
                "{line}: {rect:?} -> {:?}",
                after[line]
            );
        }
        for _ in 0..40 {
            assert!(frame(&ctx, &mut reader, &view, wheel(75.)).0.is_none());
        }
        assert!(
            frame(&ctx, &mut reader, &view, vec![])
                .1
                .contains_key("Line 1")
        );
    }

    #[test]
    fn short_pages_fill_the_viewport_but_errors_and_nonadvancing_pages_do_not_loop() {
        let ctx = Context::default();
        let mut view = sample();
        let mut reader = Reader::default();
        assert!(matches!(
            frame(&ctx, &mut reader, &view, vec![]).0,
            Some(Operation::Older(_))
        ));
        reader.finish(&mut view, "earlier".into(), Err("offline".to_owned()));
        for _ in 0..3 {
            let (op, positions) = frame(&ctx, &mut reader, &view, vec![]);
            assert!(op.is_none());
            assert!(positions.contains_key("再試行"));
        }
        reader.finish(
            &mut view,
            "earlier".into(),
            Ok(Page {
                transcript: vec![record(9)],
                cursor: Some("earlier".into()),
            }),
        );
        assert!(frame(&ctx, &mut reader, &view, vec![]).0.is_none());
        assert!(view.transcript.is_empty());
    }

    #[test]
    fn expanding_a_command_only_displays_the_requested_record() {
        let ctx = Context::default();
        let mut view = sample();
        view.cursor = None;
        view.transcript = serde_json::from_value(json!([
            {"id":8,"messages":[{"role":"toolResult","visibleInTranscript":false,"content":"not public","toolCallId":"cmd","isError":true}]},
            {"id":7,"messages":[{"role":"assistant","visibleInTranscript":false,"content":"","reasoning":"not public","toolCalls":[{"id":"cmd","detail":1,"name":"bash","target":"git status","argsText":"not public"}]}]}
        ])).unwrap();
        let result = view.transcript.remove(0);
        view.progress.tools =
            serde_json::from_value(json!([{"callId":"cmd","name":"bash","status":"running"}]))
                .unwrap();
        let mut reader = Reader::default();
        let (op, closed) = frame(&ctx, &mut reader, &view, vec![]);
        assert!(op.is_none() && !closed.contains_key("not public"));
        let pos = closed
            .iter()
            .find(|(s, _)| s.contains("git status"))
            .unwrap()
            .1
            .center();
        let click = |pressed| Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        frame(
            &ctx,
            &mut reader,
            &view,
            vec![Event::PointerMoved(pos), click(true)],
        );
        let mut op = frame(&ctx, &mut reader, &view, vec![click(false)]).0;
        for _ in 0..30 {
            if op.is_some() {
                break;
            }
            op = frame(&ctx, &mut reader, &view, vec![]).0;
        }
        let Some(Operation::Inspect(key)) = op else {
            panic!("expected one request");
        };
        assert_eq!((key.entry, key.call, key.result), (7, 1, None));
        let command = "git -C app status -sb";
        reader.details.insert(
            key,
            Ok(serde_json::from_value(
                json!({"sessionId":view.conversation.id, "entry":7, "call":1, "command":command}),
            )
            .unwrap()),
        );
        for _ in 0..15 {
            assert!(frame(&ctx, &mut reader, &view, vec![]).0.is_none());
        }
        let (_, running) = frame(&ctx, &mut reader, &view, vec![]);
        assert!(running.contains_key(command));
        view.transcript.insert(0, result);
        view.progress.tools.clear();
        view.transcript.insert(0, record(9));
        let (op, waiting) = frame(&ctx, &mut reader, &view, vec![]);
        assert!(waiting.contains_key(command));
        let Some(Operation::Inspect(key)) = op else {
            panic!("missing follow-up read")
        };
        assert_eq!((key.entry, key.call, key.result), (7, 1, Some(8)));
        let detail = json!({"sessionId":view.conversation.id,"entry":7,"call":1,"result":8,"command":command,"output":"fatal: example","durationMs":51});
        reader
            .details
            .insert(key, Ok(serde_json::from_value(detail).unwrap()));
        let mut labels = HashMap::new();
        for _ in 0..20 {
            let (op, text) = frame(&ctx, &mut reader, &view, vec![]);
            assert!(op.is_none());
            labels = text;
        }
        assert!(labels.contains_key("git -C app status -sb"));
        assert!(labels.contains_key("fatal: example"));
        assert!(!labels.contains_key("not public"));
        assert_eq!(reader.details.len(), 1);
        frame(
            &ctx,
            &mut reader,
            &view,
            vec![Event::PointerMoved(pos), click(true)],
        );
        frame(&ctx, &mut reader, &view, vec![click(false)]);
        for _ in 0..20 {
            frame(&ctx, &mut reader, &view, vec![]);
        }
        assert!(reader.details.is_empty());
    }
}
