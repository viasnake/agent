use crate::api::{Client, View};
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
    closed: bool,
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
                    let Some(view) = snapshot(&mut reader, id)? else {
                        continue;
                    };
                    let active = view.conversation.status.active();
                    let Some(slot) = slot.upgrade() else { break };
                    slot.lock().unwrap().latest = Some(view);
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
        Self(Arc::new(Mutex::new(Buffer { latest, closed })))
    }

    pub fn poll(&self) -> (Option<Box<View>>, bool) {
        let mut slot = self.0.lock().unwrap();
        (slot.latest.take(), slot.closed)
    }
}

// The service emits one JSON data line per snapshot and comment-only heartbeats.
fn snapshot(reader: &mut impl BufRead, id: Uuid) -> Result<Option<Box<View>>> {
    let mut frame = reader.take((16 << 20) + 128);
    let mut line = String::new();
    let mut event = false;
    let mut view = None;
    loop {
        line.clear();
        frame.read_line(&mut line)?;
        ensure!(line.ends_with('\n'), "truncated or oversized event");
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            return Ok(view);
        }
        if let Some(name) = line.strip_prefix("event:") {
            event = name.trim() == "snapshot";
        } else if event && let Some(data) = line.strip_prefix("data:") {
            let next: Box<View> = serde_json::from_str(data)?;
            ensure!(
                next.conversation.id == id && view.is_none(),
                "invalid snapshot"
            );
            view = Some(next);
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
        assert!(snapshot(&mut stream, id).unwrap().is_none());
        let view = snapshot(&mut stream, id).unwrap().unwrap();
        assert_eq!(view.progress.partial, "生成中");
        assert_eq!(view.usage.total.total_tokens, 1234);
        assert!(snapshot(&mut body.as_bytes(), Uuid::new_v4()).is_err());
        assert!(snapshot(&mut &body.as_bytes()[..body.len() - 2], id).is_err());
    }
}
