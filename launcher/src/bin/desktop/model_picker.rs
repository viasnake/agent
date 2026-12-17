use super::api::{Models, Operation, Summary};
use super::theme;
use eframe::egui::{self, Align, Context, Layout, ScrollArea, TextEdit};
use serde_json::json;

#[derive(Default)]
pub(super) struct ModelPicker {
    models: Option<Models>,
    connection: String,
    model: String,
    effort: Option<String>,
    filter: String,
}

impl ModelPicker {
    pub(super) fn is_open(&self) -> bool {
        self.models.is_some()
    }

    pub(super) fn open(models: Models, current: &Summary) -> Self {
        let mut picker = Self::default();
        let id = current.model_config_id.as_deref().unwrap_or_default();
        let model = current.model.as_deref().unwrap_or_default();
        if id == "auto" && models.auto_available {
            picker.connection = "auto".into();
            picker.model = "auto".into();
        } else if models
            .models
            .iter()
            .any(|m| m.available && m.id == id && m.catalog.iter().any(|name| name == model))
        {
            picker.connection = id.to_owned();
            picker.model = model.to_owned();
        }
        picker.effort = current.effort.clone().filter(|effort| {
            Self::efforts(&models, &picker.connection, &picker.model).contains(effort)
        });
        picker.models = Some(models);
        picker
    }

    fn efforts<'a>(models: &'a Models, id: &str, model: &str) -> &'a [String] {
        if id == "auto" {
            &models.auto_efforts
        } else {
            models
                .models
                .iter()
                .find(|m| m.id == id)
                .and_then(|m| m.efforts.get(model))
                .map(Vec::as_slice)
                .unwrap_or_default()
        }
    }

    pub(super) fn show(&mut self, ctx: &Context) -> Option<Operation> {
        let models = self.models.as_ref()?;
        let mut close = false;
        let mut op = None;
        let dialog = theme::modal(ctx, "model").show(ctx, |ui| {
            ui.set_width(440.);
            ui.spacing_mut().item_spacing.y = 12.;
            ui.horizontal(|ui| {
                ui.heading("モデルを変更");
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    close = theme::icon(ui, theme::Icon::Close, "閉じる").clicked();
                });
            });
            ui.add(
                TextEdit::singleline(&mut self.filter)
                    .hint_text("接続名・モデル名で検索")
                    .margin(egui::Margin::symmetric(10, 8))
                    .desired_width(f32::INFINITY),
            );
            let filter = self.filter.to_lowercase();
            let mut visible_selection = false;
            ScrollArea::vertical()
                .auto_shrink([false, false])
                .max_height((ctx.content_rect().height() - 302.).clamp(100., 244.))
                .show(ui, |ui| {
                    ui.spacing_mut().item_spacing.y = 4.;
                    let mut found = false;
                    let mut item =
                        |ui: &mut eframe::egui::Ui, id: &str, model: &str, label: String| {
                            if !label.to_lowercase().contains(&filter) {
                                return;
                            }
                            found = true;
                            let selected = self.connection == id && self.model == model;
                            if ui
                                .add(
                                    egui::Button::selectable(selected, &label)
                                        .min_size(egui::vec2(ui.available_width(), 36.))
                                        .truncate(),
                                )
                                .on_hover_text(&label)
                                .clicked()
                                && !selected
                            {
                                self.connection = id.to_owned();
                                self.model = model.to_owned();
                                self.effort = None;
                            }
                            visible_selection |= self.connection == id && self.model == model;
                        };
                    if models.auto_available {
                        item(ui, "auto", "auto", "Auto".into());
                    }
                    for conn in models.models.iter().filter(|m| m.available) {
                        if let Some(error) = &conn.error {
                            ui.colored_label(
                                ui.visuals().error_fg_color,
                                format!("{}  {error}", conn.name),
                            );
                        }
                        for model in &conn.catalog {
                            item(ui, &conn.id, model, format!("{} / {model}", conn.name));
                        }
                    }
                    if !found {
                        if filter.is_empty() {
                            ui.weak("利用できるモデルがありません。");
                        } else {
                            ui.weak("該当するモデルがありません。");
                        }
                    }
                });
            let efforts = Self::efforts(models, &self.connection, &self.model);
            if visible_selection && self.connection == "auto" {
                ui.label("依頼文の一部が Cloudflare Workers AI に送信される場合があります。");
            }
            if visible_selection && !efforts.is_empty() {
                ui.horizontal_wrapped(|ui| {
                    ui.label("推論強度");
                    ui.radio_value(&mut self.effort, None, "既定");
                    for e in efforts {
                        ui.radio_value(&mut self.effort, Some(e.clone()), e);
                    }
                });
            }
            ui.horizontal(|ui| {
                if ui.add(theme::quiet("接続を設定")).clicked() {
                    op = Some(Operation::Configure(super::setup::Section::Models, None));
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if theme::primary(ui, visible_selection, "変更").clicked() {
                        let mut body = json!({"modelId":self.connection,"model":self.model});
                        if let Some(e) = &self.effort {
                            body["effort"] = json!(e);
                        }
                        op = Some(Operation::Model(body));
                    }
                });
            });
        });
        if close || op.is_some() || dialog.should_close() {
            self.models = None;
        }
        op
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_restore_available_selections() {
        let models = || {
            serde_json::from_value(json!({
                "models": [
                    {"id":"local","name":"Local","available":true,"catalog":["one"],
                     "efforts":{"one":["low","high"]}},
                    {"id":"offline","name":"Other","available":false,"catalog":["one"],"efforts":{}}
                ],
                "autoAvailable":true,"autoEfforts":["low"]
            }))
            .unwrap()
        };
        let open = |id: &str, model: &str, effort: &str| {
            let current = serde_json::from_value(json!({
                "id":uuid::Uuid::nil(),"title":"Test","status":"idle","detail":"",
                "modelConfigId":id,"model":model,"effort":effort
            }))
            .unwrap();
            ModelPicker::open(models(), &current)
        };
        assert_eq!(open("local", "one", "high").effort.as_deref(), Some("high"));
        assert_eq!(open("auto", "auto", "low").effort.as_deref(), Some("low"));
        assert_eq!(open("local", "one", "removed").effort, None);
        assert!(open("local", "removed", "low").connection.is_empty());
        assert!(open("offline", "one", "low").connection.is_empty());
    }
}
