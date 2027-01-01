mod list;

use super::api::{Client, Operation, Reply, ResponseFormat, Status, Summary, View};
use super::{Tab, conversation, model_picker::ModelPicker, notice::Notice, setup, theme};
use agent_launcher::{Config, Launcher};
use anyhow::Result;
use eframe::egui::{self, Align, Context, Frame, Layout, Margin, ScrollArea, TextEdit, Ui, vec2};
use std::{
    collections::HashMap,
    sync::mpsc,
    time::{Duration, Instant},
};
use uuid::Uuid;

struct Completion {
    client: Client,
    op: Operation,
    selected: Option<Uuid>,
    result: Result<Reply>,
}

#[derive(Default)]
struct Draft {
    instruction: String,
    attachments: Vec<String>,
    question: Option<u64>,
    answer: String,
    selection: Option<usize>,
}

impl Draft {
    fn sync_question(&mut self, question: Option<u64>) {
        if self.question != question {
            self.answer.clear();
            self.selection = None;
            self.question = question;
        }
    }

    fn has_text(&self) -> bool {
        !self.instruction.is_empty()
            || !self.answer.is_empty()
            || self.selection.is_some()
            || !self.attachments.is_empty()
    }
}

#[derive(Default)]
pub struct Sessions {
    client: Option<Client>,
    pending: Option<mpsc::Receiver<Completion>>,
    refreshing: bool,
    events: Option<super::events::Events>,
    reconnect_at: Option<Instant>,
    loaded: bool,
    queued: Option<Operation>,
    writing: bool,
    changing_model: bool,
    opening_editor: bool,
    refresh: Option<Instant>,
    error: Option<String>,
    load_error: Option<anyhow::Error>,
    stale: bool,
    rows: Vec<Summary>,
    selected: Option<Uuid>,
    view: Option<Box<View>>,
    reader: conversation::Reader,
    drafts: HashMap<Uuid, Draft>,
    collapsed: bool,
    images: super::images::Images,
    narrow_list: bool,
    searching: bool,
    focus_search: bool,
    filter: String,
    first: conversation::FirstMessage,
    confirm_delete: Option<Uuid>,
    picker: ModelPicker,
    setup: Option<setup::Setup>,
    files: Option<super::files::Files>,
    terminal: Option<super::terminal::Terminal>,
}

impl Sessions {
    pub fn pending(&self) -> bool {
        self.pending.is_some() || self.queued.is_some() || self.terminal.is_some()
    }
    pub fn can_stop(&self) -> bool {
        self.pending.is_none() && self.queued.is_none()
    }
    pub fn writing(&self) -> bool {
        self.writing
    }
    fn refresh_paused(&self) -> bool {
        self.load_error
            .as_ref()
            .is_some_and(|e| e.is::<ResponseFormat>())
    }
    fn refresh_now(&mut self) {
        self.refresh = None;
        self.error = None;
        self.load_error = None;
    }
    pub fn disconnect(&mut self) {
        // Keep unsent text across a VM restart, never reuse the connection.
        *self = Self {
            drafts: std::mem::take(&mut self.drafts),
            first: std::mem::take(&mut self.first),
            ..Self::default()
        };
    }
    fn close_search(&mut self) {
        self.filter.clear();
        self.searching = false;
    }

    fn compose(&mut self) {
        self.select(None);
        self.close_search();
        self.first.focus = true;
    }

    fn select(&mut self, id: Option<Uuid>) {
        self.queued = None;
        self.reader = Default::default();
        self.images = Default::default();
        self.confirm_delete = None;
        self.selected = id;
        self.files = None;
        self.events = None;
        self.reconnect_at = None;
        self.narrow_list = false;
        self.view = None;
        self.refresh_now();
    }

    fn start(&mut self, ctx: &Context, config: &Config, op: Operation) {
        if matches!(op, Operation::ConfirmDelete) {
            self.confirm_delete = self.selected;
            ctx.request_repaint();
            return;
        }
        if matches!(op, Operation::Terminal) {
            self.terminal = Some(super::terminal::Terminal::open(ctx, config));
            return;
        }
        if let Operation::Configure(section, proposal) = op {
            self.setup = Some(setup::Setup::new(section, proposal));
            ctx.request_repaint();
            return;
        }
        if self.pending.is_some() {
            if self.refreshing && !matches!(op, Operation::Refresh) && self.queued.is_none() {
                self.queued = Some(op);
            }
            return;
        }
        if matches!(
            op,
            Operation::Files | Operation::Preview(_) | Operation::Transfer(_)
        ) {
            self.files.get_or_insert_with(Default::default).begin(&op);
        }
        let (tx, rx) = mpsc::channel();
        self.pending = Some(rx);
        // Reads may not disable the composer or steal a stop request.
        self.refreshing = matches!(
            op,
            Operation::Refresh | Operation::Files | Operation::Older(_) | Operation::Inspect(_)
        );
        self.reader.loading = matches!(op, Operation::Older(_));
        self.opening_editor = matches!(op, Operation::Editor);
        self.changing_model = matches!(op, Operation::Model(_));
        self.writing = match &op {
            Operation::Setup(req) => req.writing(),
            Operation::Refresh
            | Operation::Models
            | Operation::Older(_)
            | Operation::Inspect(_)
            | Operation::Files
            | Operation::Preview(_) => false,
            _ => true,
        };
        let selected = self.selected;
        let list_only = matches!(op, Operation::Refresh) && self.events.is_some() && !self.stale;
        let ctx = ctx.clone();
        let config = config.clone();
        let verify_peer = self.client.is_none() || self.stale || self.writing;
        let mut client = self.client.take().unwrap_or_else(|| Client::new(&config));
        std::thread::spawn(move || {
            let _guard = super::VM_ACCESS.lock().unwrap_or_else(|e| e.into_inner());
            let result = Launcher::open().and_then(|launcher| {
                launcher.check_guest(&config, verify_peer)?;
                if list_only {
                    client.list().map(Reply::List)
                } else {
                    let reply = client.execute(selected, &op)?;
                    if let Reply::Workspace(id) = reply {
                        launcher.open_workspace(&config, id)?;
                    }
                    Ok(reply)
                }
            });
            let _ = tx.send(Completion {
                client,
                op,
                selected,
                result,
            });
            ctx.request_repaint();
        });
    }

    fn invalidate(&mut self) {
        self.queued = None;
        self.confirm_delete = None;
        self.stale = true;
    }

    fn failed(&mut self, message: String) {
        self.invalidate();
        // Reconcile with a read. Leave an ambiguous write visible until dismissed.
        self.error = Some(message);
        self.refresh = Some(Instant::now() + Duration::from_secs(2));
    }

    fn replace_view(&mut self, mut view: Box<View>) {
        // A send can wait behind a refresh. Do not dispatch an answer to a superseded question.
        if let Some(Operation::Answer(choice)) = &self.queued
            && (view.conversation.status != Status::Idle
                || !view.model_configured
                || view
                    .question()
                    .is_none_or(|q| Some(q.entry_id) != choice["entryId"].as_u64()))
        {
            self.queued = None;
            self.error =
                Some("回答は送信していません。最新の質問と接続設定を確認してください。".into());
        }
        list::update(&mut self.rows, &view.conversation);
        // The stream sends a smaller window than the initial read. Retain the
        // earlier records only at an exact overlap, even before the first scroll.
        if let Some(prev) = &mut self.view
            && prev.conversation.id == view.conversation.id
            && let Some(tail) = view.transcript.last()
            && let Some(index) = prev.transcript.iter().position(|e| e.id == tail.id)
        {
            view.transcript.extend(prev.transcript.drain(index + 1..));
            view.cursor = prev.cursor.take();
        } else if self.view.is_some() {
            self.reader = Default::default();
        }
        self.view = Some(view);
    }

    fn poll_events(&mut self) {
        let Some(events) = &self.events else { return };
        let (latest, progress, closed) = events.poll();
        if let Some(view) = latest
            && Some(view.conversation.id) == self.selected
        {
            let done = !view.conversation.status.active();
            self.replace_view(view);
            if done {
                if let Some(files) = &mut self.files {
                    files.next_list = Some(Instant::now());
                }
                self.events = None;
                self.refresh = None;
                return;
            }
        }
        if let Some(progress) = progress
            && let Some(view) = &mut self.view
            && Some(view.conversation.id) == self.selected
            && view.conversation.status.active()
        {
            view.progress = progress;
        }
        if closed {
            self.events = None;
            self.reconnect_at = Some(Instant::now() + Duration::from_secs(2));
            self.refresh = self.reconnect_at;
        }
    }

    pub fn poll(&mut self) {
        self.poll_events();
        let Some(rx) = &self.pending else { return };
        let done = match rx.try_recv() {
            Ok(done) => done,
            Err(mpsc::TryRecvError::Empty) => return,
            Err(mpsc::TryRecvError::Disconnected) => {
                self.pending = None;
                self.opening_editor = false;
                self.refreshing = false;
                self.reader.loading = false;
                self.writing = false;
                self.failed("接続が切れました。".into());
                return;
            }
        };
        self.pending = None;
        self.opening_editor = false;
        self.refreshing = false;
        self.writing = false;
        self.client = Some(done.client);
        if let Operation::Setup(req) = done.op {
            if let Some(setup) = &mut self.setup {
                setup.complete(
                    req,
                    done.result.map(|reply| match reply {
                        Reply::Setup(data) => data,
                        _ => unreachable!(),
                    }),
                );
            }
            return;
        }
        if self.selected != done.selected {
            return;
        }
        if matches!(
            done.op,
            Operation::Files | Operation::Preview(_) | Operation::Transfer(_)
        ) {
            if let Some(files) = self.files.as_mut() {
                files.next_list = Some(Instant::now() + Duration::from_secs(5));
                match done.result {
                    Ok(Reply::Preview(content)) => files.preview = Some(content),
                    Ok(Reply::Downloaded) => files.transfer.success("ファイルを保存しました。"),
                    Ok(Reply::Files(listing)) => {
                        files.listing = listing;
                        files.load_error = None;
                    }
                    Err(e) if matches!(done.op, Operation::Transfer(_)) => {
                        files.transfer = super::notice::Feedback::Error(e.to_string());
                    }
                    Err(e) => files.load_error = Some(e.to_string()),
                    _ => unreachable!(),
                }
            }
            return;
        }
        if let Operation::Older(cursor) = done.op {
            if let Some(view) = self.view.as_deref_mut() {
                let page = done
                    .result
                    .map(|reply| match reply {
                        Reply::Older(page) => page,
                        _ => unreachable!(),
                    })
                    .map_err(|error| error.to_string());
                self.reader.finish(view, cursor, page);
            }
            return;
        }
        if let Operation::Inspect(key) = done.op {
            if self.view.is_some() {
                let detail = done
                    .result
                    .map(|reply| match reply {
                        Reply::Inspected(detail) => detail,
                        _ => unreachable!(),
                    })
                    .map_err(|error| error.to_string());
                self.reader.details.insert(key, detail);
            }
            return;
        }
        if !matches!(done.op, Operation::Models | Operation::Model(_)) {
            self.refresh = None;
        }
        if !matches!(done.op, Operation::Refresh | Operation::Models) {
            self.error = None;
        }
        match done.result {
            Err(err) if matches!(done.op, Operation::Refresh) => {
                self.invalidate();
                self.load_error = Some(err);
                if self.refresh_paused() {
                    self.events = None;
                } else {
                    self.refresh = Some(Instant::now() + Duration::from_secs(3));
                }
            }
            Ok(Reply::Workspace(_)) => {}
            Err(err) if matches!(done.op, Operation::Editor) => {
                self.error = Some(err.to_string());
            }
            Err(err) if matches!(done.op, Operation::Models) => {
                self.picker.loaded(Err(err.to_string()));
            }
            Err(err) => {
                if matches!(done.op, Operation::Model(_)) {
                    self.picker = ModelPicker::default();
                }
                self.failed(err.to_string());
            }
            Ok(Reply::Setup(_) | Reply::Files(_) | Reply::Preview(_) | Reply::Downloaded) => {
                unreachable!()
            }
            Ok(Reply::Older(_) | Reply::Inspected(_)) => unreachable!(),
            Ok(Reply::List(mut rows)) => {
                self.load_error = None;
                // A periodic list read may have started before the last SSE reply.
                if let Some(view) = &self.view {
                    list::update(&mut rows, &view.conversation);
                }
                self.rows = rows;
                if !self.rows.iter().any(|r| Some(r.id) == self.selected) {
                    self.select(None);
                } else if self.events.is_some() {
                    self.refresh = Some(Instant::now() + Duration::from_secs(5));
                }
            }
            Ok(Reply::Snapshot(rows, view)) => {
                self.load_error = None;
                if !self.loaded && self.selected.is_none() {
                    self.first.focus = true;
                }
                self.loaded = true;
                self.rows = rows;
                self.stale = false;
                if let Some(view) = view {
                    if !view.conversation.status.active() {
                        self.events = None;
                    }
                    self.replace_view(view);
                } else if done.selected.is_some() {
                    self.select(None);
                }
                self.refresh = Some(Instant::now() + Duration::from_secs(5));
            }
            Ok(Reply::Models(models)) => self.picker.loaded(Ok(models)),
            Ok(Reply::Selected(conversation)) => {
                if let Some(view) = &mut self.view {
                    view.conversation = conversation;
                    view.model_configured = true;
                }
            }
            Ok(Reply::Deleted(id)) => {
                self.rows.retain(|r| r.id != id);
                self.drafts.remove(&id);
                if self.selected == Some(id) {
                    self.select(None);
                }
                if self.rows.is_empty() {
                    self.close_search();
                }
            }
            Ok(Reply::Created(id)) => {
                let Operation::Create {
                    instruction,
                    upload,
                    ..
                } = done.op
                else {
                    unreachable!()
                };
                self.close_search();
                self.select(Some(id));
                // A retry after a lost receipt can find a session the user has
                // since opened. Do not replace its draft or submit a second turn.
                if self.drafts.contains_key(&id)
                    || self
                        .rows
                        .iter()
                        .any(|row| row.id == id && row.status != Status::Idle)
                {
                    self.error = Some("作成済みのセッションを開きました。履歴を確認してください。指示は新規画面に残っています。".into());
                    return;
                }
                // Transfer ownership only after a confirmed create. A failed or
                // ambiguous send keeps the text in this session for manual retry.
                self.first.instruction.clear();
                self.drafts
                    .entry(id)
                    .or_default()
                    .instruction
                    .clone_from(&instruction);
                self.queued = Some(match upload {
                    Some(file) => Operation::Transfer(file),
                    None => {
                        Operation::Message(serde_json::json!({"text":instruction,"attachments":[]}))
                    }
                });
            }
            Ok(Reply::Changed) => {
                if matches!(done.op, Operation::Message(_) | Operation::Answer(_))
                    && let Some(draft) = self.selected.and_then(|id| self.drafts.get_mut(&id))
                {
                    if matches!(done.op, Operation::Answer(_)) {
                        draft.sync_question(None);
                    } else {
                        draft.instruction.clear();
                        draft.attachments.clear();
                    }
                }
                self.stale = true;
            }
        }
    }

    fn free(&self) -> bool {
        (self.pending.is_none() || self.refreshing) && self.queued.is_none() && !self.modal()
    }

    pub fn list_visible(&mut self, ui: &Ui) -> bool {
        let width = ui.ctx().content_rect().width();
        let narrow = width < 800.;
        if !self.modal() {
            if self.free()
                && self.loaded
                && !self.stale
                && ui.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, egui::Key::N))
            {
                self.compose();
            }
            if !self.writing
                && !self.rows.is_empty()
                && ui.input_mut(|i| i.consume_key(egui::Modifiers::COMMAND, egui::Key::F))
            {
                self.focus_search = true;
                self.searching = true;
                if width < 1100. {
                    self.files = None;
                }
                self.collapsed = false;
                self.narrow_list = narrow;
            }
        }
        if self.rows.is_empty() || (self.files.is_some() && width < 1100.) {
            return false;
        }
        (self.view.is_none() && (self.error.is_some() || self.load_error.is_some()))
            || if narrow {
                self.narrow_list
            } else {
                !self.collapsed
            }
    }

    pub fn sidebar(&mut self, ui: &mut Ui) {
        let free = self.free();
        if self.modal() {
            ui.disable();
        }
        let mut reset_scroll = false;
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 2.;
            ui.spacing_mut().button_padding.x = 6.;
            if (self.view.is_some() || self.selected.is_none())
                && theme::icon(ui, theme::Icon::Sidebar, "一覧を閉じる").clicked()
            {
                if ui.ctx().content_rect().width() < 800. {
                    self.narrow_list = false;
                } else {
                    self.collapsed = true;
                }
                ui.ctx().request_discard("Collapse sidebar");
            }
            if self.searching {
                let search = ui.add_enabled(
                    !self.writing,
                    TextEdit::singleline(&mut self.filter)
                        .hint_text("セッションを検索")
                        .margin(Margin::symmetric(8, 9))
                        .desired_width(ui.available_width() - 44.),
                );
                if std::mem::take(&mut self.focus_search) {
                    search.request_focus();
                }
                if theme::icon(ui, theme::Icon::Close, "検索を閉じる").clicked()
                    || (search.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Escape)))
                {
                    self.close_search();
                }
                reset_scroll = search.changed();
                return;
            }
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                ui.spacing_mut().item_spacing.x = 2.;
                ui.add_enabled_ui(free && !self.stale, |ui| {
                    if theme::icon(
                        ui,
                        theme::Icon::Compose,
                        if cfg!(target_os = "macos") {
                            "新しいセッション  Command + N"
                        } else {
                            "新しいセッション  Ctrl + N"
                        },
                    )
                    .clicked()
                    {
                        self.compose();
                    }
                });
                if theme::icon(
                    ui,
                    theme::Icon::Search,
                    if cfg!(target_os = "macos") {
                        "検索  Command + F"
                    } else {
                        "検索  Ctrl + F"
                    },
                )
                .clicked()
                {
                    self.searching = true;
                    self.focus_search = true;
                }
            });
        });
        ui.add_space(8.);
        let needle = self.filter.trim().to_lowercase();
        let mut action = None;
        let rows = self
            .rows
            .iter()
            .filter(|r| needle.is_empty() || r.title.to_lowercase().contains(&needle))
            .collect::<Vec<_>>();
        if rows.is_empty() && !needle.is_empty() {
            ui.weak("一致するセッションがありません");
        }
        ui.spacing_mut().item_spacing.y = 3.;
        let height = list::HEIGHT;
        let mut list = ScrollArea::vertical()
            .id_salt("list")
            .auto_shrink([false, false]);
        if reset_scroll {
            list = list.vertical_scroll_offset(0.);
        }
        list.show_rows(ui, height, rows.len(), |ui, visible| {
            for row in &rows[visible] {
                let draft = self.drafts.get(&row.id).is_some_and(Draft::has_text);
                let selected = self.selected == Some(row.id);
                let view = self.view.as_deref().filter(|_| selected);
                let enabled = !self.writing && self.queued.is_none();
                if let Some(clicked) = list::row(
                    ui,
                    row,
                    selected,
                    view,
                    draft && !selected,
                    enabled,
                    free && !self.stale,
                ) {
                    action = Some(clicked);
                }
            }
        });
        match action {
            Some(list::Action::Select(id)) => {
                self.narrow_list = false;
                if self.selected != Some(id) {
                    self.select(Some(id));
                }
            }
            Some(list::Action::Remove(id)) => self.confirm_delete = Some(id),
            None => {}
        }
    }

    fn deletion_dialog(&mut self, ctx: &Context, interactive: bool) -> Option<Operation> {
        let id = self.confirm_delete?;
        let Some(row) = self.rows.iter().find(|r| r.id == id) else {
            self.confirm_delete = None;
            return None;
        };
        let busy = self.rows.iter().any(|r| r.status.active())
            || self.view.as_ref().is_some_and(|v| {
                v.conversation.status.active()
                    || v.work
                        .iter()
                        .any(|w| matches!(w.status.as_str(), "running" | "pausing" | "cancelling"))
            });
        let enabled =
            interactive && !self.stale && self.pending.is_none() && self.queued.is_none() && !busy;
        let mut cancel = false;
        let mut accept = false;
        let dialog = theme::modal(ctx, "delete-session").show(ctx, |ui| {
            theme::form(ui);
            ui.set_width(390.);
            theme::title(ui, "セッションを削除しますか？");
            ui.strong(&row.title);
            if let Some(time) = list::timestamp(row.activity_at) {
                ui.weak(format!("最終更新：{}", time.full));
            }
            ui.label("会話と作業フォルダー（添付・出力・未保存の変更を含む）を削除します。元に戻せません。");
            if self.drafts.get(&id).is_some_and(Draft::has_text) {
                ui.colored_label(ui.visuals().warn_fg_color, "このセッションには未送信の下書きがあります。下書きも削除されます。");
            }
            if busy {
                ui.colored_label(ui.visuals().warn_fg_color, "すべての作業が終了してから削除してください。");
            } else {
                ui.weak("すべての作業が終了し、ターミナルを閉じているときに削除できます。");
            }
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                accept = theme::danger(ui, enabled, "削除").clicked();
                cancel = ui.add(theme::quiet("キャンセル")).clicked();
            });
        });
        if accept || cancel || dialog.should_close() {
            self.confirm_delete = None;
        }
        (accept && enabled).then_some(Operation::Delete {
            id,
            from: self.selected,
        })
    }

    fn modal(&self) -> bool {
        self.confirm_delete.is_some() || self.setup.is_some() || self.terminal.is_some()
    }

    pub fn open_setup(&mut self, section: setup::Section) {
        self.setup = Some(setup::Setup::new(section, None));
    }

    pub(super) fn setup_section(&self) -> Option<setup::Section> {
        self.setup.as_ref().map(setup::Setup::section)
    }

    pub(super) fn can_navigate(&self) -> bool {
        !self.writing
            && self.confirm_delete.is_none()
            && self.queued.is_none()
            && self.setup.as_ref().is_none_or(setup::Setup::can_navigate)
    }

    pub(super) fn navigate(&mut self, dest: setup::Destination) {
        if let Some(setup) = &mut self.setup {
            setup.navigate(dest);
        }
    }

    pub(super) fn show_setup(&mut self, ui: &mut Ui, config: &Config) -> Option<Tab> {
        let setup = self.setup.as_mut()?;
        let action = setup.show(ui, self.pending.is_none())?;
        let ctx = ui.ctx();
        match action {
            setup::Action::Send(req) => self.start(ctx, config, Operation::Setup(req)),
            action => {
                self.setup = None;
                self.picker = ModelPicker::default();
                if matches!(action, setup::Action::Applied)
                    && let Some(view) = &mut self.view
                {
                    view.setup = None;
                    ctx.data_mut(|d| d.insert_temp(conversation::applied_id(view), true));
                }
                // Re-read expanded records with the current credential masks.
                self.reader.details.clear();
                self.refresh_now();
                self.stale = true;
                ctx.request_discard("Leave settings");
                if let setup::Action::Navigate(tab) = action {
                    return Some(tab);
                }
            }
        }
        None
    }

    pub fn show(
        &mut self,
        ui: &mut Ui,
        config: &Config,
        interactive: bool,
        sidebar_visible: bool,
        reconnecting: bool,
    ) {
        if self.pending.is_none()
            && let Some(op) = self.queued.take()
        {
            self.start(ui.ctx(), config, op);
        }
        if interactive
            && !self.stale
            && self.events.is_none()
            && let Some(view) = self
                .view
                .as_ref()
                .filter(|v| v.conversation.status.active())
            && let Some(client) = &self.client
            && self.reconnect_at.is_none_or(|at| at <= Instant::now())
        {
            self.events = Some(super::events::Events::start(
                ui.ctx(),
                client.event_client(),
                view.conversation.id,
            ));
            self.reconnect_at = None;
        }
        // Other sessions can finish while the deletion confirmation is open.
        if interactive
            && (!self.modal() || self.confirm_delete.is_some())
            && self.pending.is_none()
            && !self.refresh_paused()
        {
            let wait = self.refresh.map_or(Duration::ZERO, |t| {
                t.saturating_duration_since(Instant::now())
            });
            if wait.is_zero() {
                self.start(ui.ctx(), config, Operation::Refresh);
            } else {
                ui.ctx().request_repaint_after(wait);
            }
        }
        let free = (self.pending.is_none() || self.refreshing)
            && self.queued.is_none()
            && interactive
            && !self.modal();
        let mut op = None;
        let load_message = self.load_error.as_ref().map(ToString::to_string);
        let notice = match (&self.error, load_message.as_deref()) {
            (_, Some(message)) if self.refresh_paused() => Some(Notice::Retry(message)),
            (Some(error), _) => Some(Notice::Dismissible(error)),
            (_, Some(message)) => Some(Notice::Reconnecting(message)),
            _ if self.reconnect_at.is_some()
                && self
                    .view
                    .as_ref()
                    .is_some_and(|v| v.conversation.status.active()) =>
            {
                Some(Notice::Reconnecting(
                    "進捗に再接続しています。表示は直前の状態です。",
                ))
            }
            _ => reconnecting.then_some(Notice::Reconnecting("VM に再接続しています…")),
        };
        let mut clicked = false;
        let mut show_notice = |ui: &mut Ui| {
            if let Some(notice) = notice {
                clicked = if self.view.is_some() {
                    notice.footer(ui, "session-notice")
                } else {
                    notice.show(ui)
                };
            }
        };
        if let Some(view) = self.view.as_ref() {
            self.images.begin(
                ui.ctx(),
                view.conversation.id,
                view.transcript.first().map(|entry| entry.id),
            );
        }
        let only_files = self.files.is_some() && ui.available_width() < 795.;
        if let (Some(files), Some(view)) = (&mut self.files, self.view.as_ref()) {
            let id = view.conversation.id;
            let width = ui.available_width();
            let mut close = false;
            let mut body = |ui: &mut Ui| {
                if only_files {
                    show_notice(ui);
                }
                (close, op) = files.show(
                    ui,
                    free && !self.stale,
                    &mut self.drafts.entry(id).or_default().attachments,
                    &mut self.images,
                );
            };
            let frame = Frame::NONE
                .fill(theme::SIDEBAR)
                .inner_margin(Margin::symmetric(16, theme::TOP));
            if only_files {
                egui::CentralPanel::default()
                    .frame(frame)
                    .show(ui, &mut body);
            } else {
                egui::Panel::right("session-files")
                    .default_size((width * 0.4).clamp(344., 580.))
                    .size_range(324.0..=width - 444.)
                    .resizable(true)
                    .frame(frame)
                    .show(ui, &mut body);
            }
            if close {
                self.files = None;
                op = None;
                ui.ctx().request_discard("Close file viewer");
            }
        }
        if !only_files {
            let margin = theme::GUTTER as f32;
            let narrow = ui.ctx().content_rect().width() < 800.;
            egui::CentralPanel::default()
                .frame(Frame::NONE.inner_margin(Margin::symmetric(0, theme::TOP)))
                .show(ui, |ui| {
                    let mut bounds = ui.available_rect_before_wrap();
                    bounds = bounds.shrink2(vec2(margin, 0.));
                    ui.scope_builder(egui::UiBuilder::new().max_rect(bounds), |ui| {
                        if let Some(view) = self.view.as_deref() {
                            let id = view.conversation.id;
                            ui.push_id(id, |ui| {
                                let draft = self.drafts.entry(id).or_default();
                                draft.sync_question(view.question().map(|q| q.entry_id));
                                let mut expand = false;
                                if let Some(action) = conversation::show(
                                    ui,
                                    view,
                                    conversation::Input {
                                        reader: &mut self.reader,
                                        can_load: free
                                            && !self.stale
                                            && self.pending.is_none()
                                            && op.is_none(),
                                        draft: if draft.question.is_some() {
                                            &mut draft.answer
                                        } else {
                                            &mut draft.instruction
                                        },
                                        selection: &mut draft.selection,
                                        attachments: &draft.attachments,
                                        ready: free && !self.stale,
                                        opening_editor: self.opening_editor,
                                        writing: (self.writing
                                            && !self.changing_model
                                            && !self.opening_editor)
                                            || self.queued.is_some(),
                                        picker: &mut self.picker,
                                    },
                                    &mut self.images,
                                    (!sidebar_visible).then_some(&mut expand),
                                    &mut show_notice,
                                ) {
                                    op = Some(action);
                                }
                                if expand {
                                    if ui.ctx().content_rect().width() < 1100. {
                                        self.files = None;
                                    }
                                    self.narrow_list = narrow;
                                    self.collapsed = false;
                                    ui.ctx().request_discard("Expand sidebar");
                                }
                            });
                        } else if notice.is_some() || self.selected.is_some() || !self.loaded {
                            ui.add_space((ui.available_height() * 0.35).max(0.));
                            ui.vertical_centered(|ui| {
                                if notice.is_some() {
                                    show_notice(ui);
                                } else {
                                    ui.spinner();
                                    ui.label(if self.writing {
                                        "送信中…"
                                    } else {
                                        "読み込み中…"
                                    });
                                }
                            });
                        } else {
                            if !sidebar_visible
                                && !self.rows.is_empty()
                                && theme::icon(ui, theme::Icon::Sidebar, "一覧を開く").clicked()
                            {
                                self.narrow_list = narrow;
                                self.collapsed = false;
                                ui.ctx().request_discard("Expand sidebar");
                            }
                            ui.add_space(((ui.available_height() - 245.) * 0.42).max(0.));
                            ui.vertical_centered(|ui| {
                                ui.set_max_width(ui.available_width().min(700.));
                                ui.label(theme::heading(ui, "何をしましょうか？", theme::HEADING));
                                ui.add_space(14.);
                                ui.with_layout(Layout::top_down(Align::Min), |ui| {
                                    op = self.first.show(
                                        ui,
                                        free && !self.stale,
                                        self.writing || self.queued.is_some(),
                                        &mut self.picker,
                                    );
                                });
                                if ui
                                    .add_enabled(free, theme::quiet("モデル接続を設定"))
                                    .clicked()
                                {
                                    op = Some(Operation::Configure(setup::Section::Models, None));
                                }
                            });
                        }
                    });
                });
        }
        if clicked {
            match notice {
                Some(Notice::Dismissible(_)) => self.error = None,
                Some(Notice::Retry(_)) => {
                    self.load_error = None;
                    self.refresh = None;
                }
                _ => unreachable!(),
            }
            ui.ctx().request_repaint();
        }
        self.images.fetch(ui.ctx(), config);
        if let Some(files) = &self.files
            && files.path.is_none()
            && let Some(at) = files.next_list
        {
            let wait = at.saturating_duration_since(Instant::now());
            if wait.is_zero() {
                if self.pending.is_none() && free && op.is_none() && !self.stale {
                    op = Some(Operation::Files);
                }
            } else {
                ui.ctx().request_repaint_after(wait);
            }
        }
        if self.confirm_delete.is_some() {
            op = self.deletion_dialog(ui.ctx(), interactive);
        }
        if let Some(term) = &mut self.terminal
            && term.show(ui.ctx())
        {
            self.terminal = None;
        }
        if let Some(op) = op {
            self.start(ui.ctx(), config, op);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_incompatible_refresh_waits_for_manual_recovery() {
        let config = serde_json::from_value(serde_json::json!({
            "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
        }))
        .unwrap();
        let id = Uuid::new_v4();
        let mut sessions = Sessions::default();
        sessions.select(Some(id));
        sessions.drafts.entry(id).or_default().instruction = "unsent".into();
        for (err, pause) in [
            (anyhow::anyhow!("offline"), false),
            (
                anyhow::anyhow!("incompatible").context(ResponseFormat),
                true,
            ),
        ] {
            let (tx, rx) = mpsc::channel();
            sessions.pending = Some(rx);
            sessions.first.instruction = "unsent first instruction".into();
            sessions.queued = Some(Operation::Create {
                model: serde_json::json!({}),
                instruction: sessions.first.instruction.clone(),
                upload: None,
            });
            tx.send(Completion {
                client: Client::new(&config),
                op: Operation::Refresh,
                selected: Some(id),
                result: Err(err),
            })
            .unwrap();
            sessions.poll();
            assert!(sessions.queued.is_none() && sessions.stale);
            assert_eq!(sessions.first.instruction, "unsent first instruction");
            assert_eq!(sessions.refresh_paused(), pause);
            assert_eq!(sessions.refresh.is_none(), pause);
        }
        // An interrupted write remains visible after retrying the incompatible read.
        sessions.error = Some("Check the previous send".into());
        let ctx = Context::default();
        theme::style(&ctx);
        let frame = |sessions: &mut Sessions, events| {
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(396., 440.),
                    )),
                    events,
                    ..Default::default()
                },
                |ui| sessions.show(ui, &config, true, false, false),
            );
            output.textures_delta.clear();
            output
                .shapes
                .into_iter()
                .find_map(|s| match s.shape {
                    egui::Shape::Rect(r)
                        if r.fill == ctx.global_style().visuals.text_edit_bg_color() =>
                    {
                        Some(r.rect)
                    }
                    _ => None,
                })
                .unwrap()
        };
        let bounds = frame(&mut sessions, vec![]);
        assert!(!sessions.pending() && sessions.can_navigate());
        assert!(bounds.left() >= 0. && bounds.right() <= 396.);
        let pos = bounds.right_center() - vec2(4. + theme::CONTROL / 2., 0.);
        let click = |pressed| egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        frame(
            &mut sessions,
            vec![egui::Event::PointerMoved(pos), click(true)],
        );
        frame(&mut sessions, vec![click(false)]);
        assert!(!sessions.refresh_paused() && sessions.refresh.is_none());
        assert!(sessions.pending.is_none() && sessions.queued.is_none());
        assert_eq!(sessions.error.as_deref(), Some("Check the previous send"));
        assert_eq!(sessions.selected, Some(id));
        assert_eq!(sessions.drafts[&id].instruction, "unsent");
    }

    #[test]
    fn a_probe_keeps_the_session_and_unsaved_edits_until_a_confirmed_stop() {
        use crate::{App, Overview, Tab};
        let mut app = App::state();
        let vm = Overview {
            running: true,
            config: Some(
                serde_json::from_value(serde_json::json!({
                    "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
                }))
                .unwrap(),
            ),
            backups: vec![],
            invalid_backups: 0,
            ssh_port: Some(2222),
            disk_bytes: 42,
        };
        app.overview = Some(vm.clone());
        app.tab = Tab::Sessions;
        app.output = "previous diagnosis".into();
        let id = Uuid::new_v4();
        app.sessions.selected = Some(id);
        app.sessions.drafts.entry(id).or_default().instruction = "unsent".into();
        app.sessions.filter = "query".into();
        app.sessions.open_setup(setup::Section::Models);
        app.resources.cpus = 12;
        app.accept_check(Err(anyhow::anyhow!("lock busy")), Ok(()));
        assert!(app.overview.is_some() && app.check_error.is_some());
        app.accept_check(Ok(vm.clone()), Err(anyhow::anyhow!("offline")));
        assert!(app.check_error.is_some() && app.tab == Tab::Sessions);
        app.accept_check(Ok(vm.clone()), Ok(()));
        assert!(app.check_error.is_none() && app.tab == Tab::Sessions);
        assert_eq!(app.output, "previous diagnosis");
        assert_eq!(app.resources.cpus, 12);
        assert!(app.sessions.setup.is_some());
        assert_eq!(app.sessions.selected, Some(id));
        assert_eq!(app.sessions.filter, "query");
        app.accept_check(
            Ok(Overview {
                running: false,
                ..vm
            }),
            Ok(()),
        );
        assert!(app.tab == Tab::Settings && app.sessions.selected.is_none());
        assert_eq!(app.sessions.drafts[&id].instruction, "unsent");
    }

    #[test]
    fn search_and_refresh_keep_the_reader_mounted() {
        use crate::{App, Overview, Tab};
        let id = Uuid::new_v4();
        let mut app = App::state();
        app.overview = Some(Overview {
            config: Some(
                serde_json::from_value(serde_json::json!({
                    "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
                }))
                .unwrap(),
            ),
            running: true,
            backups: vec![],
            invalid_backups: 0,
            ssh_port: Some(2222),
            disk_bytes: 0,
        });
        app.tab = Tab::Sessions;
        app.sessions.selected = Some(id);
        app.sessions.loaded = true;
        app.sessions.rows.push(
            serde_json::from_value(serde_json::json!({
                "id": id, "title": "Reader", "status": "idle", "detail": ""
            }))
            .unwrap(),
        );
        app.sessions.filter = "no match".into();
        app.sessions.refresh = Some(Instant::now() + Duration::from_secs(60));
        let ctx = Context::default();
        let mut rects = Vec::new();
        app.sessions.searching = true;
        for (checking, failure) in [(false, false), (true, false), (false, true), (false, false)] {
            app.checking = checking;
            app.check_error = failure.then(|| "offline".into());
            app.sessions.view=Some(serde_json::from_value(serde_json::json!({
                "conversation":{"id":id,"title":"Reader","detail":"","status":"idle"},
                "usage":crate::api::test_usage(0),
                "transcript":[],"modelConfigured":true,"pendingInputs":[],"progress":{"compacting":false,"partial":""}
            })).unwrap());
            let mut output = ctx.run_ui(Default::default(), |ui| {
                app.render(ui);
            });
            output.textures_delta.clear();
            assert_eq!(app.sessions.selected, Some(id));
            assert!(app.sessions.view.is_some() && app.sessions.drafts.contains_key(&id));
            rects.push(
                output
                    .shapes
                    .iter()
                    .find_map(|shape| match &shape.shape {
                        egui::Shape::Text(t) if t.galley.text() == "Reader" => Some(t.pos),
                        _ => None,
                    })
                    .expect("conversation title remains visible"),
            );
        }
        assert!(rects.iter().all(|pos| *pos == rects[0]));
        app.sessions.collapsed = true;
        app.sessions.view.as_mut().unwrap().transcript.push(
            serde_json::from_value(serde_json::json!({
                "id":1,"messages":[
                    {"role":"user","visibleInTranscript":true,"content":"RightEdge"},
                    {"role":"assistant","visibleInTranscript":true,"content":"LeftEdge"}
                ]
            }))
            .unwrap(),
        );
        app.sessions.drafts.get_mut(&id).unwrap().instruction = "unsent".into();
        let mut previous = None;
        for (width, error) in [
            (680., false),
            (1298., false),
            (2048., false),
            (2048., true),
            (2048., false),
        ] {
            app.sessions.error = error.then(|| "Editor failed. ".repeat(20));
            let mut frame = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(width, 624.),
                    )),
                    ..Default::default()
                },
                |ui| app.render(ui),
            );
            frame.textures_delta.clear();
            let bubble = |fill, text: &str| {
                let label = frame
                    .shapes
                    .iter()
                    .find_map(|s| match &s.shape {
                        egui::Shape::Text(t) if t.galley.text() == text => {
                            Some(t.visual_bounding_rect())
                        }
                        _ => None,
                    })
                    .expect("message text");
                frame
                    .shapes
                    .iter()
                    .find_map(|s| match &s.shape {
                        egui::Shape::Rect(r)
                            if r.fill == fill && r.rect.shrink(6.).contains_rect(label) =>
                        {
                            Some(r.rect)
                        }
                        _ => None,
                    })
                    .expect("padded message frame around text")
            };
            let request = bubble(theme::REQUEST, "RightEdge");
            let reply = bubble(theme::REPLY, "LeftEdge");
            assert!(request.bottom() < reply.top());
            let inset = theme::GUTTER as f32;
            let composer = frame
                .shapes
                .iter()
                .find_map(|s| match &s.shape {
                    egui::Shape::Rect(r)
                        if r.fill == ctx.global_style().visuals.text_edit_bg_color()
                            && r.rect.width() > 300. =>
                    {
                        Some(r.rect)
                    }
                    _ => None,
                })
                .expect("composer");
            assert_eq!(composer.left(), theme::RAIL_WIDTH + inset);
            assert_eq!(composer.right(), width - inset);
            let left = reply.left() - composer.left();
            let right = composer.right() - request.right();
            assert!((8.0..=20.0).contains(&left));
            assert!((left - right).abs() < 1.);
            if width == 2048. {
                let send = frame
                    .shapes
                    .iter()
                    .find_map(|shape| match &shape.shape {
                        egui::Shape::Circle(c) if c.radius > theme::CONTROL / 3. => Some(c.center),
                        _ => None,
                    })
                    .expect("send button");
                let title = frame
                    .shapes
                    .iter()
                    .find_map(|shape| match &shape.shape {
                        egui::Shape::Text(t) if t.galley.text() == "Reader" => Some(t.pos),
                        _ => None,
                    })
                    .unwrap();
                assert_eq!(
                    *previous.get_or_insert((title, composer, send)),
                    (title, composer, send)
                );
                assert_eq!(app.sessions.drafts[&id].instruction, "unsent");
            }
        }
    }

    #[test]
    fn new_session_submits_the_full_multiline_instruction_only_on_explicit_send() {
        let ctx = Context::default();
        let mut first = conversation::FirstMessage::default();
        first.focus = true;
        let mut frame = |ready, events| {
            let mut action = None;
            ctx.run_ui(
                egui::RawInput {
                    events,
                    ..Default::default()
                },
                |ui| {
                    action = first.show(ui, ready, !ready, &mut Default::default());
                },
            )
            .textures_delta
            .clear();
            action
        };
        let enter = |modifiers| egui::Event::Key {
            key: egui::Key::Enter,
            physical_key: None,
            pressed: true,
            repeat: false,
            modifiers,
        };
        assert!(frame(false, vec![egui::Event::Text("ignored".into())]).is_none());
        assert!(frame(true, vec![]).is_none());
        assert!(frame(true, vec![enter(egui::Modifiers::COMMAND)]).is_none());
        assert!(
            frame(
                true,
                vec![
                    egui::Event::Text("Report".into()),
                    enter(egui::Modifiers::NONE)
                ]
            )
            .is_none()
        );
        let long = "😀".repeat(250);
        assert!(frame(true, vec![egui::Event::Text(long.clone())]).is_none());
        assert!(
            matches!(frame(true,vec![enter(egui::Modifiers::COMMAND)]),Some(Operation::Create{instruction,upload:None,..}) if instruction==format!("Report\n{long}"))
        );
    }

    #[test]
    fn selecting_on_a_narrow_window_returns_to_the_conversation() {
        let mut sessions = Sessions::default();
        let ctx = Context::default();
        let visible = |sessions: &mut Sessions, width| {
            let mut result = false;
            ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(width, 500.),
                    )),
                    ..Default::default()
                },
                |ui| result = sessions.list_visible(ui),
            )
            .textures_delta
            .clear();
            result
        };
        assert!(!visible(&mut sessions, 680.));
        let id = Uuid::new_v4();
        sessions.rows.push(
            serde_json::from_value(serde_json::json!({
                "id": id, "title": "Test", "detail": "", "status": "idle"
            }))
            .unwrap(),
        );
        assert!(!visible(&mut sessions, 680.));
        sessions.narrow_list = true;
        sessions.select(Some(id));
        assert!(!visible(&mut sessions, 799.));
        assert!(visible(&mut sessions, 800.));
        sessions.collapsed = true;
        assert!(!visible(&mut sessions, 952.));
        sessions.compose();
        assert!(!visible(&mut sessions, 952.));
        assert!(sessions.first.focus);
    }

    #[test]
    fn a_question_never_inherits_an_instruction_or_another_answer() {
        let mut sessions = Sessions::default();
        let (id, other) = (Uuid::new_v4(), Uuid::new_v4());
        sessions.select(Some(id));
        let draft = sessions.drafts.entry(id).or_default();
        draft.instruction.push_str("next task");
        draft.attachments.push("a.csv".into());
        draft.sync_question(Some(1));
        assert!(draft.answer.is_empty() && draft.selection.is_none());
        draft.answer.push_str("first answer");
        draft.selection = Some(2);
        sessions.select(Some(other));
        let second = sessions.drafts.entry(other).or_default();
        second.sync_question(Some(1));
        assert!(!second.has_text());
        sessions.select(Some(id));
        let draft = sessions.drafts.get_mut(&id).unwrap();
        draft.sync_question(Some(1));
        assert_eq!(draft.answer, "first answer");
        assert_eq!(draft.selection, Some(2));
        draft.sync_question(Some(2));
        assert!(draft.answer.is_empty() && draft.selection.is_none());
        draft.sync_question(None);
        assert_eq!(draft.instruction, "next task");
        assert_eq!(draft.attachments, ["a.csv"]);
    }

    #[test]
    fn a_refresh_can_invalidate_a_queued_answer_before_dispatch() {
        let id = Uuid::new_v4();
        let view = |entry| {
            serde_json::from_value(serde_json::json!({
                "conversation":{"id":id,"title":"Review","detail":"","status":"idle"},
                "usage":crate::api::test_usage(0),"modelConfigured":true,"pendingInputs":[],
                "question":{"entryId":entry,"question":"Which?","options":["A","B"]},
                "transcript":[],"progress":{"compacting":false,"partial":""}
            }))
            .unwrap()
        };
        let mut sessions = Sessions::default();
        sessions.select(Some(id));
        sessions.queued = Some(Operation::Answer(
            serde_json::json!({"entryId":7,"option":1}),
        ));
        sessions.replace_view(view(7));
        assert!(sessions.queued.is_some());
        sessions.replace_view(view(8));
        assert!(sessions.queued.is_none() && sessions.error.is_some());
    }

    #[test]
    fn streaming_preserves_older_pages_and_never_switches_to_a_stale_session() {
        use crate::events::Events;
        let id = Uuid::new_v4();
        let snapshot = |id: Uuid, status: &str, partial: &str, tokens| -> Box<View> {
            serde_json::from_value(serde_json::json!({
                "conversation":{"id":id,"title":"Reader","detail":"","status":status},
                "usage":crate::api::test_usage(tokens),
                "transcript":[{"id":2,"messages":[]}],"modelConfigured":true,
                "pendingInputs":[],"progress":{"compacting":false,"partial":partial}
            }))
            .unwrap()
        };
        let mut original = snapshot(id, "running", "", 0);
        original.transcript.push(crate::api::Entry {
            id: 1,
            messages: vec![],
        });
        original.cursor = Some("older".into());
        let mut sessions = Sessions {
            selected: Some(id),
            view: Some(original),
            ..Default::default()
        };
        for (source, partial, tokens) in [(id, "first", 1234), (Uuid::new_v4(), "stale", 9999)] {
            sessions.events = Some(Events::buffered(
                Some(snapshot(source, "running", partial, tokens)),
                false,
            ));
            sessions.poll_events();
            let view = sessions.view.as_ref().unwrap();
            assert_eq!(view.progress.partial, "first");
            assert_eq!(view.usage.total.total_tokens, 1234);
            assert_eq!(view.transcript.len(), 2);
            assert_eq!(view.cursor.as_deref(), Some("older"));
        }
        sessions.events = Some(Events::buffered(None, true));
        sessions.poll_events();
        assert!(sessions.events.is_none() && sessions.reconnect_at.is_some());
        let mut other = snapshot(Uuid::new_v4(), "idle", "", 0).conversation;
        other.activity_at = 25;
        sessions.rows = vec![other, snapshot(id, "running", "", 0).conversation];
        let mut reply = snapshot(id, "idle", "", 2345);
        reply.conversation.activity_at = 30;
        sessions.events = Some(Events::buffered(Some(reply), true));
        sessions.poll_events();
        assert_eq!(sessions.rows[0].id, id);
        assert_eq!(sessions.rows[0].activity_at, 30);
        assert_eq!(sessions.selected, Some(id));
        assert!(sessions.events.is_none() && sessions.refresh.is_none());
        let view = sessions.view.unwrap();
        assert!(!view.conversation.status.active());
        assert_eq!(view.usage.total.total_tokens, 2345);
    }

    #[test]
    fn loading_history_while_streaming_never_splices_across_a_gap() {
        use crate::{api::Page, events::Events};
        let id = Uuid::new_v4();
        let snapshot = |entries: [u64; 2], cursor: &str| {
            serde_json::from_value(serde_json::json!({
                "conversation":{"id":id,"title":"Reader","detail":"","status":"running"},
                "usage":crate::api::test_usage(42),
                "transcript":entries.map(|n|serde_json::json!({"id":n,"messages":[]})),
                "cursor":cursor,"modelConfigured":true,"pendingInputs":[],
                "progress":{"compacting":false,"partial":""}
            }))
            .unwrap()
        };
        let config: Config = serde_json::from_value(serde_json::json!({
            "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
        }))
        .unwrap();
        for (latest, expected) in [([4, 3], vec![4, 3, 2, 1]), ([7, 6], vec![7, 6])] {
            let (tx, rx) = mpsc::channel();
            let mut sessions = Sessions {
                selected: Some(id),
                view: Some(snapshot([3, 2], "before-2")),
                pending: Some(rx),
                refreshing: true,
                ..Default::default()
            };
            sessions.start(
                &Context::default(),
                &config,
                Operation::Older("before-2".into()),
            );
            sessions.events = Some(Events::buffered(Some(snapshot(latest, "new")), false));
            tx.send(Completion {
                client: Client::new(&config),
                op: sessions.queued.take().unwrap(),
                selected: Some(id),
                result: Ok(Reply::Older(Page {
                    transcript: vec![crate::api::Entry {
                        id: 1,
                        messages: vec![],
                    }],
                    cursor: None,
                })),
            })
            .unwrap();
            sessions.poll();
            let view = sessions.view.unwrap();
            assert_eq!(
                view.transcript.iter().map(|e| e.id).collect::<Vec<_>>(),
                expected
            );
            assert_eq!(view.cursor.as_deref(), (latest == [7, 6]).then_some("new"));
        }
    }

    #[test]
    fn sidebar_removal_is_confirmed_by_id_and_preserves_the_open_draft() {
        use serde_json::json;
        let open = Uuid::new_v4();
        let old = Uuid::new_v4();
        let row = |id: Uuid, title: &str| {
            serde_json::from_value(json!({
                "id":id,"title":title,"status":"idle","detail":"","activityAt":1700000000000_i64
            }))
            .unwrap()
        };
        let mut s = Sessions {
            selected: Some(open),
            rows: vec![row(open, "Open"), row(old, "Old")],
            ..Default::default()
        };
        for id in [open, old] {
            s.drafts.entry(id).or_default().instruction = "unsent".into();
        }
        let ctx = Context::default();
        theme::style(&ctx);
        let frame = |s: &mut Sessions, events| {
            let mut op = None;
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(800., 540.),
                    )),
                    events,
                    ..Default::default()
                },
                |ui| {
                    ui.set_width(230.);
                    s.sidebar(ui);
                    op = s.deletion_dialog(ui.ctx(), true);
                },
            );
            output.textures_delta.clear();
            let labels = output
                .shapes
                .iter()
                .filter_map(|shape| match &shape.shape {
                    egui::Shape::Text(t) => {
                        Some((t.galley.text().to_owned(), t.pos + t.galley.size() * 0.5))
                    }
                    _ => None,
                })
                .collect::<HashMap<_, _>>();
            (labels, op)
        };
        let click = |s: &mut Sessions, pos| {
            let event = |pressed| egui::Event::PointerButton {
                pos,
                button: egui::PointerButton::Primary,
                pressed,
                modifiers: egui::Modifiers::NONE,
            };
            frame(s, vec![egui::Event::PointerMoved(pos), event(true)]);
            frame(s, vec![event(false)]).1
        };
        let trash = |s: &mut Sessions| {
            let (labels, _) = frame(s, vec![]);
            let pos = egui::pos2(214., labels["Old"].y);
            assert!(click(s, pos).is_none());
            assert_eq!(s.confirm_delete, Some(old));
            assert_eq!(s.selected, Some(open));
            frame(s, vec![]);
            frame(s, vec![]).0
        };
        let dialog = trash(&mut s);
        assert!(dialog.keys().any(|t| t.contains("未送信の下書き")));
        assert!(click(&mut s, dialog["キャンセル"]).is_none());
        assert!(s.confirm_delete.is_none());
        assert_eq!(s.drafts.len(), 2);
        frame(&mut s, vec![]);
        s.rows[0].status = Status::Running;
        let busy = trash(&mut s);
        assert!(click(&mut s, busy["削除"]).is_none());
        assert_eq!(s.confirm_delete, Some(old));
        s.rows[0].status = Status::Idle;
        s.rows.reverse();
        frame(&mut s, vec![]);
        let dialog = frame(&mut s, vec![]).0;
        let op = click(&mut s, dialog["削除"]).unwrap();
        assert!(matches!(op,Operation::Delete{id,from:Some(current)} if id==old && current==open));
        assert_eq!(s.drafts.len(), 2);
        let config = serde_json::from_value(json!({
            "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
        }))
        .unwrap();
        let (tx, rx) = mpsc::channel();
        s.pending = Some(rx);
        tx.send(Completion {
            client: Client::new(&config),
            op,
            selected: Some(open),
            result: Ok(Reply::Deleted(old)),
        })
        .unwrap();
        s.poll();
        assert_eq!(s.rows.len(), 1);
        assert_eq!(s.selected, Some(open));
        assert_eq!(s.drafts[&open].instruction, "unsent");
        assert!(!s.drafts.contains_key(&old));
    }

    #[test]
    fn deletion_clears_only_the_confirmed_session_after_success() {
        let id = Uuid::new_v4();
        let other = Uuid::new_v4();
        let config: Config = serde_json::from_value(serde_json::json!({
            "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
        }))
        .unwrap();
        let mut sessions = Sessions {
            selected: Some(id),
            ..Default::default()
        };
        for key in [id, other] {
            sessions.drafts.entry(key).or_default().instruction = "保存前".into();
            sessions.rows.push(
                serde_json::from_value(serde_json::json!({
                    "id":key,"title":"Test","status":"idle","detail":""
                }))
                .unwrap(),
            );
        }
        sessions.start(&Context::default(), &config, Operation::ConfirmDelete);
        assert!(sessions.modal() && !sessions.can_navigate() && !sessions.pending());
        sessions.select(Some(other));
        assert!(sessions.confirm_delete.is_none());
        assert_eq!(sessions.drafts.len(), 2);
        sessions.select(Some(id));
        let (tx, rx) = mpsc::channel();
        sessions.pending = Some(rx);
        tx.send(Completion {
            client: Client::new(&config),
            op: Operation::Delete { id, from: Some(id) },
            selected: Some(id),
            result: Ok(Reply::Deleted(id)),
        })
        .unwrap();
        sessions.poll();
        assert!(sessions.selected.is_none());
        assert_eq!(sessions.rows.len(), 1);
        assert_eq!(sessions.rows[0].id, other);
        assert!(!sessions.drafts.contains_key(&id));
        assert_eq!(sessions.drafts[&other].instruction, "保存前");
    }

    #[test]
    fn confirmed_creation_queues_one_send_and_an_ambiguous_send_keeps_the_scoped_draft() {
        let config = serde_json::from_value(serde_json::json!({
            "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":8080
        }))
        .unwrap();
        let id = Uuid::new_v4();
        let mut sessions = Sessions::default();
        let complete = |s: &mut Sessions, op, result| {
            let (tx, rx) = mpsc::channel();
            s.pending = Some(rx);
            tx.send(Completion {
                client: Client::new(&config),
                op,
                selected: s.selected,
                result,
            })
            .unwrap();
            s.poll();
        };
        let text = "最初の指示\n追加の条件";
        sessions.first.instruction = text.into();
        complete(
            &mut sessions,
            Operation::Create {
                model: serde_json::json!({}),
                instruction: text.into(),
                upload: None,
            },
            Ok(Reply::Created(id)),
        );
        assert_eq!(sessions.selected, Some(id));
        assert!(sessions.first.instruction.is_empty());
        let send = sessions.queued.take().unwrap();
        assert!(matches!(&send,Operation::Message(input) if input["text"] == text));
        complete(
            &mut sessions,
            send,
            Err(anyhow::anyhow!("lost acknowledgement")),
        );
        assert_eq!(sessions.drafts[&id].instruction, text);
        assert!(sessions.queued.is_none());
        sessions.compose();
        sessions.first.instruction = "別の作業".into();
        sessions.select(Some(id));
        assert_eq!(sessions.drafts[&id].instruction, text);
        complete(
            &mut sessions,
            Operation::Message(serde_json::json!({"text":text})),
            Ok(Reply::Changed),
        );
        assert!(sessions.drafts[&id].instruction.is_empty());
        assert_eq!(sessions.first.instruction, "別の作業");

        sessions.compose();
        let upload = Uuid::new_v4();
        complete(
            &mut sessions,
            Operation::Create {
                model: serde_json::json!({}),
                instruction: "別の作業".into(),
                upload: Some(crate::files::Transfer::Upload("sample.csv".into())),
            },
            Ok(Reply::Created(upload)),
        );
        assert_eq!(sessions.selected, Some(upload));
        assert!(matches!(
            sessions.queued.take(),
            Some(Operation::Transfer(crate::files::Transfer::Upload(_)))
        ));
        assert_eq!(sessions.drafts[&upload].instruction, "別の作業");

        sessions.compose();
        sessions.first.instruction = "再試行".into();
        complete(
            &mut sessions,
            Operation::Create {
                model: serde_json::json!({}),
                instruction: "再試行".into(),
                upload: None,
            },
            Ok(Reply::Created(upload)),
        );
        assert!(sessions.queued.is_none());
        assert_eq!(sessions.drafts[&upload].instruction, "別の作業");
        assert_eq!(sessions.first.instruction, "再試行");
    }

    #[test]
    fn failed_creation_keeps_the_instruction_for_reconciliation() {
        let mut sessions = Sessions::default();
        sessions.first.instruction = "new session".into();
        sessions.failed("timeout".into());
        assert!(sessions.stale && sessions.error.is_some());
        assert!(sessions.refresh.is_some() && sessions.queued.is_none());
        sessions.disconnect();
        assert_eq!(sessions.first.instruction, "new session");
    }
}
