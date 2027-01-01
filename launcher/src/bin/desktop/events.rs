use crate::api::{Client, Progress, View};
use anyhow::{Result, ensure};
use eframe::egui::Context;
use std::{
    io::{BufRead, Read},
    sync::{Arc, Mutex},
    thread,
};
use uuid::Uuid;

// Snapshots supersede each other. Never queue a growing history of partial replies.
#[derive(Default)]
struct Buffer {
    latest: Option<Box<View>>,
    progress: Option<Progress>,
    closed: bool,
}

enum Event {
    Snapshot(Box<View>),
    Progress(Progress),
}

impl Buffer {
    fn receive(&mut self, update: Event) -> bool {
        match update {
            Event::Snapshot(view) => {
                let active = view.conversation.status.active();
                self.latest = Some(view);
                self.progress = None;
                active
            }
            Event::Progress(progress) => {
                self.progress = Some(progress);
                true
            }
        }
    }
}

pub(super) struct Events(Arc<Mutex<Buffer>>);

impl Events {
    pub fn start(ctx: &Context, client: Client, id: Uuid) -> Self {
        let state = Self(Arc::default());
        let slot = Arc::downgrade(&state.0);
        let ctx = ctx.clone();
        thread::spawn(move || {
            let _ = client.events(id).and_then(|mut reader| {
                while slot.strong_count() != 0 {
                    let Some(update) = read_event(&mut reader, id)? else {
                        continue;
                    };
                    let Some(slot) = slot.upgrade() else { break };
                    let active = slot.lock().unwrap().receive(update);
                    ctx.request_repaint();
                    if !active {
                        break;
                    }
                }
                Ok(())
            });
            if let Some(slot) = slot.upgrade() {
                slot.lock().unwrap().closed = true;
                ctx.request_repaint();
            }
        });
        state
    }

    #[cfg(test)]
    pub fn buffered(latest: Option<Box<View>>, closed: bool) -> Self {
        Self(Arc::new(Mutex::new(Buffer {
            latest,
            closed,
            progress: None,
        })))
    }

    pub fn poll(&self) -> (Option<Box<View>>, Option<Progress>, bool) {
        let mut slot = self.0.lock().unwrap();
        (slot.latest.take(), slot.progress.take(), slot.closed)
    }
}

// The service emits one JSON data line per event and comment-only heartbeats.
fn read_event(reader: &mut impl BufRead, id: Uuid) -> Result<Option<Event>> {
    let mut frame = reader.take((16 << 20) + 128);
    let mut line = String::new();
    let mut event = String::new();
    let mut update = None;
    loop {
        line.clear();
        frame.read_line(&mut line)?;
        ensure!(line.ends_with('\n'), "truncated or oversized event");
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return Ok(update);
        }
        if let Some(name) = line.strip_prefix("event:") {
            event = name.trim().to_owned();
        } else if let Some(data) = line.strip_prefix("data:") {
            ensure!(update.is_none(), "duplicate event data");
            update = match event.as_str() {
                "snapshot" => {
                    let view: Box<View> = serde_json::from_str(data)?;
                    ensure!(view.conversation.id == id, "invalid snapshot");
                    Some(Event::Snapshot(view))
                }
                "progress" => {
                    #[derive(serde::Deserialize)]
                    struct Update {
                        id: Uuid,
                        #[serde(flatten)]
                        progress: Progress,
                    }
                    let update: Update = serde_json::from_str(data)?;
                    ensure!(update.id == id, "invalid progress");
                    Some(Event::Progress(update.progress))
                }
                _ => None,
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshots_are_scoped_and_only_complete_events_are_visible() {
        let id = Uuid::new_v4();
        let data = serde_json::json!({"conversation":{"id":id,"status":"running","title":"Test","detail":""},
            "usage":crate::api::test_usage(1234),
            "transcript":[],"modelConfigured":true,"progress":{"compacting":false,"partial":"生成中"},"pendingInputs":[]});
        let body = format!("event: snapshot\r\ndata: {data}\r\n\r\n");
        let wire = format!(": keep-alive\n\n{body}");
        let mut stream = wire.as_bytes();
        assert!(read_event(&mut stream, id).unwrap().is_none());
        let Some(Event::Snapshot(view)) = read_event(&mut stream, id).unwrap() else {
            panic!("missing initial snapshot")
        };
        assert_eq!(view.progress.partial, "生成中");
        assert_eq!(view.usage.total.total_tokens, 1234);
        assert!(read_event(&mut body.as_bytes(), Uuid::new_v4()).is_err());
        assert!(read_event(&mut &body.as_bytes()[..body.len() - 2], id).is_err());
    }

    #[test]
    fn progress_is_session_scoped_and_superseded_by_the_final_snapshot() {
        let id = Uuid::new_v4();
        let data = serde_json::json!({"id":id,"compacting":false,"partial":"追加の本文"});
        let wire = format!("event: progress\ndata: {data}\n\n");
        assert!(read_event(&mut wire.as_bytes(), Uuid::new_v4()).is_err());
        let mut buffer = Buffer::default();
        assert!(buffer.receive(read_event(&mut wire.as_bytes(), id).unwrap().unwrap()));
        assert_eq!(buffer.progress.as_ref().unwrap().partial, "追加の本文");
        let data = serde_json::json!({"id":id,"compacting":false,"partial":"","note":"添付を確認します。",
            "tools":[{"callId":"a","name":"read","status":"preparing"}]});
        let wire = format!("event: progress\ndata: {data}\n\n");
        assert!(buffer.receive(read_event(&mut wire.as_bytes(), id).unwrap().unwrap()));
        let progress = buffer.progress.as_ref().unwrap();
        assert_eq!(progress.note.as_deref(), Some("添付を確認します。"));
        assert_eq!(progress.tools[0].status, "preparing");
        assert!(progress.partial.is_empty());
        let final_view = serde_json::from_value(serde_json::json!({
            "conversation":{"id":id,"status":"idle","title":"Done","detail":""},
            "usage":crate::api::test_usage(40),
            "transcript":[],"modelConfigured":true,
            "progress":{"compacting":false,"partial":""},"pendingInputs":[]
        }))
        .unwrap();
        assert!(!buffer.receive(Event::Snapshot(final_view)));
        assert!(buffer.progress.is_none());
        assert_eq!(buffer.latest.unwrap().usage.total.total_tokens, 40);
    }

    #[test]
    #[ignore = "npm run test:desktop builds the service fixture first"]
    fn desktop_contract() {
        let output = std::process::Command::new("node")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/.."))
            .arg(".test-dist/tests/fixtures/desktop.js")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = std::str::from_utf8(&output.stdout).unwrap();
        let (id, wire) = stdout.split_once('\n').unwrap();
        let id = id.parse().unwrap();
        let (wire, decisions) = wire.trim_end().rsplit_once('\n').unwrap();
        let (wire, body) = wire.rsplit_once('\n').unwrap();
        let (events, record) = wire.split_at(wire.rfind('\n').unwrap() + 1);
        let detail: crate::api::ActivityDetail = serde_json::from_str(record).unwrap();
        assert_eq!(detail.session_id, id);
        assert_eq!(
            detail.command.as_deref(),
            Some("printf 'example %s\\n' result; exit 7")
        );
        assert!(detail.output.as_deref().unwrap().contains("example result"));
        let mut stream = events.as_bytes();
        let mut streamed = false;
        let mut running_read = false;
        let mut saw_note = false;
        let mut buffer = Buffer::default();
        while !stream.is_empty() {
            if let Some(event) = read_event(&mut stream, id).unwrap() {
                let progress = match &event {
                    Event::Progress(update) => {
                        streamed |= update.generating && !update.partial.is_empty();
                        update
                    }
                    Event::Snapshot(view) => {
                        saw_note |= view.conversation.status.active()
                            && view
                                .transcript
                                .iter()
                                .flat_map(|entry| &entry.messages)
                                .any(|msg| {
                                    !msg.visible_in_transcript
                                        && msg.content == "添付を確認します。"
                                        && msg.tool_calls.iter().any(|t| {
                                            t.name == "read"
                                                && t.target.as_deref()
                                                    == Some("attachments/selected.csv")
                                        })
                                });
                        &view.progress
                    }
                };
                running_read |= progress
                    .tools
                    .iter()
                    .any(|t| t.name == "read" && t.status == "running");
                buffer.receive(event);
            }
        }
        assert!(streamed && running_read && saw_note);
        let http = serde_json::from_str::<View>(body).unwrap();
        let expected = format!("{}🙂{}", "a".repeat(1999), "x".repeat(15999));
        for view in [&http, buffer.latest.as_deref().unwrap()] {
            assert_eq!(view.conversation.id, id);
            assert!(!view.conversation.status.active());
            assert_eq!(view.conversation.title, "選択したファイルを確認");
            assert!(view.conversation.activity_at > 0);
            assert!(view.progress.tools.is_empty());
            assert!(
                view.conversation
                    .skill_notice
                    .as_ref()
                    .unwrap()
                    .contains("desktop-test")
            );
            let command = view
                .transcript
                .iter()
                .find(|e| e.id == detail.key.entry)
                .unwrap();
            let call = command
                .messages
                .iter()
                .flat_map(|m| &m.tool_calls)
                .find(|t| t.detail == Some(detail.key.call))
                .unwrap();
            assert_eq!(call.name, "bash");
            let result = view
                .transcript
                .iter()
                .find(|e| Some(e.id) == detail.key.result)
                .unwrap();
            assert!(result.messages.iter().any(|m| m.is_error
                && m.content.is_empty()
                && m.tool_call_id.as_ref() == Some(&call.id)));
            let messages = view
                .transcript
                .iter()
                .flat_map(|e| &e.messages)
                .filter(|msg| msg.visible_in_transcript)
                .collect::<Vec<_>>();
            assert!(
                messages
                    .iter()
                    .any(|msg| msg.role == "user" && msg.content.contains("selected.csv"))
            );
            assert!(
                messages
                    .iter()
                    .any(|msg| msg.role == "assistant" && msg.content == expected)
            );
        }
        let (wire, asked, finished): (String, View, View) =
            serde_json::from_str(decisions).unwrap();
        let Some(Event::Snapshot(snapshot)) = read_event(&mut wire.as_bytes(), id).unwrap() else {
            panic!("expected a pending question")
        };
        let entry = asked.question().unwrap().entry_id;
        for view in [&asked, &*snapshot] {
            let q = view.question().unwrap();
            assert_eq!(q.entry_id, entry);
            assert_eq!(q.options, ["ここで読む", "絞り込む"]);
            assert_eq!(
                q.option_details[1].as_deref(),
                Some("列にフィルターを付けます。")
            );
            assert!(q.option_info[0].is_none());
            let info = q.option_info[1].as_ref().unwrap();
            assert_eq!(info.name, "Excel");
            assert_eq!(info.detail.as_deref(), Some(".xlsx"));
            let rec = q.recommendation.as_ref().unwrap();
            assert_eq!(rec.index, 1);
            assert_eq!(rec.reason, "項目ごとの比較を希望されています。");
        }
        assert!(finished.question().is_none());
        let mut messages = finished.transcript.iter().flat_map(|e| &e.messages);
        for answer in ["選択：絞り込む", "回答：両方"] {
            assert!(
                messages
                    .clone()
                    .any(|m| m.role == "user" && m.content == answer)
            );
        }
        assert!(messages.any(|m| {
            m.content.is_empty()
                && m.question
                    .as_ref()
                    .is_some_and(|q| q.entry_id == entry && q.question == "結果をどう使いますか？")
        }));
    }
}
