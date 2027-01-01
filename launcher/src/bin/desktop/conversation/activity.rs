//! Keep narration and summaries separate from explicitly expanded workspace records.
use crate::api::{
    ActivityDetail, ActivityKey, Message, Operation, Question, Status, ToolCall, View, WorkAction,
};
use crate::theme;
use eframe::egui::{self, RichText, Ui};
use std::collections::{HashMap, HashSet};

fn operation(name: &str, target: Option<&str>) -> String {
    let verb = match name {
        "read" => "読み取り",
        "write" => "書き込み",
        "edit" => "編集",
        "bash" => "コマンド",
        "bash_start" => "長時間コマンドを開始",
        "bash_status" => "コマンドの状態を確認",
        "bash_stop" => "コマンドを停止",
        "web_search" => "ウェブ検索",
        "session_search" => "過去の会話を検索",
        "session_read" => "過去の会話を確認",
        "memory_save" | "memory_update" => "記憶を保存",
        "memory_forget" => "記憶を削除",
        "skill_save" => "Skill の保存を準備",
        "inspect_setup" => "設定を確認",
        "propose_setup" => "設定案を作成",
        "request_user_input" => "質問を準備",
        "parallel_work" | "parallel_work_retry" => "並列作業",
        "parallel_work_status" => "並列作業を確認",
        "parallel_work_export" | "project_adopt" => "差分を出力",
        "project_team" => "担当者に依頼",
        "project_report" => "成果物をレビュー",
        "project_review" | "project_status" | "project_sources" => "作業結果を確認",
        name if name.starts_with("mcp_") => "MCP ツール",
        _ => "ツール",
    };
    match target {
        Some(value) if !value.is_empty() => format!("{verb}  {value}"),
        _ => verb.to_owned(),
    }
}

fn label(status: &str) -> &'static str {
    match status {
        "preparing" => "準備中",
        "running" => "実行中",
        "pending" => "開始待ち",
        "sleeping" | "waiting" => "待機中",
        _ => "結果を確認中",
    }
}

// Remain visible while the user scrolls up to inspect earlier work.
pub(super) fn live(view: &View) -> String {
    let progress = &view.progress;
    let active = progress.tools.iter().filter(|t| t.status != "done");
    let mut text = if let Some(tool) = active.clone().min_by_key(|t| t.status != "running") {
        let target = view
            .transcript
            .iter()
            .flat_map(|entry| &entry.messages)
            .flat_map(|m| &m.tool_calls)
            .find(|call| call.id == tool.call_id && call.name == tool.name)
            .and_then(|call| call.target.as_deref());
        let mut text = format!("{}  {}", label(&tool.status), operation(&tool.name, target));
        let others = active.count() - 1;
        if others > 0 {
            text = format!("ほか {others} 件  ·  {text}");
        }
        text
    } else if !progress.partial.is_empty() {
        "応答を生成中".to_owned()
    } else if progress.generating {
        "モデルの応答待ち".to_owned()
    } else {
        "応答を準備中".to_owned()
    };
    if view
        .command
        .as_ref()
        .is_some_and(|cmd| cmd.state == "running")
    {
        text = format!("長時間コマンド実行中  ·  {text}");
    }
    text
}

// A background work item has a different lifetime from the chat response.
pub(super) fn work(ui: &mut Ui, view: &View, ready: bool) -> Option<Operation> {
    let work = view
        .work
        .iter()
        .rev()
        .find(|w| matches!(w.status.as_str(), "running" | "pausing" | "cancelling"))
        .or_else(|| view.work.iter().rev().find(|w| w.status == "paused"))?;
    let (status, button) = match work.status.as_str() {
        "running" => ("並列作業中", Some(("一時停止", WorkAction::Pause))),
        "paused" => (
            "並列作業を一時停止中",
            Some(("作業を再開", WorkAction::Resume)),
        ),
        "pausing" => ("並列作業の一時停止待ち", None),
        _ => ("並列作業の取り消し中", None),
    };
    let mut op = None;
    ui.push_id((view.conversation.id, work.id, status), |ui| {
        ui.horizontal(|ui| {
            ui.strong(status);
            if let Some((caption, action)) = button
                && ui.add_enabled(ready, egui::Button::new(caption)).on_hover_text("応答の停止とは別の操作です。一時停止は進行中の処理が区切りに達すると反映されます。").clicked()
            {
                op = Some(Operation::Work(view.conversation.id, work.id, action));
            }
            let paths = work.assignments.iter().map(|a| a.path.as_str()).collect::<Vec<_>>();
            ui.add(egui::Label::new(RichText::new(paths.join("、")).weak()).truncate()).on_hover_text(paths.join("\n"));
        });
    });
    op
}

pub(super) enum Row<'a> {
    Message(u64, usize, &'a Message),
    Note(u64, usize, &'a str),
    Question(&'a Question),
    Group(Vec<Step<'a>>),
}

pub(super) struct Step<'a> {
    entry: u64,
    result: Option<u64>,
    call: &'a ToolCall,
    state: &'static str,
}

// Pair results by call ID, not arrival order. Missing results are not success,
// and an old unfinished step must never look live after stopping or reopening.
pub(super) fn rows(view: &View) -> Vec<Row<'_>> {
    let mut states = HashMap::new();
    if view.conversation.status == Status::Running {
        for tool in &view.progress.tools {
            states.insert(tool.call_id.as_str(), (label(&tool.status), None));
        }
    }
    let mut questions = HashSet::new();
    let mut rows = Vec::new();
    for entry in &view.transcript {
        for (index, msg) in entry.messages.iter().enumerate().rev() {
            if msg.role == "toolResult" {
                if let Some(q) = &msg.question
                    && q.entry_id == entry.id
                    && !msg.is_error
                {
                    if let Some(id) = &msg.tool_call_id {
                        questions.insert(id);
                    }
                    // Only the authoritative pending question at the tail is interactive.
                    if view
                        .question()
                        .is_none_or(|current| current.entry_id != q.entry_id)
                    {
                        rows.push(Row::Question(q));
                    }
                    continue;
                }
                if let Some(id) = &msg.tool_call_id {
                    states.insert(
                        id,
                        (if msg.is_error { "失敗" } else { "完了" }, Some(entry.id)),
                    );
                }
                continue;
            }
            if msg.role == "assistant" && !msg.tool_calls.is_empty() {
                for call in msg.tool_calls.iter().rev() {
                    if call.name == "request_user_input" && questions.remove(&call.id) {
                        continue;
                    }
                    let (state, result) = states
                        .remove(call.id.as_str())
                        .unwrap_or(("結果未確認", None));
                    let step = Step {
                        call,
                        state,
                        entry: entry.id,
                        result,
                    };
                    // A command is always one click away. Do not fold an open
                    // command back into a group when the next operation arrives.
                    if !step.is_command()
                        && let Some(Row::Group(steps)) = rows.last_mut()
                        && !steps[0].is_command()
                    {
                        steps.push(step);
                    } else {
                        rows.push(Row::Group(vec![step]));
                    }
                }
                if !msg.visible_in_transcript && !msg.content.trim().is_empty() {
                    rows.push(Row::Note(entry.id, index, &msg.content));
                }
            }
            if msg.visible_in_transcript && matches!(msg.role.as_str(), "user" | "assistant") {
                rows.push(Row::Message(entry.id, index, msg));
            }
        }
    }
    rows.reverse();
    rows
}

pub(super) fn note(ui: &mut Ui, text: &str) {
    if text.trim().is_empty() {
        return;
    }
    // An outlined aside, distinct from the filled reply and its Markdown.
    super::message_frame(true)
        .stroke(ui.visuals().window_stroke)
        .show(ui, |ui| {
            ui.add(
                egui::Label::new(RichText::new(text).size(theme::UI).color(theme::MUTED))
                    .wrap()
                    .selectable(true),
            );
        });
}

impl Step<'_> {
    fn is_command(&self) -> bool {
        matches!(self.call.name.as_str(), "bash" | "bash_start")
    }

    pub(super) fn row_id(&self) -> egui::Id {
        egui::Id::unique(("step", self.entry, &self.call.id))
    }

    fn key(&self) -> Option<ActivityKey> {
        Some(ActivityKey {
            entry: self.entry,
            call: self.call.detail?,
            result: self.result,
        })
    }

    fn color(&self, ui: &Ui) -> egui::Color32 {
        match self.state {
            "失敗" => ui.visuals().error_fg_color,
            "実行中" => theme::GREEN,
            _ => theme::MUTED,
        }
    }
}

// Keep the head and final diagnostics together. Also bound single-line output.
fn excerpt(text: &str) -> Option<String> {
    if text.lines().nth(9).is_none() && text.chars().nth(1200).is_none() {
        return None;
    }
    let text = text.trim_end_matches('\n');
    let head = text.lines().take(4).collect::<Vec<_>>().join("\n");
    let head: String = head.chars().take(600).collect();
    let mut tail = text.lines().rev().take(3).collect::<Vec<_>>();
    tail.reverse();
    let tail = tail.join("\n");
    let start = tail
        .char_indices()
        .rev()
        .nth(599)
        .map_or(0, |(index, _)| index);
    let tail = &tail[start..];
    Some(format!("{head}\n…\n{tail}"))
}

// This is an inert record, not a shell or a Markdown renderer. The copy button
// copies only the server's masked text, even while displaying a shorter excerpt.
fn block(ui: &mut Ui, title: &str, text: &str, color: egui::Color32) {
    let id = ui.make_persistent_id(("full", title));
    let short = excerpt(text);
    let mut full = ui.data(|data| data.get_temp::<bool>(id).unwrap_or(false));
    ui.horizontal(|ui| {
        ui.label(RichText::new(title).size(theme::SMALL).color(theme::MUTED));
        if short.is_some()
            && ui
                .link(if full {
                    "折りたたむ"
                } else {
                    "すべて表示"
                })
                .clicked()
        {
            full = !full;
            ui.data_mut(|data| data.insert_temp(id, full));
        }
        if !text.is_empty()
            && ui
                .link("コピー")
                .on_hover_text(format!("{title}をコピー"))
                .clicked()
        {
            ui.ctx().copy_text(text.to_owned());
        }
    });
    let body = if text.trim().is_empty() {
        "（出力なし）"
    } else if full {
        text
    } else {
        short.as_deref().unwrap_or(text)
    };
    let show = |ui: &mut Ui| {
        ui.add(
            egui::Label::new(
                RichText::new(body.trim_end_matches('\n'))
                    .monospace()
                    .size(theme::UI)
                    .color(color),
            )
            .wrap()
            .selectable(true),
        );
    };
    if full && short.is_some() {
        egui::ScrollArea::vertical()
            .id_salt(id)
            .max_height(320.)
            .auto_shrink([false, true])
            .show(ui, show);
    } else {
        show(ui);
    }
}

pub(super) type Details = HashMap<ActivityKey, Result<ActivityDetail, String>>;

fn inspect(
    ui: &mut Ui,
    step: &Step<'_>,
    details: &Details,
    expanded: &mut HashSet<ActivityKey>,
    request: &mut Option<Operation>,
) {
    let Some(key) = step.key() else { return };
    expanded.insert(key);
    // Do not prefetch hidden commands or keep requesting a failed read.
    let mut load = false;
    let card = ui.push_id((key.entry, key.call), |ui| {
        egui::Frame::NONE
            .fill(theme::RAIL)
            .inner_margin(10)
            .corner_radius(7)
            .show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                match details.get(&key) {
                    Some(Ok(detail)) => {
                        if let Some(command) = &detail.command {
                            block(ui, "コマンド", command, theme::GREEN);
                        }
                        if let Some(output) = &detail.output {
                            let title = match detail.duration_ms {
                                Some(ms) if ms >= 1000. => format!("出力  ·  {:.1} 秒", ms / 1000.),
                                Some(ms) => format!("出力  ·  {ms:.0} ms"),
                                None => "出力".to_owned(),
                            };
                            block(
                                ui,
                                &title,
                                output,
                                if step.state == "失敗" {
                                    ui.visuals().error_fg_color
                                } else {
                                    theme::TEXT
                                },
                            );
                        } else {
                            ui.weak(if step.state == "結果未確認" {
                                "結果は記録されていません"
                            } else {
                                "結果を待っています…"
                            });
                        }
                    }
                    Some(Err(message)) => {
                        ui.colored_label(ui.visuals().error_fg_color, message);
                        load = ui.link("詳細を再試行").clicked();
                    }
                    None => {
                        // A live call gains a result entry without changing identity.
                        // Keep its command in place until the paired output arrives.
                        let pending = ActivityKey {
                            result: None,
                            ..key
                        };
                        if let Some(Ok(detail)) = details.get(&pending)
                            && let Some(command) = &detail.command
                        {
                            expanded.insert(pending);
                            block(ui, "コマンド", command, theme::GREEN);
                        }
                        ui.weak("詳細を読み込んでいます…");
                        load = true;
                    }
                }
            });
    });
    if load && request.is_none() && ui.is_rect_visible(card.response.rect) {
        *request = Some(Operation::Inspect(key));
    }
}

pub(super) fn group(
    ui: &mut Ui,
    steps: &[Step<'_>],
    details: &Details,
    expanded: &mut HashSet<ActivityKey>,
) -> Option<Operation> {
    let mut request = None;
    let latest = &steps[0];
    let failures = steps.iter().filter(|s| s.state == "失敗").count();
    let target = latest.call.target.as_deref().map(|path| {
        if matches!(latest.call.name.as_str(), "read" | "edit" | "write")
            && path.chars().count() > 26
            && let Some((_, file)) = path.rsplit_once('/')
        {
            format!("…/{file}")
        } else {
            path.to_owned()
        }
    });
    let summary = operation(&latest.call.name, target.as_deref());
    let mut title = if steps.len() == 1 {
        format!("{}  {summary}", latest.state)
    } else {
        format!("操作 {} 件  ·  直近：{summary}", steps.len())
    };
    if steps.len() > 1 && failures != 0 {
        title = format!("失敗 {failures} 件  ·  {title}");
    }
    let color = if steps.len() == 1 {
        latest.color(ui)
    } else if failures > 0 {
        ui.visuals().error_fg_color
    } else {
        theme::MUTED
    };
    let short = if title.chars().count() > 50 {
        format!("{}…", title.chars().take(49).collect::<String>())
    } else {
        title
    };
    egui::CollapsingHeader::new(RichText::new(short).size(theme::SMALL).color(color))
        .id_salt("activity")
        .show(ui, |ui| {
            for step in steps.iter().rev() {
                let text = operation(&step.call.name, step.call.target.as_deref());
                if let Some(key) = step.key() {
                    if steps.len() == 1 {
                        if step
                            .call
                            .target
                            .as_deref()
                            .is_some_and(|target| target.chars().count() > 26)
                        {
                            ui.label(&text);
                        }
                        inspect(ui, step, details, expanded, &mut request);
                    } else {
                        egui::CollapsingHeader::new(
                            RichText::new(format!("{}  {text}", step.state)).color(step.color(ui)),
                        )
                        .id_salt(("step", key.entry, key.call))
                        .show(ui, |ui| inspect(ui, step, details, expanded, &mut request));
                    }
                } else {
                    ui.horizontal(|ui| {
                        ui.colored_label(step.color(ui), step.state);
                        ui.add(egui::Label::new(text).wrap().selectable(true));
                    });
                }
            }
        })
        .header_response
        .on_hover_text(if steps.len() > 1 {
            "操作を一覧で確認"
        } else if latest.is_command() {
            "コマンドと出力を確認"
        } else {
            "操作の詳細を確認"
        });
    request
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use uuid::Uuid;

    fn sample() -> View {
        serde_json::from_value(json!({
            "conversation":{"id":Uuid::new_v4(),"status":"running","title":"作業","detail":""},
            "modelConfigured":true,"usage":crate::api::test_usage(0),"pendingInputs":[],
            "progress":{"compacting":false,"partial":"","tools":[
                {"callId":"c","name":"read","status":"pending"},
                {"callId":"b","name":"edit","status":"running","output":"private"}
            ]},
            "transcript":[
                {"id":4,"messages":[{"role":"toolResult","visibleInTranscript":false,"content":"private","toolCallId":"a","isError":true}]},
                {"id":3,"messages":[{"role":"assistant","visibleInTranscript":false,"content":"調べます。","reasoning":"private","toolCalls":[
                    {"id":"a","name":"bash","target":"git status","argsText":"private"},
                    {"id":"b","name":"edit","target":"src/main.ts"},
                    {"id":"c","name":"read","target":"README.md"}
                ]}]},
                {"id":2,"messages":[{"role":"system","visibleInTranscript":false,"content":"private"}]},
                {"id":1,"messages":[{"role":"user","visibleInTranscript":true,"content":"確認"}]}
            ]
        })).unwrap()
    }

    #[test]
    fn live_group_keeps_narration_and_pairs_results_without_presenting_stale_calls_as_running() {
        let mut view = sample();
        assert!(live(&view).contains("実行中  編集  src/main.ts"));
        let states = |view: &View| {
            let rows = rows(view);
            let [
                Row::Message(1, _, _),
                Row::Note(3, _, "調べます。"),
                Row::Group(command),
                Row::Group(steps),
            ] = rows.as_slice()
            else {
                panic!("unexpected activity sequence")
            };
            assert_eq!(command.len(), 1);
            assert_ne!(command[0].row_id(), steps[0].row_id());
            command
                .iter()
                .chain(steps.iter().rev())
                .map(|s| s.state)
                .collect::<Vec<_>>()
        };
        assert_eq!(states(&view), ["失敗", "実行中", "開始待ち"]);
        view.conversation.status = Status::Interrupted;
        assert_eq!(states(&view), ["失敗", "結果未確認", "結果未確認"]);
        view.command =
            Some(serde_json::from_value(json!({"state":"running","output":"private"})).unwrap());
        assert!(live(&view).contains("長時間コマンド実行中"));
    }

    #[test]
    fn excerpts_preserve_short_output_and_both_ends_of_long_records() {
        assert!(excerpt("first\nlast\n").is_none());
        assert_eq!(
            excerpt("0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n").unwrap(),
            "0\n1\n2\n3\n…\n7\n8\n9"
        );
        let record = format!("先頭{}末尾", "あ".repeat(64000));
        let preview = excerpt(&record).unwrap();
        assert!(preview.starts_with("先頭") && preview.ends_with("末尾"));
        assert_eq!(preview.chars().count(), 1203);
    }

    #[test]
    fn parallel_work_controls_are_scoped_and_separate_from_stopping_the_response() {
        let mut view = sample();
        let id = Uuid::new_v4();
        view.work = serde_json::from_value(
            json!([{"id":id,"status":"running","assignments":[{"path":"file.ts"}]}]),
        )
        .unwrap();
        let ctx = egui::Context::default();
        let click = |view: &View, caption: &str| {
            let frame = |events| {
                let mut op = None;
                let mut output = ctx.run_ui(
                    egui::RawInput {
                        events,
                        ..Default::default()
                    },
                    |ui| op = work(ui, view, true),
                );
                output.textures_delta.clear();
                let pos = output
                    .shapes
                    .iter()
                    .find_map(|s| match &s.shape {
                        egui::Shape::Text(t) if t.galley.text() == caption => {
                            Some(t.visual_bounding_rect().center())
                        }
                        _ => None,
                    })
                    .unwrap();
                (pos, op)
            };
            let (pos, _) = frame(vec![]);
            let button = |pressed| egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            };
            frame(vec![egui::Event::PointerMoved(pos), button(true)]);
            frame(vec![button(false)]).1
        };
        assert!(
            matches!(click(&view,"一時停止"),Some(Operation::Work(s,w,WorkAction::Pause)) if s==view.conversation.id && w==id)
        );
        view.conversation.status = Status::Interrupted;
        view.work[0].status = "paused".into();
        assert!(
            matches!(click(&view,"作業を再開"),Some(Operation::Work(s,w,WorkAction::Resume)) if s==view.conversation.id && w==id)
        );
    }
}
