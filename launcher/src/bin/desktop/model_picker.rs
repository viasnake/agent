use super::api::{Models, Operation, Summary};
use super::theme;
use eframe::egui::{self, Popup, ScrollArea, TextEdit, Ui, vec2};
use serde_json::json;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct ModelPicker {
    catalog: Option<(Models, Instant)>,
    filter: String,
    focus_search: bool,
    error: Option<String>,
}

fn efforts<'a>(models: &'a Models, id: &str, model: &str) -> &'a [String] {
    if id == "auto" && models.auto_available {
        &models.auto_efforts
    } else {
        models
            .models
            .iter()
            .find(|m| m.available && m.id == id && m.catalog.iter().any(|name| name == model))
            .and_then(|m| m.efforts.get(model))
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}

fn selection(id: &str, model: &str, effort: Option<&str>) -> Operation {
    let mut body = json!({"modelId":id,"model":model});
    if let Some(e) = effort {
        body["effort"] = json!(e);
    }
    Operation::Model(body)
}

fn change_model(models: &Models, id: &str, model: &str, current: &Summary) -> Operation {
    let keep = current
        .effort
        .as_deref()
        .filter(|e| efforts(models, id, model).iter().any(|v| v == e));
    selection(id, model, keep)
}

fn current(c: &Summary) -> (&str, &str) {
    let id = c.model_config_id.as_deref().unwrap_or_default();
    (
        id,
        if id == "auto" {
            "auto"
        } else {
            c.model.as_deref().unwrap_or_default()
        },
    )
}

const CATALOG_TTL: Duration = Duration::from_secs(60);

fn selector(label: &str, expandable: bool) -> egui::Button<'static> {
    let text = egui::RichText::new(label).size(theme::UI);
    if !expandable {
        return theme::quiet(text).truncate();
    }
    let chevron = egui::Atom::paint(vec2(10., 8.), |ui, args| {
        let center = args.rect.center();
        ui.painter().add(egui::Shape::line(
            vec![
                center + vec2(-4., -2.),
                center + vec2(0., 2.),
                center + vec2(4., -2.),
            ],
            egui::Stroke::new(1.5, theme::MUTED),
        ));
    });
    egui::Button::new((text, chevron))
        .frame_when_inactive(false)
        .min_size(vec2(0., theme::CONTROL))
        .truncate()
}

impl ModelPicker {
    pub fn loaded(&mut self, result: Result<Models, String>) {
        match result {
            Ok(models) => {
                self.error = None;
                self.catalog = Some((models, Instant::now()));
            }
            Err(message) => self.error = Some(message),
        }
    }

    fn load(&mut self, ui: &mut Ui, active: bool) -> Option<Operation> {
        if let Some(message) = &self.error {
            ui.colored_label(ui.visuals().error_fg_color, message);
            if !ui.add_enabled(active, theme::quiet("再試行")).clicked() {
                return None;
            }
            self.error = None;
        } else {
            ui.spinner();
        }
        active.then_some(Operation::Models)
    }

    fn models(
        ui: &mut Ui,
        models: &Models,
        filter: &mut String,
        c: &Summary,
        focus: bool,
    ) -> Option<Operation> {
        let mut op = None;
        let search = ui.add(
            TextEdit::singleline(filter)
                .hint_text("接続名・モデル名で検索")
                .margin(egui::Margin::symmetric(10, 8))
                .desired_width(f32::INFINITY),
        );
        if focus {
            search.request_focus();
        }
        let query = filter.trim().to_lowercase();
        let mut found = false;
        let height = (ui.ctx().content_rect().height() - 236.).clamp(120., 300.);
        // The menu opens above the composer. Keep its search field stationary
        // while filtering, even when only a single result remains.
        let size_id = ui.scope_id().with("unfiltered-height");
        let min_height = if query.is_empty() {
            0.
        } else {
            ui.data(|d| d.get_temp::<f32>(size_id))
                .unwrap_or_default()
                .min(height)
        };
        let mut area = ScrollArea::vertical()
            .max_height(height)
            .auto_shrink([false, true]);
        if focus || search.changed() {
            area = area.vertical_scroll_offset(0.);
        }
        let list = area.show(ui, |ui| {
            ui.set_min_height(min_height);
            let mut item = |ui: &mut Ui, id: &str, model: &str, label: &str| {
                found = true;
                let selected = current(c) == (id, model);
                let row = egui::Button::selectable(selected, label)
                    .truncate()
                    .min_size(vec2(ui.available_width(), theme::CONTROL));
                if ui.add(row).on_hover_text(label).clicked() {
                    if !selected {
                        op = Some(change_model(models, id, model, c));
                    }
                    ui.close();
                }
            };
            if models.auto_available && "auto".contains(&query) {
                item(ui, "auto", "auto", "Auto");
            }
            for conn in models.models.iter().filter(|m| m.available) {
                let matches = conn.name.to_lowercase().contains(&query);
                let mut rows = conn
                    .catalog
                    .iter()
                    .filter(|m| matches || m.to_lowercase().contains(&query))
                    .peekable();
                if rows.peek().is_none() && conn.error.is_none() {
                    continue;
                }
                ui.weak(&conn.name);
                if let Some(error) = &conn.error {
                    ui.colored_label(ui.visuals().error_fg_color, error);
                }
                for model in rows {
                    item(ui, &conn.id, model, model);
                }
            }
            if !found {
                ui.weak(if query.is_empty() {
                    "利用できるモデルがありません。"
                } else {
                    "該当するモデルがありません。"
                });
            }
        });
        if query.is_empty() {
            ui.data_mut(|d| {
                d.insert_temp(size_id, list.content_size.y.min(list.inner_rect.height()))
            });
        }
        ui.separator();
        if ui.add(theme::quiet("モデル接続を設定")).clicked() {
            op = Some(Operation::Configure(super::setup::Section::Models, None));
            ui.close();
        }
        op
    }

    pub fn show(&mut self, ui: &mut Ui, c: &Summary, ready: bool) -> Option<Operation> {
        let mut op = None;
        let (id, model) = current(c);
        let label = match (id, model) {
            ("auto", _) => "Auto",
            (_, "") => "モデルを選ぶ",
            _ => model,
        };
        let active = ready && !c.status.active();
        let show_effort = !id.is_empty() && !model.is_empty();
        let width = (ui.available_width() - if show_effort { 105. } else { 0. }).max(54.);
        let response = ui
            .scope(|ui| {
                ui.set_max_width(width.min(285.));
                ui.add_enabled(active, selector(label, true))
                    .on_hover_text(format!("モデル  {label}"))
                    .on_disabled_hover_text(format!("モデル  {label}"))
            })
            .inner;
        let menu = Popup::menu(&response)
            .align(egui::RectAlign::TOP_START)
            .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside);
        let focus = response.clicked();
        if focus {
            self.filter.clear();
            self.focus_search = true;
        }
        let mut effort = None;
        if show_effort {
            let name = c.effort.as_deref().unwrap_or("推論強度");
            let fixed = self.catalog.as_ref().is_some_and(|(models, t)| {
                t.elapsed() < CATALOG_TTL && efforts(models, id, model).is_empty()
            });
            let button = ui
                .add_enabled(active && !fixed, selector(name, !fixed))
                .on_hover_text("推論強度");
            effort = Some(if fixed {
                button.on_disabled_hover_text("推論強度を変更できません")
            } else {
                button.on_disabled_hover_text(format!("推論強度  {name}"))
            });
        }
        if focus || effort.as_ref().is_some_and(egui::Response::clicked) {
            self.error = None;
            if self
                .catalog
                .as_ref()
                .is_some_and(|(_, t)| t.elapsed() >= CATALOG_TTL)
            {
                self.catalog = None;
            }
        }
        menu.show(|ui| {
            theme::menu(ui);
            ui.set_width(318.);
            if let Some((models, _)) = &self.catalog {
                op = Self::models(
                    ui,
                    models,
                    &mut self.filter,
                    c,
                    std::mem::take(&mut self.focus_search),
                );
            } else {
                op = self.load(ui, active);
            }
        });
        if let Some(button) = effort {
            Popup::menu(&button)
                .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside)
                .align(egui::RectAlign::TOP_START)
                .show(|ui| {
                    theme::menu(ui);
                    ui.set_width(148.);
                    let Some((models, _)) = &self.catalog else {
                        op = self.load(ui, active);
                        return;
                    };
                    let options = efforts(models, id, model);
                    if options.is_empty() {
                        ui.weak("推論強度を変更できません");
                        return;
                    }
                    for level in
                        std::iter::once(None).chain(options.iter().map(|s| Some(s.as_str())))
                    {
                        let selected = c.effort.as_deref() == level;
                        if ui
                            .selectable_label(selected, level.unwrap_or("既定"))
                            .clicked()
                        {
                            if !selected {
                                op = Some(selection(id, model, level));
                            }
                            ui.close();
                        }
                    }
                });
        }
        op
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_changes_keep_supported_effort_and_effort_changes_keep_the_model() {
        let models: Models = serde_json::from_value(json!({
            "models": [
                {"id":"local","name":"Local","available":true,"catalog":["one","two"],
                 "efforts":{"one":["low","high"],"two":["high"]}},
                {"id":"offline","name":"Other","available":false,"catalog":["one"],"efforts":{"one":["high"]}}
            ],
            "autoAvailable":true,"autoEfforts":["low"]
        })).unwrap();
        let c: Summary = serde_json::from_value(json!({
            "id":uuid::Uuid::nil(),"title":"Test","status":"idle","detail":"",
            "modelConfigId":"local","model":"one","effort":"high"
        }))
        .unwrap();
        let payload = |o| {
            if let Operation::Model(body) = o {
                body
            } else {
                panic!()
            }
        };
        assert_eq!(
            payload(change_model(&models, "local", "two", &c))["effort"],
            "high"
        );
        assert!(
            payload(change_model(&models, "auto", "auto", &c))
                .get("effort")
                .is_none()
        );
        assert!(efforts(&models, "offline", "one").is_empty());
        let (id, model) = current(&c);
        assert_eq!(
            payload(selection(id, model, Some("low"))),
            json!({"modelId":"local","model":"one","effort":"low"})
        );
        assert!(payload(selection(id, model, None)).get("effort").is_none());
    }
}
