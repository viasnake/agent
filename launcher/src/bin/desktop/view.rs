use super::{Action, AfterStop, App, Login, Tab, login, setup, theme};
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
    fn header(&mut self, ui: &mut Ui, running: bool) {
        let border = ui.visuals().window_stroke;
        let inset = ((ui.available_width() - content_width(ui)) / 2. - 10.).max(12.);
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
                        let selected = self.tab == tab;
                        let color = if selected {
                            ui.visuals().hyperlink_color
                        } else {
                            ui.visuals().weak_text_color()
                        };
                        let link = ui.add_enabled(
                            (running && !self.busy) || tab != Tab::Sessions,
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
                        if link.clicked() {
                            self.tab = tab;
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
        if self.sessions.list_visible(ui) {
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
                    egui::Panel::bottom("session-settings")
                        .resizable(false)
                        .show_separator_line(false)
                        .frame(Frame::NONE.inner_margin(Margin {
                            top: 8,
                            ..Default::default()
                        }))
                        .show(ui, |ui| {
                            ui.horizontal(|ui| {
                                egui::containers::menu::MenuButton::from_button(theme::quiet(
                                    "設定 ▴",
                                ))
                                .ui(ui, |ui| {
                                    theme::menu(ui);
                                    ui.set_min_width(184.);
                                    ui.add_enabled_ui(!self.sessions.writing(), |ui| {
                                        if let Some(section) = setup::menu(ui) {
                                            self.sessions.open_setup(true, section);
                                        }
                                    });
                                    ui.separator();
                                    for (tab, label) in [
                                        (Tab::Vm, "仮想マシン"),
                                        (Tab::Maintenance, "保守"),
                                        (Tab::Settings, "管理アプリの設定"),
                                    ] {
                                        if ui.button(label).clicked() {
                                            self.tab = tab;
                                            ui.close();
                                        }
                                    }
                                });
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    self.connection_issue(ui)
                                });
                            });
                        });
                    self.sessions.sidebar(ui);
                });
        }
        if let Some(config) = self.overview.as_ref().and_then(|v| v.config.as_ref()) {
            self.sessions.show(ui, config, self.pending.is_none());
        }
    }

    pub fn render(&mut self, ui: &mut Ui) {
        let enabled = !self.busy && !self.checking && !self.sessions.pending();
        egui::CentralPanel::default()
            .frame(Frame::NONE.fill(ui.visuals().panel_fill))
            .show(ui, |ui| {
                let running = self.overview.as_ref().is_some_and(|v| v.running);
                ui.spacing_mut().item_spacing.y = 0.;
                if self.tab != Tab::Sessions {
                    self.header(ui, running);
                }
                ui.spacing_mut().item_spacing.y = 8.;
                if self.tab == Tab::Sessions {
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
                            if self.busy && self.tab != Tab::Vm {
                                section(ui, &self.progress, |ui| self.progress_indicator(ui));
                            }
                            if self.tab == Tab::Vm {
                                self.vm(ui);
                            } else {
                                ui.add_enabled_ui(!self.busy, |ui| match self.tab {
                                    Tab::Maintenance => self.maintenance(ui),
                                    Tab::Settings => self.settings(ui),
                                    _ => unreachable!(),
                                });
                            }
                            if self.result_tab == self.tab && !self.output.is_empty() {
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
        if !self.busy
            && !self.hidden
            && let Some(config) = self
                .overview
                .as_ref()
                .filter(|v| v.running)
                .and_then(|v| v.config.as_ref())
        {
            self.sessions.show_setup(ui.ctx(), config);
        }
        if let Some(action) = self.pending.clone() {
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
                        _ => "VM を停止して終了しますか？",
                    },
                );
                if let Action::DeleteBackup(info) = &action {
                    ui.strong(&info.name);
                    ui.label("このバックアップは元に戻せません。現在の VM は残ります。");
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
                        Action::Stop => theme::danger(ui, enabled, "停止して終了"),
                        Action::DeleteBackup(_) => theme::danger(ui, enabled, "削除"),
                        Action::Restart => theme::danger(ui, enabled, "再起動"),
                        Action::Restore(_) => theme::primary(ui, enabled, "復元"),
                        _ => theme::primary(ui, enabled, "更新"),
                    };
                    let maintain = stopping && ui.add_enabled(enabled, Button::new("停止して保守を続ける")).clicked();
                    if run.clicked() || maintain {
                        self.pending = None;
                        if stopping {
                            self.after_stop = Some(if maintain { AfterStop::Maintenance } else { AfterStop::Exit });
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
        let configured = self.overview.as_ref().is_some_and(|vm| vm.config.is_some());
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
                if theme::primary(ui, true, "セッションを開く").clicked() {
                    self.tab = Tab::Sessions;
                }
                if ui.button("再起動…").clicked() {
                    self.pending = Some(Action::Restart);
                }
                if theme::danger(ui, true, "停止して終了…").clicked() {
                    self.pending = Some(Action::Stop);
                }
            } else if configured {
                if theme::primary(ui, !self.checking, "起動").clicked() {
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
            });
        } else if creating {
            ui.weak("システム用 32 GiB、データ用 100 GiB の仮想ディスクを作成します。");
        }
        let Some(vm) = &self.overview else { return };
        ui.separator();
        if let Some(c) = &vm.config {
            let system = format!("Fedora Cloud 45  /  {}", c.arch);
            let url = c.url();
            let resources = c.resources;
            let disk_bytes = vm.disk_bytes;
            ui.collapsing("接続先とリソース", |ui| {
                ui.weak(system);
                egui::Grid::new("overview")
                    .num_columns(2)
                    .spacing([32., 13.])
                    .show(ui, |ui| {
                        for (label, value) in [
                            ("接続先", url),
                            ("CPU", format!("{} vCPU", resources.cpus)),
                            ("メモリ", format!("{} MiB", resources.memory)),
                            (
                                "ディスクファイル",
                                format!("{:.2} GiB", disk_bytes as f64 / 1073741824.),
                            ),
                        ] {
                            ui.weak(label);
                            ui.add(egui::Label::new(value).selectable(true));
                            ui.end_row();
                        }
                    });
            });
        } else {
            ui.add_enabled_ui(!self.busy, |ui| {
                ui.collapsing("CPU・メモリ・ポート", |ui| self.resources(ui, true));
            });
            if reserved {
                ui.colored_label(
                    ui.visuals().error_fg_color,
                    "3000〜3999 はプレビュー用です。別のポートを指定してください。",
                );
            }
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
                self.pending = Some(Action::Update { hot: true });
            }
            if ui.add_enabled(exists, Button::new("通常の更新…")).clicked() {
                self.pending = Some(Action::Update { hot: false });
            }
        });
        ui.weak(format!(
            "同梱バージョン  {}",
            &agent_launcher::REVISION[..8]
        ));
        ui.separator();
        section(ui, "バックアップ", |ui| {
            if running && ui.add_enabled(free, Button::new("VM を停止…")).clicked() {
                self.pending = Some(Action::Stop);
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
                            self.pending = Some(Action::DeleteBackup(backup.clone()));
                        }
                        if !exists && ui.add_enabled(free, Button::new("復元…")).clicked() {
                            self.pending = Some(Action::Restore(backup.name.clone()));
                        }
                    });
                });
            }
        }
    }

    fn settings(&mut self, ui: &mut Ui) {
        let running = self.overview.as_ref().is_some_and(|vm| vm.running);
        section(ui, "Agent", |ui| {
            ui.add_enabled_ui(running && !self.sessions.writing(), |ui| {
                ui.menu_button("設定項目を選ぶ", |ui| {
                    theme::menu(ui);
                    ui.set_min_width(184.);
                    if let Some(section) = setup::menu(ui) {
                        self.sessions.open_setup(false, section);
                    }
                });
            });
        });
        if !running {
            ui.weak("VM の起動後に設定できます。");
        }
        ui.separator();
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
        if let Some(vm) = &self.overview
            && let Some(config) = &vm.config
        {
            let changed = self.resources != config.resources;
            ui.separator();
            section(ui, "リソース", |ui| {
                if running {
                    ui.weak("VM の停止後に変更できます。");
                } else if theme::primary(ui, changed && !self.checking, "変更を保存").clicked()
                {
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
            if !running {
                self.resources(ui, false);
            }
        }
        ui.separator();
        section(ui, "管理アプリ", |ui| {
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
