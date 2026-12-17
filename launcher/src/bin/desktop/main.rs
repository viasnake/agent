#![cfg_attr(windows, windows_subsystem = "windows")]

mod api;
mod conversation;
mod files;
mod images;
mod login;
mod markdown;
mod model_picker;
mod sessions;
mod setup;
mod terminal;
mod theme;
#[cfg(any(windows, target_os = "macos"))]
mod tray;
mod view;

use agent_launcher::{Action, Launcher, Overview, Resources};
use anyhow::Result;
use eframe::egui::{self, ViewportCommand as Window};
use login::Login;
use std::sync::mpsc::{self, Receiver, Sender};

// Background workers acquire the launcher's exclusive VM lock. Queue local reads
// behind one another instead of reporting spurious lock failures.
static VM_ACCESS: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn icon() -> egui::IconData {
    let mut rgba = Vec::with_capacity(4096);
    for y in 0..32 {
        for x in 0..32 {
            let color = if (x - 16_i32).abs() > 13 && !(3..29).contains(&y) {
                [0; 4]
            } else if (7..25).contains(&x) && ((8..14).contains(&y) || (18..24).contains(&y)) {
                if (19..22).contains(&x) && (10..12).contains(&(y % 10 + 10)) {
                    theme::BLUE.to_array()
                } else {
                    theme::SIDEBAR.to_array()
                }
            } else {
                theme::BLUE.to_array()
            };
            rgba.extend(color);
        }
    }
    egui::IconData {
        rgba,
        width: 32,
        height: 32,
    }
}

fn main() -> eframe::Result {
    let mode = Login::from_arg(&std::env::args().nth(1).unwrap_or_default());
    let opts = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("Agent")
            .with_icon(icon())
            .with_inner_size([952., 624.])
            .with_min_inner_size([680., 440.]),
        ..Default::default()
    };
    eframe::run_native(
        "Agent",
        opts,
        Box::new(move |cc| Ok(Box::new(App::new(&cc.egui_ctx, mode)))),
    )
}

#[derive(Clone, Copy, PartialEq)]
enum Tab {
    Sessions,
    Vm,
    Maintenance,
    Settings,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum AfterStop {
    Resources,
    Exit,
    Maintenance,
}

#[derive(Clone)]
enum Confirmation {
    Run(Action),
    StopForResources,
}

enum Event {
    #[cfg(any(windows, target_os = "macos"))]
    Menu(String),
    Progress(String),
    Checked(Result<Overview>, Result<()>),
    VmChanged,
    Done(Result<Overview>, Result<String>),
}

struct App {
    #[cfg(any(windows, target_os = "macos"))]
    tray: Option<tray::Tray>,
    sender: Sender<Event>,
    events: Receiver<Event>,
    overview: Option<Overview>,
    resources: Resources,
    tab: Tab,
    sessions: sessions::Sessions,
    hidden: bool,
    check_at: std::time::Instant,
    checking: bool,
    check_error: Option<String>,
    initial: bool,
    open_sessions: bool,
    result_tab: Tab,
    pending: Option<Confirmation>,
    busy: bool,
    busy_label: &'static str,
    progress: String,
    output: String,
    failed: bool,
    login: Login,
    login_error: Option<String>,
    after_stop: Option<AfterStop>,
    quitting: bool,
}

impl App {
    fn state() -> Self {
        let (sender, events) = mpsc::channel();
        Self {
            #[cfg(any(windows, target_os = "macos"))]
            tray: None,
            sender,
            events,
            overview: None,
            resources: Resources::default(),
            tab: Tab::Vm,
            sessions: sessions::Sessions::default(),
            hidden: false,
            check_at: std::time::Instant::now(),
            checking: false,
            check_error: None,
            initial: true,
            open_sessions: false,
            result_tab: Tab::Vm,
            pending: None,
            busy: false,
            busy_label: "",
            progress: String::new(),
            output: String::new(),
            failed: false,
            login_error: None,
            login: Login::Off,
            after_stop: None,
            quitting: false,
        }
    }

    fn new(ctx: &egui::Context, mode: Login) -> Self {
        theme::style(ctx);
        let mut app = Self::state();
        match login::get() {
            Ok(login) => app.login = login,
            Err(error) => app.login_error = Some(error.to_string()),
        }
        #[cfg(any(windows, target_os = "macos"))]
        {
            app.tray = tray::Tray::new(ctx.clone(), app.sender.clone()).ok();
        }
        let at_login = mode != Login::Off && mode == app.login;
        if at_login && app.has_tray() {
            app.hidden = true;
            ctx.send_viewport_cmd(Window::Visible(false));
        }
        let start = (at_login && mode == Login::Vm).then_some(Action::Start);
        app.run(ctx, start, false);
        app
    }

    fn has_tray(&self) -> bool {
        #[cfg(any(windows, target_os = "macos"))]
        {
            self.tray.is_some()
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            false
        }
    }

    fn status(&self) -> &'static str {
        if self.busy {
            return "処理中";
        }
        match &self.overview {
            None => "確認できません",
            Some(vm) if vm.config.is_none() => "未作成",
            Some(vm) if vm.running => "稼働中",
            Some(_) => "停止中",
        }
    }

    fn sync_tray(&self) {
        #[cfg(any(windows, target_os = "macos"))]
        if let Some(tray) = &self.tray {
            let vm = self.overview.as_ref();
            tray.update(
                self.status(),
                vm.is_some_and(|v| v.config.is_some()),
                vm.is_some_and(|v| v.running),
                self.busy || self.checking,
            );
        }
    }

    fn check(&mut self, ctx: &egui::Context, automatic: bool) {
        if self.checking || self.busy {
            return;
        }
        let running = self.overview.as_ref().is_some_and(|vm| vm.running);
        // Session requests already check service reachability. A full probe
        // creates a browser session, so reserve it for changes and recovery.
        let quick = automatic && self.overview.is_some() && self.check_error.is_none();
        if quick {
            let interval = std::time::Duration::from_secs(8);
            self.check_at = std::time::Instant::now() + interval;
            ctx.request_repaint_after(interval);
        } else {
            self.checking = true;
        }
        let tx = self.sender.clone();
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let _guard = VM_ACCESS.lock().unwrap_or_else(|e| e.into_inner());
            let event = if quick {
                if agent_launcher::vm_running().is_ok_and(|v| v == running) {
                    return;
                }
                Event::VmChanged
            } else {
                match Launcher::open() {
                    Ok(launcher) => {
                        let result = launcher.run(Action::Status, false, &|_| {});
                        Event::Checked(launcher.overview(), result)
                    }
                    Err(err) => Event::Checked(Err(err), Ok(())),
                }
            };
            let _ = tx.send(event);
            ctx.request_repaint();
        });
    }

    fn accept_check(&mut self, overview: Result<Overview>, result: Result<()>) {
        let next = match overview {
            Ok(vm) => vm,
            Err(err) => {
                self.check_error = Some(format!("{err:#}"));
                return;
            }
        };
        self.check_error = result.err().map(|err| format!("{err:#}"));
        let previous = self.overview.as_ref();
        let replaced = previous.and_then(|vm| vm.config.as_ref()) != next.config.as_ref();
        if replaced || previous.is_some_and(|vm| vm.running != next.running) {
            self.sessions.disconnect();
            self.pending = None;
            if replaced {
                self.resources = next
                    .config
                    .as_ref()
                    .map(|c| c.resources)
                    .unwrap_or_default();
            }
            if !next.running && self.tab == Tab::Sessions {
                self.tab = Tab::Vm;
            }
        }
        if self.overview.is_none() {
            self.failed = false;
            self.output.clear();
        }
        self.overview = Some(next);
    }

    fn run(&mut self, ctx: &egui::Context, action: Option<Action>, diagnostics: bool) {
        if !self.initial && action.is_none() && !diagnostics {
            self.check(ctx, false);
            return;
        }
        if self.busy
            || self.checking
            || (self.sessions.pending()
                && !(action == Some(Action::Stop) && self.sessions.can_stop()))
        {
            return;
        }
        if matches!(
            action,
            Some(Action::Start | Action::Init(_) | Action::Stop | Action::Restart)
        ) {
            self.tab = Tab::Vm;
        }
        self.result_tab = self.tab;
        self.open_sessions = matches!(action, Some(Action::Init(_) | Action::Start));
        if matches!(
            action,
            Some(Action::Restart | Action::Stop | Action::Update { .. })
        ) {
            self.sessions.disconnect();
        }
        self.busy = true;
        self.busy_label = match action {
            Some(Action::Start) => "起動中",
            Some(Action::Init(_)) => "作成中",
            Some(Action::Stop) => "停止処理中",
            Some(Action::Restart) => "再起動中",
            Some(Action::Update { .. }) => "更新中",
            Some(Action::Backup) => "作成中",
            Some(Action::DeleteBackup(_)) => "削除中",
            Some(Action::Restore(_)) => "復元中",
            Some(Action::Resize { .. }) => "保存中",
            _ => "確認中",
        };
        self.progress = match action {
            Some(Action::Start) => "仮想マシンを起動しています",
            Some(Action::Update { .. }) => "Agent を更新しています",
            Some(Action::Doctor) => "動作を確認しています",
            Some(Action::Logs) => "ログを取得しています",
            Some(Action::Resize { .. }) => "仮想マシンの設定を保存しています",
            None if !diagnostics => "仮想マシンを確認しています",
            Some(Action::Backup) => "バックアップを作成しています",
            Some(Action::DeleteBackup(_)) => "バックアップを削除しています",
            Some(Action::Restore(_)) => "バックアップを検証・復元しています",
            Some(Action::Stop | Action::Restart) => "VM の停止を待っています",
            Some(Action::Init(_)) => "仮想化を確認しています",
            _ => "処理しています",
        }
        .into();
        self.output.clear();
        self.failed = false;
        self.sync_tray();
        let ctx = ctx.clone();
        let tx = self.sender.clone();
        std::thread::spawn(move || {
            let send = |event| {
                let _ = tx.send(event);
                ctx.request_repaint();
            };
            let result = Launcher::open().map(|launcher| {
                let mut result = Ok(String::new());
                if diagnostics {
                    result = launcher.open_diagnostics().map(|_| String::new());
                } else if let Some(action) = action {
                    let messages = std::cell::RefCell::new(Vec::new());
                    let log = matches!(
                        action,
                        Action::Doctor | Action::Logs | Action::DeleteBackup(_)
                    );
                    let run = launcher.run(action, false, &|text| {
                        if log {
                            messages.borrow_mut().push(text.to_owned());
                        } else {
                            send(Event::Progress(text.to_owned()));
                        }
                    });
                    result = run.map(|_| {
                        if log {
                            messages.into_inner().join("\n")
                        } else {
                            String::new()
                        }
                    });
                }
                (launcher.overview(), result)
            });
            let (overview, output) = result.unwrap_or_else(|err| (Err(err), Ok(String::new())));
            send(Event::Done(overview, output));
        });
    }

    fn show(&mut self, ctx: &egui::Context) {
        self.hidden = false;
        ctx.send_viewport_cmd(Window::Visible(true));
        ctx.send_viewport_cmd(Window::Minimized(false));
        ctx.send_viewport_cmd(Window::Focus);
    }

    fn quit(&mut self, ctx: &egui::Context) {
        if self.busy {
            return;
        }
        if self.overview.as_ref().is_some_and(|v| v.running)
            || !agent_launcher::vm_running().is_ok_and(|v| !v)
        {
            self.show(ctx);
            self.pending = Some(Confirmation::Run(Action::Stop));
        } else if !self.sessions.writing() {
            self.quitting = true;
            ctx.send_viewport_cmd(Window::Close);
        }
    }

    fn stopped(&mut self, ctx: &egui::Context) {
        let Some(next) = self.after_stop.take() else {
            return;
        };
        if self.failed {
            self.output = format!("VM の停止を確認できませんでした。\n{}", self.output);
            return;
        }
        if !self.overview.as_ref().is_some_and(|v| !v.running) {
            self.failed = true;
            self.output = "VM の停止を確認できませんでした。".into();
            self.tab = Tab::Vm;
            self.show(ctx);
        } else if next == AfterStop::Exit {
            self.quitting = true;
            ctx.send_viewport_cmd(Window::Close);
        } else {
            self.tab = if next == AfterStop::Maintenance {
                Tab::Maintenance
            } else {
                Tab::Vm
            };
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn menu(&mut self, ctx: &egui::Context, id: &str) {
        match id {
            "quit" => self.quit(ctx),
            "open" if !self.busy && !self.checking => {
                self.show(ctx);
                if self.overview.as_ref().is_some_and(|vm| vm.running) {
                    self.tab = Tab::Sessions;
                } else {
                    self.run(ctx, Some(Action::Start), false);
                }
            }
            "restart" if !self.busy => {
                self.show(ctx);
                self.pending = Some(Confirmation::Run(Action::Restart));
            }
            _ => {
                self.show(ctx);
                if !self.failed && !self.busy {
                    self.run(ctx, None, false);
                }
            }
        }
    }
}

impl eframe::App for App {
    fn logic(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        self.sessions.poll();
        if !self.hidden && !self.busy && !self.checking {
            let now = std::time::Instant::now();
            if now >= self.check_at {
                self.check(ctx, true);
            } else {
                ctx.request_repaint_after(self.check_at - now);
            }
        }
        if !self.quitting && ctx.input(|i| i.viewport().close_requested()) {
            ctx.send_viewport_cmd(Window::CancelClose);
            self.quit(ctx);
        }
        while let Ok(event) = self.events.try_recv() {
            match event {
                #[cfg(any(windows, target_os = "macos"))]
                Event::Menu(id) => self.menu(ctx, &id),
                Event::VmChanged => self.check(ctx, false),
                Event::Checked(overview, result) => {
                    self.checking = false;
                    self.check_at = std::time::Instant::now() + std::time::Duration::from_secs(8);
                    self.accept_check(overview, result);
                    self.sync_tray();
                    ctx.request_repaint_after(std::time::Duration::from_secs(8));
                }
                Event::Progress(text) if text.starts_with("http://") => {}
                Event::Progress(text) => {
                    self.progress = match text.as_str() {
                        "Waiting for Fedora Cloud" => "Fedora Cloud の起動を待っています".into(),
                        "Installing Agent" => "Agent をインストールしています".into(),
                        "Creating VM disks" => "仮想ディスクを作成しています".into(),
                        s if s.starts_with("Downloading ") => {
                            "Fedora Cloud をダウンロードしています".into()
                        }
                        _ => text,
                    }
                }
                Event::Done(overview, output) => {
                    self.busy = false;
                    self.check_at = std::time::Instant::now() + std::time::Duration::from_secs(8);
                    ctx.request_repaint_after(std::time::Duration::from_secs(8));
                    self.check_error = None;
                    let error = output
                        .as_ref()
                        .err()
                        .or(overview.as_ref().err())
                        .map(|err| format!("{err:#}"));
                    let previous = self.overview.as_ref().and_then(|vm| vm.config.as_ref());
                    let next = overview.ok();
                    let config = next.as_ref().and_then(|vm| vm.config.as_ref());
                    let running = next.as_ref().is_some_and(|vm| vm.running);
                    if previous != config || !running {
                        self.sessions.disconnect();
                    }
                    if previous != config {
                        self.resources = config.map(|c| c.resources).unwrap_or_default();
                    }
                    self.overview = next;
                    self.failed = error.is_some();
                    self.output = error.unwrap_or_else(|| output.unwrap_or_default());
                    if self.failed {
                        if self.result_tab == Tab::Sessions || self.overview.is_none() {
                            self.result_tab = Tab::Vm;
                        }
                        self.tab = self.result_tab;
                        self.show(ctx);
                    } else if !running && self.tab == Tab::Sessions {
                        self.tab = Tab::Vm;
                    } else if running && (self.initial || self.open_sessions) {
                        self.tab = Tab::Sessions;
                    }
                    if self.initial || self.open_sessions {
                        self.sessions.refresh_now();
                    }
                    self.initial = false;
                    self.stopped(ctx);
                    self.sync_tray();
                }
            }
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _: &mut eframe::Frame) {
        self.render(ui);
    }
}

#[cfg(test)]
mod shutdown_tests {
    use super::*;

    #[test]
    fn exit_requires_a_confirmed_stop_and_maintenance_keeps_the_window_open() {
        let ctx = egui::Context::default();
        for (running, failed, next, exit) in [
            (true, false, AfterStop::Exit, false),
            (false, true, AfterStop::Exit, false),
            (false, false, AfterStop::Maintenance, false),
            (false, false, AfterStop::Resources, false),
            (false, false, AfterStop::Exit, true),
        ] {
            let mut app = App::state();
            app.tab = Tab::Maintenance;
            app.overview = Some(Overview {
                config: None,
                running,
                backups: vec![],
                invalid_backups: 0,
                disk_bytes: 0,
            });
            app.failed = failed;
            app.after_stop = Some(next);
            app.stopped(&ctx);
            assert_eq!(app.quitting, exit);
            assert!(app.after_stop.is_none());
            if next == AfterStop::Resources {
                assert!(app.tab == Tab::Vm);
            } else if next == AfterStop::Maintenance {
                assert!(app.tab == Tab::Maintenance);
            }
            assert_eq!(app.failed, failed || running);
        }
    }
}
