#![cfg_attr(windows, windows_subsystem = "windows")]

mod login;
#[cfg(any(windows, target_os = "macos"))]
mod tray;
mod view;

use agent_launcher::{Action, Launcher, Overview, Resources};
use anyhow::Result;
use eframe::egui::{self, ViewportCommand as Window};
use login::Login;
use std::sync::mpsc::{self, Receiver, Sender};

fn icon() -> egui::IconData {
    let mut rgba = Vec::with_capacity(4096);
    for y in 0..32 {
        for x in 0..32 {
            let color = if (x - 16_i32).abs() > 13 && !(3..29).contains(&y) {
                [0; 4]
            } else if (7..25).contains(&x) && ((8..14).contains(&y) || (18..24).contains(&y)) {
                if (19..22).contains(&x) && (10..12).contains(&(y % 10 + 10)) {
                    [21, 109, 88, 255]
                } else {
                    [236, 255, 249, 255]
                }
            } else {
                [21, 109, 88, 255]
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
            .with_inner_size([548., 460.])
            .with_min_inner_size([490., 370.]),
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
    Vm,
    Maintenance,
    Settings,
}

enum Event {
    #[cfg(any(windows, target_os = "macos"))]
    Menu(String),
    Progress(String),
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
    pending: Option<Action>,
    busy: bool,
    progress: String,
    output: String,
    failed: bool,
    login: Login,
    login_error: Option<String>,
    quitting: bool,
}

impl App {
    fn new(ctx: &egui::Context, mode: Login) -> Self {
        view::style(ctx);
        let (sender, events) = mpsc::channel();
        let registration = login::get();
        #[cfg(any(windows, target_os = "macos"))]
        let tray = tray::Tray::new(ctx.clone(), sender.clone());
        let mut app = Self {
            #[cfg(any(windows, target_os = "macos"))]
            tray: tray.ok(),
            sender,
            events,
            overview: None,
            resources: Resources::default(),
            tab: Tab::Vm,
            pending: None,
            busy: false,
            progress: String::new(),
            output: String::new(),
            failed: false,
            login_error: registration.as_ref().err().map(ToString::to_string),
            login: registration.unwrap_or_default(),
            quitting: false,
        };
        let at_login = mode != Login::Off && mode == app.login;
        if at_login && app.has_tray() {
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
                self.busy,
            );
        }
    }

    fn run(&mut self, ctx: &egui::Context, action: Option<Action>, open: bool) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.progress = match action {
            Some(Action::Backup) => "バックアップを作成しています",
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
                if let Some(action) = action {
                    let messages = std::cell::RefCell::new(Vec::new());
                    let log = matches!(
                        action,
                        Action::Doctor | Action::Status | Action::Logs | Action::Backup
                    );
                    let run = launcher.run(action, open, &|text| {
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
                            "完了しました。".into()
                        }
                    });
                }
                (launcher.overview(), result)
            });
            let (overview, output) = result.unwrap_or_else(|err| (Err(err), Ok(String::new())));
            send(Event::Done(overview, output));
        });
    }

    fn show(ctx: &egui::Context) {
        ctx.send_viewport_cmd(Window::Visible(true));
        ctx.send_viewport_cmd(Window::Minimized(false));
        ctx.send_viewport_cmd(Window::Focus);
    }

    fn quit(&mut self, ctx: &egui::Context) {
        if !self.busy {
            self.quitting = true;
            ctx.send_viewport_cmd(Window::Close);
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn menu(&mut self, ctx: &egui::Context, id: &str) {
        match id {
            "quit" => self.quit(ctx),
            "open" if !self.busy => self.run(ctx, Some(Action::Start), true),
            "restart" | "stop" if !self.busy => {
                Self::show(ctx);
                self.pending = Some(if id == "stop" {
                    Action::Stop
                } else {
                    Action::Restart
                });
            }
            _ => {
                Self::show(ctx);
                if !self.failed && !self.busy {
                    self.run(ctx, None, false);
                }
            }
        }
    }
}

impl eframe::App for App {
    fn logic(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        if !self.quitting
            && ctx.input(|i| i.viewport().close_requested())
            && (self.has_tray() || self.busy)
        {
            ctx.send_viewport_cmd(Window::CancelClose);
            if self.has_tray() {
                ctx.send_viewport_cmd(Window::Visible(false));
            }
        }
        while let Ok(event) = self.events.try_recv() {
            match event {
                #[cfg(any(windows, target_os = "macos"))]
                Event::Menu(id) => self.menu(ctx, &id),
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
                    let error = output
                        .as_ref()
                        .err()
                        .or(overview.as_ref().err())
                        .map(|err| format!("{err:#}"));
                    self.overview = overview.ok();
                    if let Some(config) = self.overview.as_ref().and_then(|vm| vm.config.as_ref()) {
                        self.resources = config.resources;
                    }
                    self.failed = error.is_some();
                    self.output = error.unwrap_or_else(|| output.unwrap_or_default());
                    if self.failed {
                        Self::show(ctx);
                    }
                    self.sync_tray();
                }
            }
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _: &mut eframe::Frame) {
        self.render(ui);
    }
}
