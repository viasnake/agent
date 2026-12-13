use super::{Event, Sender, icon};
use anyhow::Result;
use eframe::egui;
use std::sync::Arc;
use tray_icon::{
    Icon, TrayIcon, TrayIconBuilder,
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem},
};

pub struct Tray {
    _icon: TrayIcon,
    state: MenuItem,
    open: MenuItem,
    restart: MenuItem,
    stop: MenuItem,
    quit: MenuItem,
}

impl Tray {
    pub fn new(ctx: egui::Context, sender: Sender<Event>) -> Result<Self> {
        let item = |id, text| MenuItem::with_id(id, text, true, None);
        let state = MenuItem::new("確認中", false, None);
        let open = item("open", "Agent を開く");
        let restart = item("restart", "VM を再起動…");
        let stop = item("stop", "VM を停止…");
        let quit = item("quit", "管理アプリを終了");
        let menu = Menu::with_items(&[
            &state,
            &PredefinedMenuItem::separator(),
            &open,
            &item("show", "管理画面を表示"),
            &restart,
            &stop,
            &PredefinedMenuItem::separator(),
            &quit,
        ])?;
        let image = icon();
        let tray = TrayIconBuilder::new()
            .with_tooltip("Agent")
            .with_menu(Box::new(menu))
            .with_icon(Icon::from_rgba(image.rgba, image.width, image.height)?)
            .build()?;
        MenuEvent::set_event_handler(Some(Arc::new(move |event| {
            let _ = sender.send(Event::Menu(event.id.0));
            ctx.request_repaint();
        })));
        Ok(Self {
            _icon: tray,
            state,
            open,
            restart,
            stop,
            quit,
        })
    }

    pub fn update(&self, text: &str, exists: bool, running: bool, busy: bool) {
        self.state.set_text(format!("Agent  ·  {text}"));
        self.open.set_enabled(exists && !busy);
        self.restart.set_enabled(running && !busy);
        self.stop.set_enabled(running && !busy);
        self.quit.set_enabled(!busy);
    }
}
