use super::{Action, App, Login, Tab, login, theme};
use eframe::egui::{self, Align, Button, Frame, Layout, Margin, RichText, Stroke, Ui, vec2};

impl App {
    fn header(&mut self, ui: &mut Ui, running: bool) {
        let border = ui.visuals().window_stroke;
        let header = Frame::NONE
            .inner_margin(Margin::symmetric(12, 6))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.spacing_mut().item_spacing.x = 3.;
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
                                .min_size(vec2(0., 32.)),
                        );
                        if selected {
                            ui.painter().hline(
                                link.rect.x_range().shrink(6.),
                                link.rect.bottom() + 5.,
                                Stroke::new(2.5, color),
                            );
                        }
                        if link.clicked() {
                            self.tab = tab;
                        }
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        ui.spacing_mut().item_spacing.x = 9.;
                        let recent = self.checked.is_some_and(|t| t.elapsed().as_secs() < 2);
                        let label = if self.checking && !self.automatic {
                            "確認中…"
                        } else if recent && self.check_error.is_none() {
                            ui.ctx()
                                .request_repaint_after(std::time::Duration::from_secs(2));
                            "確認済み"
                        } else {
                            "状態を確認"
                        };
                        if theme::refresh(
                            ui,
                            !self.busy && !self.checking,
                            Button::new(label).min_size(vec2(96., 30.)),
                        )
                        .clicked()
                        {
                            self.check(ui.ctx(), false);
                        }
                        if let Some(error) = &self.check_error {
                            let button = ui.button(
                                RichText::new("確認失敗").color(ui.visuals().error_fg_color),
                            );
                            egui::Popup::from_toggle_button_response(&button).show(|ui| {
                                ui.set_max_width(340.);
                                ui.label(error);
                            });
                        } else {
                            ui.label(format!("VM {}", self.status()));
                        }
                        theme::dot(
                            ui,
                            if self.check_error.is_some() {
                                ui.visuals().error_fg_color
                            } else if self.busy {
                                ui.visuals().warn_fg_color
                            } else if running {
                                theme::running(ui)
                            } else {
                                ui.visuals().weak_text_color()
                            },
                        );
                    });
                });
            });
        ui.painter().hline(
            header.response.rect.x_range(),
            header.response.rect.bottom(),
            border,
        );
    }

    pub fn render(&mut self, ui: &mut Ui) {
        let enabled = !self.busy && !self.checking && !self.sessions.pending();
        egui::CentralPanel::default()
            .frame(Frame::NONE.fill(ui.visuals().panel_fill))
            .show(ui, |ui| {
                let running = self.overview.as_ref().is_some_and(|v| v.running);
                ui.spacing_mut().item_spacing.y = 0.;
                self.header(ui, running);
                ui.spacing_mut().item_spacing.y = 8.;
                if self.busy {
                    Frame::NONE.inner_margin(12).show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.spinner();
                            ui.label(&self.progress);
                        });
                    });
                }
                if self.tab == Tab::Sessions {
                    if let Some(config) = self.overview.as_ref().and_then(|v| v.config.as_ref())
                        && !self.busy
                        && !self.hidden
                    {
                        self.sessions.show(ui, config, self.pending.is_none());
                    }
                    return;
                }
                egui::ScrollArea::vertical()
                    .id_salt(self.tab as u8)
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        let side = ((ui.available_width() - 760.) / 2.).clamp(20., 125.) as i8;
                        Frame::NONE
                            .inner_margin(Margin::symmetric(side, 22))
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                if self.failed && self.result_tab == self.tab {
                                    ui.colored_label(ui.visuals().error_fg_color, &self.output);
                                    ui.separator();
                                }
                                ui.add_enabled_ui(!self.busy, |ui| match self.tab {
                                    Tab::Vm => self.vm(ui),
                                    Tab::Maintenance => self.maintenance(ui),
                                    Tab::Settings => self.settings(ui),
                                    Tab::Sessions => unreachable!(),
                                });
                                if !self.failed
                                    && self.result_tab == self.tab
                                    && !self.output.is_empty()
                                {
                                    ui.separator();
                                    ui.add(egui::Label::new(&self.output).wrap().selectable(true));
                                }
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
            let dialog = theme::modal(ui.ctx(), "confirm").show(ui.ctx(), |ui| {
                ui.set_width(398.);
                ui.heading(match action {
                    Action::Restart => "VM を再起動しますか？",
                    Action::Update { hot: false } => "通常の更新を実行しますか？",
                    Action::Update { hot: true } => "アプリのみ更新しますか？",
                    Action::Restore(_) => "バックアップを復元しますか？",
                    _ => "VM を停止しますか？",
                });
                if let Action::Restore(name) = &action {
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
                ui.horizontal(|ui| {
                    if ui.button("キャンセル").clicked() {
                        self.pending = None;
                    }
                    let run = match action {
                        Action::Stop => theme::danger(ui, enabled, "VM を停止"),
                        Action::Restart => theme::danger(ui, enabled, "再起動"),
                        Action::Restore(_) => theme::primary(ui, enabled, "復元"),
                        _ => theme::primary(ui, enabled, "更新"),
                    };
                    if run.clicked() {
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
            ui.heading("仮想マシン");
            ui.weak(format!("Fedora Cloud 45  /  {}", c.arch));
            ui.separator();
            egui::Grid::new("overview")
                .num_columns(2)
                .spacing([32., 13.])
                .show(ui, |ui| {
                    for (label, value) in [
                        ("接続先", c.url()),
                        ("CPU", format!("{} vCPU", c.resources.cpus)),
                        ("メモリ", format!("{} MiB", c.resources.memory)),
                        (
                            "ディスクファイル",
                            format!("{:.2} GiB", vm.disk_bytes as f64 / 1073741824.),
                        ),
                    ] {
                        ui.weak(label);
                        ui.add(egui::Label::new(value).selectable(true));
                        ui.end_row();
                    }
                });
            ui.add_space(8.);
            ui.horizontal_wrapped(|ui| {
                if running {
                    if theme::primary(ui, true, "セッションを開く").clicked() {
                        self.tab = Tab::Sessions;
                    }
                    if ui.button("再起動…").clicked() {
                        self.pending = Some(Action::Restart);
                    }
                    if theme::danger(ui, true, "停止…").clicked() {
                        self.pending = Some(Action::Stop);
                    }
                } else if theme::primary(ui, !self.checking, "起動").clicked() {
                    self.run(ui.ctx(), Some(Action::Start), false);
                }
            });
            if running {
                ui.weak("管理アプリを閉じても VM は動き続けます。");
            }
        } else {
            ui.heading("仮想マシンを作成");
            ui.label("システム用 32 GiB、データ用 100 GiB の仮想ディスクを作成します。");
            ui.separator();
            self.resources(ui, true);
            let reserved = (3000..4000).contains(&self.resources.port);
            if reserved {
                ui.colored_label(
                    ui.visuals().error_fg_color,
                    "3000〜3999 はプレビュー用です。別のポートを指定してください。",
                );
            }
            ui.add_space(4.);
            ui.horizontal(|ui| {
                if theme::primary(ui, !reserved && !self.checking, "VM を作成して起動").clicked()
                {
                    self.run(ui.ctx(), Some(Action::Init(self.resources)), false);
                }
                if ui
                    .add_enabled(!self.checking, Button::new("動作確認"))
                    .clicked()
                {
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
        let free = !self.checking && !self.sessions.pending();
        let exists = self.overview.as_ref().is_some_and(|v| v.config.is_some());
        let running = self.overview.as_ref().is_some_and(|v| v.running);
        ui.heading("診断");
        ui.horizontal_wrapped(|ui| {
            if ui
                .add_enabled(free && running, Button::new("Web GUI（デバッグ用）"))
                .clicked()
            {
                self.run(ui.ctx(), None, true);
            }
            if ui.add_enabled(free, Button::new("動作確認")).clicked() {
                self.run(ui.ctx(), Some(Action::Doctor), false);
            }
            if ui
                .add_enabled(free && running, Button::new("ログを表示"))
                .clicked()
            {
                self.run(ui.ctx(), Some(Action::Logs), false);
            }
        });
        ui.separator();
        ui.horizontal(|ui| {
            ui.heading("更新");
            ui.weak(format!(
                "同梱バージョン  {}",
                &agent_launcher::REVISION[..8]
            ));
        });
        ui.horizontal_wrapped(|ui| {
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
        ui.separator();
        ui.heading("バックアップ");
        ui.label("認証情報を含みます。暗号化されません。");
        if running {
            ui.weak("バックアップは VM の停止後に作成できます。");
        }
        if exists
            && ui
                .add_enabled(!running && free, Button::new("バックアップを作成"))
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
        ui.heading("Agent の設定");
        ui.horizontal_wrapped(|ui| {
            let running = self.overview.as_ref().is_some_and(|vm| vm.running);
            if theme::primary(
                ui,
                running && !self.sessions.writing(),
                "モデル接続・作業設定",
            )
            .clicked()
            {
                self.sessions.open_setup(false);
            }
            ui.weak(if running {
                "モデル、MCP、認証情報、指示などを管理します。"
            } else {
                "VM を起動すると設定できます。"
            });
        });
        ui.separator();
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
        ui.weak("選択はすぐに保存され、次回のログインから有効になります。");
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
                if theme::primary(ui, changed && !self.checking, "変更を保存").clicked() {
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
        ui.heading("管理アプリ");
        ui.weak("終了しても VM は動き続けます。");
        if ui.button("管理アプリを終了").clicked() {
            self.quit(ui.ctx());
        }
    }
}
