use super::{Action, AfterStop, App, Confirmation, Login, Tab, login, setup, theme};
use eframe::egui::{self, Align, Button, Frame, Layout, Margin, RichText, Stroke, Ui, vec2};

fn content_width(ui: &Ui) -> f32 {
    (ui.available_width() - 64.).clamp(320., 680.)
}

fn section(ui: &mut Ui, title: &str, actions: impl FnOnce(&mut Ui)) {
    ui.horizontal(|ui| {
        theme::title(ui, title);
        ui.with_layout(Layout::right_to_left(Align::Center), actions);
    });
}

impl App {
    fn header(&mut self, ui: &mut Ui, running: bool, current: Tab) {
        let border = ui.visuals().window_stroke;
        let inset = 12.;
        let header = Frame::NONE
            .inner_margin(Margin::symmetric(0, 8))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.horizontal(|ui| {
                    ui.add_space(inset);
                    ui.spacing_mut().item_spacing.x = 4.;
                    for (tab, label) in [
                        (Tab::Sessions, "セッション"),
                        (Tab::Vm, "仮想マシン"),
                        (Tab::Maintenance, "保守"),
                        (Tab::Settings, "設定"),
                    ] {
                        let selected = current == tab;
                        let color = if selected {
                            ui.visuals().hyperlink_color
                        } else {
                            ui.visuals().weak_text_color()
                        };
                        let link = ui.add_enabled(
                            ((running && !self.busy) || tab != Tab::Sessions)
                                && self.sessions.can_navigate(),
                            Button::new(RichText::new(label).color(color))
                                .frame_when_inactive(false)
                                .min_size(vec2(0., theme::CONTROL)),
                        );
                        if selected {
                            ui.painter().hline(
                                link.rect.x_range().shrink(6.),
                                link.rect.bottom() + 8.,
                                Stroke::new(2.5, color),
                            );
                        }
                        if link.clicked() && !selected {
                            if self.sessions.setup_section().is_some() {
                                self.sessions.navigate(setup::Destination::Tab(tab));
                            } else if tab == Tab::Settings && running {
                                self.sessions.open_setup(setup::Section::Models);
                                ui.ctx().request_discard("Open settings");
                            } else {
                                self.tab = tab;
                                ui.ctx().request_discard("Switch tab");
                            }
                            ui.ctx().request_repaint();
                        }
                    }
                });
            });
        ui.painter().hline(
            header.response.rect.x_range(),
            header.response.rect.bottom(),
            border,
        );
    }

    fn connection_issue(&mut self, ui: &mut Ui) {
        let Some(error) = &self.check_error else {
            return;
        };
        let mut retry = false;
        let button = ui.add(theme::quiet(
            RichText::new("接続エラー ▾").color(ui.visuals().error_fg_color),
        ));
        egui::Popup::from_toggle_button_response(&button).show(|ui| {
            ui.set_max_width(340.);
            ui.label(error);
            retry = ui
                .add_enabled(!self.busy && !self.checking, Button::new("再接続"))
                .clicked();
            if retry {
                ui.close();
            }
        });
        if retry {
            self.check(ui.ctx(), false);
        }
    }

    fn progress_indicator(&self, ui: &mut Ui) {
        ui.label(RichText::new(self.busy_label).color(theme::BLUE));
        ui.add(egui::Spinner::new().size(16.).color(theme::BLUE));
    }

    fn session_panel(&mut self, ui: &mut Ui) {
        let visible = self.sessions.list_visible(ui);
        if visible {
            egui::Panel::left("sessions")
                .default_size(252.)
                .size_range(228.0..=(ui.available_width() * 0.4).min(360.))
                .show_separator_line(false)
                .frame(
                    Frame::NONE
                        .fill(ui.visuals().faint_bg_color)
                        .inner_margin(Margin::symmetric(12, 16)),
                )
                .show(ui, |ui| {
                    if self.check_error.is_some() {
                        egui::Panel::bottom("session-connection")
                            .resizable(false)
                            .show_separator_line(false)
                            .frame(Frame::NONE)
                            .show(ui, |ui| self.connection_issue(ui));
                    }
                    self.sessions.sidebar(ui);
                });
        }
        if let Some(config) = self.overview.as_ref().and_then(|v| v.config.as_ref()) {
            self.sessions
                .show(ui, config, self.pending.is_none(), visible);
        }
    }

    pub fn render(&mut self, ui: &mut Ui) {
        let enabled = !self.busy && !self.checking && !self.sessions.pending();
        egui::CentralPanel::default()
            .frame(Frame::NONE.fill(ui.visuals().panel_fill))
            .show(ui, |ui| {
                let running = self.overview.as_ref().is_some_and(|v| v.running);
                ui.spacing_mut().item_spacing.y = 0.;
                let current = if self.sessions.setup_section().is_some() {
                    Tab::Settings
                } else {
                    self.tab
                };
                self.header(ui, running, current);
                ui.spacing_mut().item_spacing.y = 8.;
                if current == Tab::Settings {
                    self.settings_page(ui, running);
                    return;
                }
                if current == Tab::Sessions {
                    if !self.busy && !self.hidden {
                        self.session_panel(ui);
                    }
                    return;
                }
                egui::ScrollArea::vertical()
                    .id_salt(self.tab as u8)
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        let width = content_width(ui);
                        let inset = (ui.available_width() - width) * 0.5;
                        let mut bounds = ui.available_rect_before_wrap();
                        bounds.min.x += inset;
                        bounds.max.x = bounds.min.x + width;
                        ui.scope_builder(egui::UiBuilder::new().max_rect(bounds), |ui| {
                            theme::form(ui);
                            ui.add_space(24.);
                            if self.busy && current != Tab::Vm {
                                section(ui, &self.progress, |ui| self.progress_indicator(ui));
                            }
                            if current == Tab::Vm {
                                self.vm(ui);
                            } else {
                                ui.add_enabled_ui(!self.busy, |ui| self.maintenance(ui));
                            }
                            if self.result_tab == current && !self.output.is_empty() {
                                ui.separator();
                                if self.failed {
                                    ui.colored_label(ui.visuals().error_fg_color, &self.output);
                                } else {
                                    ui.add(egui::Label::new(&self.output).wrap().selectable(true));
                                }
                            }
                            ui.add_space(24.);
                        });
                    });
            });
        theme::restore_refresh_focus(ui.ctx());
        if let Some(pending) = self.pending.clone() {
            let resize = matches!(pending, Confirmation::StopForResources);
            let action = match pending {
                Confirmation::Run(action) => action,
                Confirmation::StopForResources => Action::Stop,
            };
            let stopping = action == Action::Stop;
            let enabled =
                enabled || (stopping && !self.busy && !self.checking && self.sessions.can_stop());
            let dialog = theme::modal(ui.ctx(), "confirm").show(ui.ctx(), |ui| {
                ui.set_width(if stopping { 500. } else { 420. });
                theme::form(ui);
                theme::title(
                    ui,
                    match action {
                        Action::Restart => "VM を再起動しますか？",
                        Action::Update { hot: false } => "通常の更新を実行しますか？",
                        Action::Update { hot: true } => "アプリのみ更新しますか？",
                        Action::Restore(_) => "バックアップを復元しますか？",
                        Action::DeleteBackup(_) => "バックアップを削除しますか？",
                        Action::Stop if resize => "リソースを変更するために VM を停止しますか？",
                        _ => "VM を停止して終了しますか？",
                    },
                );
                if let Action::DeleteBackup(info) = &action {
                    ui.strong(&info.name);
                    ui.label("このバックアップは元に戻せません。現在の VM は残ります。");
                } else if resize {
                    ui.label("実行中の作業とターミナルが停止します。停止後に CPU、メモリ、ポートを変更できます。");
                } else if stopping {
                    ui.label("実行中の作業とターミナルが停止します。\n管理アプリを閉じると未送信の下書きは失われます。");
                } else if let Action::Restore(name) = &action {
                    ui.label(name);
                } else if let Action::Update { hot } = action {
                    ui.label(if hot {
                        "実行中の作業が終わるまで待ちます。互換性がない場合は更新できません。"
                    } else {
                        "Agent サービスを停止します。実行中の作業が中断されます。"
                    });
                } else {
                    ui.label("実行中の作業を確認し、必要なデータを保存してください。");
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let run = match action {
                        Action::Stop if resize => theme::danger(ui, enabled, "VM を停止"),
                        Action::Stop => theme::danger(ui, enabled, "停止して終了"),
                        Action::DeleteBackup(_) => theme::danger(ui, enabled, "削除"),
                        Action::Restart => theme::danger(ui, enabled, "再起動"),
                        Action::Restore(_) => theme::primary(ui, enabled, "復元"),
                        _ => theme::primary(ui, enabled, "更新"),
                    };
                    let maintain = stopping && !resize && ui.add_enabled(enabled, Button::new("停止して保守を続ける")).clicked();
                    if run.clicked() || maintain {
                        self.pending = None;
                        if stopping {
                            self.after_stop = Some(if resize { AfterStop::Resources } else if maintain { AfterStop::Maintenance } else { AfterStop::Exit });
                        }
                        self.run(ui.ctx(), Some(action), false);
                    }
                    if ui.add(theme::quiet("キャンセル")).clicked() {
                        self.pending = None;
                    }
                });
            });
            if dialog.should_close() {
                self.pending = None;
            }
        }
    }

    fn vm(&mut self, ui: &mut Ui) {
        let saved = self
            .overview
            .as_ref()
            .and_then(|v| v.config.as_ref())
            .map(|c| c.resources);
        let configured = saved.is_some();
        let dirty = saved.is_some_and(|r| self.resources != r);
        let running = self.overview.as_ref().is_some_and(|vm| vm.running);
        let creating = self.overview.is_some() && !configured;
        let title = if creating {
            "仮想マシンを作成"
        } else {
            "仮想マシン"
        };
        let reserved = (3000..4000).contains(&self.resources.port);
        section(ui, title, |ui| {
            if self.busy {
                self.progress_indicator(ui);
            } else if running {
                if theme::danger(ui, true, "停止して終了…").clicked() {
                    self.pending = Some(Confirmation::Run(Action::Stop));
                }
                if ui.add(theme::quiet("再起動…")).clicked() {
                    self.pending = Some(Confirmation::Run(Action::Restart));
                }
            } else if configured {
                if theme::primary(ui, !self.checking && !dirty, "起動")
                    .on_disabled_hover_text("リソースの変更を保存するか、元に戻してください。")
                    .clicked()
                {
                    self.run(ui.ctx(), Some(Action::Start), false);
                }
            } else if creating {
                if theme::primary(ui, !reserved && !self.checking, "作成して起動").clicked() {
                    self.run(ui.ctx(), Some(Action::Init(self.resources)), false);
                }
                if ui
                    .add_enabled(!self.checking, Button::new("動作確認"))
                    .clicked()
                {
                    self.run(ui.ctx(), Some(Action::Doctor), false);
                }
            } else if theme::primary(ui, !self.checking, "再接続").clicked() {
                self.check(ui.ctx(), false);
            }
        });
        if self.busy {
            ui.horizontal(|ui| {
                ui.label(&self.progress);
            });
        } else if let Some(error) = self.check_error.clone() {
            ui.horizontal_wrapped(|ui| {
                ui.colored_label(ui.visuals().error_fg_color, error);
                if configured
                    && ui
                        .add_enabled(!self.checking, Button::new("再接続"))
                        .clicked()
                {
                    self.check(ui.ctx(), false);
                }
            });
        } else if configured {
            ui.horizontal(|ui| {
                theme::dot(
                    ui,
                    if running {
                        theme::GREEN
                    } else {
                        ui.visuals().weak_text_color()
                    },
                );
                ui.label(self.status());
                if let Some(config) = self.overview.as_ref().and_then(|vm| vm.config.as_ref()) {
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.weak(format!("Fedora Cloud 45  /  {}", config.arch));
                    });
                }
            });
        } else if creating {
            ui.weak("システム用 32 GiB、データ用 100 GiB の仮想ディスクを作成します。");
        }
        let Some(vm) = &self.overview else { return };
        let disk_bytes = vm.disk_bytes;
        if let Some(config) = &vm.config {
            ui.horizontal(|ui| {
                ui.weak("接続先");
                ui.add(egui::Label::new(config.url()).selectable(true));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    ui.weak(format!(
                        "ディスクファイル  {:.2} GiB",
                        disk_bytes as f64 / 1073741824.
                    ));
                });
            });
        }
        let has_backups = !vm.backups.is_empty();
        ui.separator();
        section(ui, "リソース", |ui| {
            ui.set_min_height(theme::CONTROL);
            if self.busy {
                return;
            }
            if running {
                if ui
                    .add_enabled(!self.checking, Button::new("停止して変更…"))
                    .clicked()
                {
                    self.pending = Some(Confirmation::StopForResources);
                }
            } else if let Some(original) = saved.filter(|_| dirty) {
                if theme::primary(ui, !self.checking && !reserved, "変更を保存").clicked() {
                    self.run(
                        ui.ctx(),
                        Some(Action::Resize {
                            cpus: self.resources.cpus,
                            memory: self.resources.memory,
                            port: Some(self.resources.port),
                        }),
                        false,
                    );
                }
                if ui.add(theme::quiet("元に戻す")).clicked() {
                    self.resources = original;
                }
            }
        });
        ui.columns(3, |cols| {
            for col in cols.iter_mut() {
                col.spacing_mut().item_spacing.y = 8.;
            }
            cols[0].weak("CPU");
            cols[1].weak("メモリ");
            cols[2].weak("ポート");
            if let Some(current) = saved.filter(|_| running || self.busy) {
                cols[0].label(format!("{} vCPU", current.cpus));
                cols[1].label(format!("{} MiB", current.memory));
                cols[2].label(current.port.to_string());
            } else {
                let size = vec2(cols[0].available_width().min(168.), theme::CONTROL);
                cols[0].add_enabled_ui(!self.busy, |ui| {
                    ui.add_sized(
                        size,
                        egui::DragValue::new(&mut self.resources.cpus)
                            .range(1..=64)
                            .suffix(" vCPU"),
                    );
                });
                cols[1].add_enabled_ui(!self.busy, |ui| {
                    ui.add_sized(
                        size,
                        egui::DragValue::new(&mut self.resources.memory)
                            .range(2048..=262144)
                            .speed(128)
                            .suffix(" MiB"),
                    );
                });
                cols[2].add_enabled_ui(!self.busy, |ui| {
                    ui.add_sized(
                        size,
                        egui::DragValue::new(&mut self.resources.port).range(1024..=65535),
                    );
                });
            }
        });
        if !running && reserved {
            ui.colored_label(
                ui.visuals().error_fg_color,
                "3000〜3999 はプレビュー用です。別のポートを指定してください。",
            );
        }
        if creating && has_backups {
            ui.weak("作成済みのバックアップは「保守」から復元できます。");
        }
    }

    fn maintenance(&mut self, ui: &mut Ui) {
        let free = !self.checking && !self.sessions.pending();
        let exists = self.overview.as_ref().is_some_and(|v| v.config.is_some());
        let running = self.overview.as_ref().is_some_and(|v| v.running);
        section(ui, "診断", |ui| {
            if ui.add_enabled(free, Button::new("動作確認")).clicked() {
                self.run(ui.ctx(), Some(Action::Doctor), false);
            }
            if ui
                .add_enabled(free && running, Button::new("ログを表示"))
                .clicked()
            {
                self.run(ui.ctx(), Some(Action::Logs), false);
            }
            if ui
                .add_enabled(free && running, theme::quiet("接続診断を開く"))
                .clicked()
            {
                self.run(ui.ctx(), None, true);
            }
        });
        self.connection_issue(ui);
        ui.separator();
        section(ui, "更新", |ui| {
            if ui
                .add_enabled(running, Button::new("アプリのみ更新…"))
                .clicked()
            {
                self.pending = Some(Confirmation::Run(Action::Update { hot: true }));
            }
            if ui.add_enabled(exists, Button::new("通常の更新…")).clicked() {
                self.pending = Some(Confirmation::Run(Action::Update { hot: false }));
            }
        });
        ui.weak(format!(
            "同梱バージョン  {}",
            &agent_launcher::REVISION[..8]
        ));
        ui.separator();
        section(ui, "バックアップ", |ui| {
            if running && ui.add_enabled(free, Button::new("VM を停止…")).clicked() {
                self.pending = Some(Confirmation::Run(Action::Stop));
            }
            if exists
                && !running
                && ui
                    .add_enabled(free, Button::new("バックアップを作成"))
                    .clicked()
            {
                self.run(ui.ctx(), Some(Action::Backup), false);
            }
        });
        if running {
            ui.weak("作成・削除には「停止して保守を続ける」を選びます。");
        } else {
            ui.weak("認証情報を含みます。暗号化されません。");
        }
        if let Some(vm) = &self.overview {
            if vm.invalid_backups > 0 {
                ui.colored_label(
                    ui.visuals().warn_fg_color,
                    format!(
                        "内容を確認できないバックアップが {} 件あります。",
                        vm.invalid_backups
                    ),
                );
            }
            if vm.backups.is_empty() {
                ui.weak("利用できるバックアップはありません。");
            }
            for backup in &vm.backups {
                ui.horizontal(|ui| {
                    ui.label(&backup.name);
                    ui.weak(format!("{:.2} GiB", backup.bytes as f64 / 1073741824.));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if theme::danger(ui, free && !running, "削除…").clicked() {
                            self.pending =
                                Some(Confirmation::Run(Action::DeleteBackup(backup.clone())));
                        }
                        if !exists && ui.add_enabled(free, Button::new("復元…")).clicked() {
                            self.pending =
                                Some(Confirmation::Run(Action::Restore(backup.name.clone())));
                        }
                    });
                });
            }
        }
    }

    fn settings_page(&mut self, ui: &mut Ui, running: bool) {
        let current = self.sessions.setup_section();
        let narrow = ui.available_width() < 800.;
        egui::Panel::left("settings-navigation")
            .exact_size(if narrow { 174. } else { 204. })
            .resizable(false)
            .show_separator_line(false)
            .frame(
                Frame::NONE
                    .fill(theme::SIDEBAR)
                    .inner_margin(Margin::symmetric(14, 16)),
            )
            .show(ui, |ui| {
                ui.add_enabled_ui(!self.busy && self.sessions.can_navigate(), |ui| {
                    if let Some(dest) = setup::sidebar(ui, current, running) {
                        if current.is_some() {
                            self.sessions.navigate(dest);
                        } else if let setup::Destination::Section(section) = dest {
                            self.sessions.open_setup(section);
                        }
                        ui.ctx().request_repaint();
                    }
                });
            });
        let pad = ((ui.available_width() - 660.) / 2.).max(if narrow { 24. } else { 36. });
        egui::CentralPanel::default()
            .frame(Frame::NONE)
            .show(ui, |ui| {
                let mut bounds = ui
                    .available_rect_before_wrap()
                    .shrink2(vec2(pad, theme::GUTTER as f32));
                bounds.max.y += 8.;
                ui.scope_builder(egui::UiBuilder::new().max_rect(bounds), |ui| {
                    theme::form(ui);
                    if self.sessions.setup_section().is_some() {
                        if let Some(config) = self.overview.as_ref().and_then(|v| v.config.as_ref())
                            && let Some(tab) = self.sessions.show_setup(ui, config)
                        {
                            self.tab = tab;
                        }
                    } else {
                        egui::ScrollArea::vertical()
                            .id_salt("desktop-settings")
                            .show(ui, |ui| {
                                ui.add_enabled_ui(!self.busy, |ui| self.settings(ui, running));
                            });
                    }
                });
            });
    }

    fn settings(&mut self, ui: &mut Ui, running: bool) {
        ui.horizontal(|ui| {
            theme::title(ui, "管理アプリ");
        });
        ui.separator();
        if !running {
            ui.weak("VM を起動すると、モデルや作業環境を設定できます。");
        }
        let mut login = self.login;
        section(ui, "ログイン時の動作", |ui| {
            let options = [
                (Login::Off, "起動しない"),
                (Login::Tray, "管理アプリのみ"),
                (Login::Vm, "VM も起動"),
            ];
            let selected = options.iter().find(|opt| opt.0 == login).unwrap().1;
            egui::ComboBox::from_id_salt("login")
                .width(200.)
                .selected_text(selected)
                .show_ui(ui, |ui| {
                    theme::menu(ui);
                    for (mode, label) in options {
                        let available = mode != Login::Vm
                            || self.login == Login::Vm
                            || self.overview.as_ref().is_some_and(|vm| vm.config.is_some());
                        ui.add_enabled_ui(available, |ui| {
                            ui.selectable_value(&mut login, mode, label);
                        });
                    }
                });
        });
        if let Some(error) = &self.login_error {
            ui.colored_label(ui.visuals().error_fg_color, error);
        }
        if login != self.login {
            match login::set(login) {
                Ok(()) => {
                    self.login = login;
                    self.login_error = None;
                }
                Err(e) => self.login_error = Some(e.to_string()),
            }
        }
        ui.separator();
        section(ui, "終了", |ui| {
            if ui
                .button(if running {
                    "VM を停止して終了…"
                } else {
                    "終了"
                })
                .clicked()
            {
                self.quit(ui.ctx());
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Overview;

    #[test]
    fn primary_tabs_stay_in_place_on_every_page() {
        let ctx = egui::Context::default();
        let mut app = App::state();
        let mut previous = None;
        for page in [Tab::Sessions, Tab::Vm, Tab::Maintenance, Tab::Settings] {
            app.tab = page;
            let mut frame = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(952., 624.),
                    )),
                    ..Default::default()
                },
                |ui| app.render(ui),
            );
            frame.textures_delta.clear();
            let tabs = ["セッション", "仮想マシン", "保守", "設定"].map(|name| {
                frame
                    .shapes
                    .iter()
                    .find_map(|shape| match &shape.shape {
                        egui::Shape::Text(t) if t.pos.y < 52. && t.galley.text() == name => {
                            Some(t.pos)
                        }
                        _ => None,
                    })
                    .expect("primary tab")
            });
            if let Some(last) = previous {
                assert_eq!(tabs, last);
            }
            previous = Some(tabs);
        }
    }

    #[test]
    fn the_vm_tab_always_shows_the_target_and_resources_and_only_offers_to_save_edits() {
        let ctx = egui::Context::default();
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
            disk_bytes: 42,
        };
        let labels = |app: &mut App| {
            let mut frame = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(680., 440.),
                    )),
                    ..Default::default()
                },
                |ui| app.render(ui),
            );
            frame.textures_delta.clear();
            frame
                .shapes
                .iter()
                .filter_map(|shape| match &shape.shape {
                    egui::Shape::Text(t) if t.pos.y < 440. => Some(t.galley.text()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join(" ")
        };
        app.tab = Tab::Vm;
        app.accept_check(Ok(vm.clone()), Ok(()));
        let running = labels(&mut app);
        for field in [
            "接続先",
            "http://127.0.0.1:8080",
            "CPU",
            "メモリ",
            "ポート",
            "ディスクファイル",
            "停止して変更",
        ] {
            assert!(running.contains(field), "{running}");
        }
        app.accept_check(
            Ok(Overview {
                running: false,
                ..vm
            }),
            Ok(()),
        );
        let stopped = labels(&mut app);
        assert!(stopped.contains("リソース") && !stopped.contains("変更を保存"));
        app.resources.port = 18081;
        assert!(labels(&mut app).contains("変更を保存"));
        app.resources.port = 3012;
        assert!(labels(&mut app).contains("別のポート"));
        app.resources.port = 8080;
        app.resources.cpus = 7;
        let edited = labels(&mut app);
        assert!(edited.contains("変更を保存") && edited.contains("元に戻す"));
        app.tab = Tab::Settings;
        let settings = labels(&mut app);
        assert!(settings.contains("管理アプリ") && !settings.contains("リソース"));
    }
}
