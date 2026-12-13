use super::{Action, App, Login, Tab, login};
use eframe::egui::{self, Button, Color32, RichText, Ui};

const ACCENT: Color32 = Color32::from_rgb(19, 105, 85);

fn primary(ui: &mut Ui, label: &str) -> bool {
    ui.add(Button::new(RichText::new(label).color(Color32::WHITE)).fill(ACCENT))
        .clicked()
}

pub fn style(ctx: &egui::Context) {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        ctx.style_mut_of(theme, |style| {
            let v = &mut style.visuals;
            let dark = v.dark_mode;
            v.widgets.noninteractive.fg_stroke.color =
                Color32::from_gray(if dark { 226 } else { 34 });
            v.weak_text_color = Some(Color32::from_gray(if dark { 181 } else { 85 }));
            v.selection.bg_fill = if dark {
                ACCENT
            } else {
                Color32::from_rgb(193, 230, 218)
            };
            v.selection.stroke.color = if dark { Color32::WHITE } else { ACCENT };
            style
                .text_styles
                .insert(egui::TextStyle::Body, egui::FontId::proportional(14.));
            style
                .text_styles
                .insert(egui::TextStyle::Button, egui::FontId::proportional(14.));
        });
    }
}

impl App {
    pub fn render(&mut self, ui: &mut Ui) {
        egui::CentralPanel::default()
            .frame(egui::Frame::central_panel(ui.style()).inner_margin(20))
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing = egui::vec2(9., 10.);
                ui.spacing_mut().button_padding = egui::vec2(12., 7.);
                ui.horizontal(|ui| {
                    ui.heading(RichText::new("Agent").size(23.).strong());
                    ui.weak("Fedora Cloud 45");
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui
                            .add_enabled(!self.busy, Button::new("状態を確認"))
                            .clicked()
                        {
                            self.run(ui.ctx(), Some(Action::Status), false);
                        }
                        let color = if self.overview.as_ref().is_some_and(|vm| vm.running) {
                            if ui.visuals().dark_mode {
                                Color32::LIGHT_GREEN
                            } else {
                                ACCENT
                            }
                        } else {
                            ui.visuals().text_color()
                        };
                        ui.colored_label(color, self.status());
                    });
                });
                ui.horizontal(|ui| {
                    for (tab, text) in [
                        (Tab::Vm, "仮想マシン"),
                        (Tab::Maintenance, "保守"),
                        (Tab::Settings, "設定"),
                    ] {
                        ui.selectable_value(&mut self.tab, tab, text);
                    }
                });
                ui.separator();
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        ui.add_enabled_ui(!self.busy, |ui| match self.tab {
                            Tab::Vm => self.vm(ui),
                            Tab::Maintenance => self.maintenance(ui),
                            Tab::Settings => self.settings(ui),
                        });
                        if self.busy {
                            ui.horizontal(|ui| {
                                ui.spinner();
                                ui.label(&self.progress);
                            });
                        } else if !self.output.is_empty() {
                            ui.separator();
                            if self.failed {
                                ui.colored_label(ui.visuals().error_fg_color, "操作に失敗しました");
                            }
                            ui.add(egui::Label::new(&self.output).wrap().selectable(true));
                        }
                    });
            });
        if let Some(action) = self.pending.clone() {
            let dialog = egui::Modal::new(egui::Id::unique("confirm")).show(ui.ctx(), |ui| {
                ui.set_width(330.);
                ui.heading(match action {
                    Action::Restart => "VM を再起動しますか？",
                    Action::Update { .. } => "Agent を更新しますか？",
                    Action::Restore(_) => "バックアップを復元しますか？",
                    _ => "VM を停止しますか？",
                });
                if let Action::Restore(name) = &action {
                    ui.label(name);
                } else {
                    ui.label("実行中の作業を確認し、必要なデータを保存してください。");
                }
                ui.horizontal(|ui| {
                    if ui.button("キャンセル").clicked() {
                        self.pending = None;
                    }
                    if primary(ui, "実行") {
                        self.pending = None;
                        self.run(ui.ctx(), Some(action), false);
                    }
                });
            });
            if dialog.should_close() {
                self.pending = None;
            }
        }
    }

    fn vm(&mut self, ui: &mut Ui) {
        let Some(vm) = &self.overview else {
            return;
        };
        if let Some(c) = &vm.config {
            let running = vm.running;
            egui::Grid::new("overview")
                .num_columns(2)
                .spacing([32., 13.])
                .show(ui, |ui| {
                    for (label, value) in [
                        ("接続先", c.url()),
                        ("CPU", format!("{} vCPU  ·  {}", c.resources.cpus, c.arch)),
                        ("メモリ", format!("{} MiB", c.resources.memory)),
                        (
                            "ディスクファイル",
                            format!("{:.2} GiB", vm.disk_bytes as f64 / 1073741824.),
                        ),
                    ] {
                        ui.weak(label);
                        ui.label(value);
                        ui.end_row();
                    }
                });
            ui.add_space(8.);
            ui.horizontal_wrapped(|ui| {
                if primary(
                    ui,
                    if running {
                        "Agent を開く"
                    } else {
                        "起動して開く"
                    },
                ) {
                    self.run(ui.ctx(), Some(Action::Start), true);
                }
                if running {
                    if ui.button("再起動…").clicked() {
                        self.pending = Some(Action::Restart);
                    }
                    if ui.button("停止…").clicked() {
                        self.pending = Some(Action::Stop);
                    }
                } else if ui.button("起動のみ").clicked() {
                    self.run(ui.ctx(), Some(Action::Start), false);
                }
            });
            if running {
                ui.weak("ブラウザーや管理アプリを閉じても VM は動き続けます。");
            }
        } else {
            ui.heading("初回セットアップ");
            ui.label("システム用 32 GiB、データ用 100 GiB の仮想ディスクを作成します。");
            self.resources(ui, true);
            ui.horizontal(|ui| {
                if primary(ui, "VM を作成して起動") {
                    self.run(ui.ctx(), Some(Action::Init(self.resources)), true);
                }
                if ui.button("動作確認").clicked() {
                    self.run(ui.ctx(), Some(Action::Doctor), false);
                }
            });
            if !self.overview.as_ref().unwrap().backups.is_empty() {
                ui.weak("作成済みのバックアップは「保守」から復元できます。");
            }
        }
    }

    fn resources(&mut self, ui: &mut Ui, init: bool) {
        egui::Grid::new("resources")
            .spacing([30., 9.])
            .show(ui, |ui| {
                ui.label("CPU");
                ui.add(
                    egui::DragValue::new(&mut self.resources.cpus)
                        .range(1..=64)
                        .suffix(" vCPU"),
                );
                ui.end_row();
                ui.label("メモリ");
                ui.add(
                    egui::DragValue::new(&mut self.resources.memory)
                        .range(2048..=262144)
                        .speed(128)
                        .suffix(" MiB"),
                );
                ui.end_row();
                if init {
                    ui.label("ポート");
                    ui.add(egui::DragValue::new(&mut self.resources.port).range(1024..=65535));
                    ui.end_row();
                }
            });
    }

    fn maintenance(&mut self, ui: &mut Ui) {
        let exists = self.overview.as_ref().is_some_and(|v| v.config.is_some());
        let running = self.overview.as_ref().is_some_and(|v| v.running);
        ui.horizontal_wrapped(|ui| {
            if ui.button("動作確認").clicked() {
                self.run(ui.ctx(), Some(Action::Doctor), false);
            }
            if ui.add_enabled(running, Button::new("ログを表示")).clicked() {
                self.run(ui.ctx(), Some(Action::Logs), false);
            }
            if ui.add_enabled(exists, Button::new("通常の更新…")).clicked() {
                self.pending = Some(Action::Update { hot: false });
            }
            if ui
                .add_enabled(running, Button::new("アプリのみ更新…"))
                .clicked()
            {
                self.pending = Some(Action::Update { hot: true });
            }
        });
        ui.weak(format!(
            "同梱の Agent  ·  {}",
            &agent_launcher::REVISION[..8]
        ));
        ui.separator();
        ui.heading("バックアップ");
        ui.label("認証情報を含みます。暗号化されません。");
        if exists
            && ui
                .add_enabled(!running, Button::new("バックアップを作成"))
                .on_disabled_hover_text("先に VM を停止してください。")
                .clicked()
        {
            self.run(ui.ctx(), Some(Action::Backup), false);
        }
        if let Some(vm) = &self.overview {
            if vm.backups.is_empty() {
                ui.weak("バックアップはありません。");
            }
            for name in &vm.backups {
                ui.horizontal(|ui| {
                    ui.label(name);
                    if !exists && ui.button("復元…").clicked() {
                        self.pending = Some(Action::Restore(name.clone()));
                    }
                });
            }
        }
    }

    fn settings(&mut self, ui: &mut Ui) {
        ui.heading("ログイン時の動作");
        if let Some(error) = &self.login_error {
            ui.colored_label(ui.visuals().error_fg_color, error);
        }
        let mut login = self.login;
        ui.horizontal_wrapped(|ui| {
            ui.radio_value(&mut login, Login::Off, "起動しない");
            ui.radio_value(&mut login, Login::Tray, "管理アプリのみ");
            ui.add_enabled_ui(
                self.overview.as_ref().is_some_and(|vm| vm.config.is_some())
                    || self.login == Login::Vm,
                |ui| {
                    ui.radio_value(&mut login, Login::Vm, "VM も起動");
                },
            );
        });
        if login != self.login {
            match login::set(login) {
                Ok(()) => {
                    self.login = login;
                    self.login_error = None;
                }
                Err(e) => self.login_error = Some(e.to_string()),
            }
        }
        ui.weak("自動起動時にブラウザーは開きません。");
        if let Some(vm) = &self.overview
            && let Some(config) = &vm.config
        {
            let enabled = !vm.running;
            let changed = self.resources != config.resources;
            ui.separator();
            ui.horizontal(|ui| {
                ui.heading("リソース");
                if !enabled {
                    ui.weak("VM の停止後に変更できます。");
                }
            });
            ui.add_enabled_ui(enabled, |ui| {
                self.resources(ui, false);
                if ui.add_enabled(changed, Button::new("変更を保存")).clicked() {
                    self.run(
                        ui.ctx(),
                        Some(Action::Resize {
                            cpus: self.resources.cpus,
                            memory: self.resources.memory,
                        }),
                        false,
                    );
                }
            });
        }
        ui.separator();
        if ui.button("管理アプリを終了").clicked() {
            self.quit(ui.ctx());
        }
    }
}
