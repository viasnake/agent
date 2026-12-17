use super::{Confirm, Editor, Request, Section, Task, text};
use crate::theme;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use eframe::egui::{self, Button, TextEdit, Ui};
use serde_json::{Value, json};
use ureq::http::Method;
use uuid::Uuid;

pub(super) const PROVIDERS: [(&str, &str, &str); 8] = [
    ("OpenAI API", "openai", "api_key"),
    ("ChatGPT", "openai", "oauth"),
    ("GitHub Copilot", "github-copilot", "oauth"),
    ("Anthropic", "anthropic", "api_key"),
    ("Google Gemini", "google", "api_key"),
    ("Vertex AI · ADC", "google-vertex", "adc"),
    ("Bedrock · AWS", "amazon-bedrock", "aws"),
    ("Bedrock · API キー", "amazon-bedrock", "api_key"),
];
pub(super) const LIMITS: [(&str, &str, u64); 3] = [
    ("modelRequests", "モデル呼び出し回数", 60),
    ("runSeconds", "実行時間（秒）", 3600),
    ("commandSeconds", "コマンド実行時間（秒）", 300),
];

pub(super) fn forget_undo(ui: &Ui, id: egui::Id) {
    if let Some(mut state) = TextEdit::load_state(ui.ctx(), id) {
        state.clear_undoer();
        state.store(ui.ctx(), id);
    }
}

fn field(
    ui: &mut Ui,
    row: &mut Value,
    key: &str,
    label: &str,
    hint: &str,
    secret: bool,
    lines: usize,
) {
    ui.push_id(key, |ui| {
        ui.spacing_mut().item_spacing.y = 8.;
        let caption = (!label.is_empty()).then(|| ui.label(label));
        let mut s = text(row, key).to_owned();
        let input = if lines > 1 {
            TextEdit::multiline(&mut s).desired_rows(lines)
        } else {
            TextEdit::singleline(&mut s)
        };
        let response = ui.add(
            input
                .password(secret)
                .desired_width(f32::INFINITY)
                .margin(egui::Margin::symmetric(12, 8))
                .hint_text(hint),
        );
        if secret {
            forget_undo(ui, response.id);
        }
        if response.changed() {
            if s.is_empty() && ((secret && key != "value") || key == "profile") {
                row.as_object_mut().unwrap().remove(key);
            } else {
                row[key] = json!(s);
            }
        }
        if let Some(caption) = caption {
            response.labelled_by(caption.id);
        }
    });
}

fn line(ui: &mut Ui, row: &mut Value, key: &str, label: &str) {
    field(ui, row, key, label, "", false, 1);
}

fn secret(ui: &mut Ui, row: &mut Value, key: &str, label: &str, saved: bool) {
    field(
        ui,
        row,
        key,
        label,
        if saved {
            "登録済み ・ 空欄で現在の値を保持"
        } else {
            "未登録"
        },
        true,
        1,
    );
}

fn flag(ui: &mut Ui, row: &mut Value, key: &str, label: &str) {
    let mut b = row[key] == true;
    if ui.checkbox(&mut b, label).changed() {
        row[key] = json!(b);
    }
}

fn number(ui: &mut Ui, row: &mut Value, key: &str, label: &str, max: u64) {
    let mut value = row[key].as_u64().unwrap_or(max);
    ui.horizontal(|ui| {
        ui.label(label);
        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
            if ui
                .add_sized(
                    [96., theme::CONTROL],
                    egui::DragValue::new(&mut value).range(1..=max),
                )
                .changed()
            {
                row[key] = json!(value);
            }
        });
    });
}

fn provider(row: &Value) -> &'static str {
    let auth = row["auth"].as_str().unwrap_or("api_key");
    PROVIDERS
        .iter()
        .find(|(_, p, a)| row["provider"] == *p && auth == *a)
        .map_or("モデル", |p| p.0)
}

pub(super) fn add_model(editor: &mut Editor, provider: &str, auth: &str) {
    let Some(rows) = editor.draft["models"].as_array_mut() else {
        return;
    };
    if rows.len() >= 10 {
        editor.error = Some("モデル接続は10件までです。".into());
        return;
    }
    let id = Uuid::new_v4();
    rows.push(json!({"id":id,"provider":provider,"auth":auth,"name":""}));
    editor.selected = Some(id.to_string());
    editor.choosing_provider = false;
    editor.notice.clear();
}

impl Editor {
    pub(super) fn adding_model(&self) -> bool {
        self.current("models")
            .is_some_and(|row| row.get("status").is_none())
    }

    fn current(&self, key: &str) -> Option<&Value> {
        let id = self.selected.as_deref()?;
        self.draft[key]
            .as_array()?
            .iter()
            .find(|row| text(row, "id") == id)
    }

    pub(super) fn detail_title(&self, section: Section) -> Option<&'static str> {
        if self.choosing_provider {
            return Some("接続方法を選択");
        }
        let row = self.current(section.collection()?)?;
        Some(if section == Section::Models {
            provider(row)
        } else {
            connection_kind(row)
        })
    }

    pub(super) fn has_available_model(&self) -> bool {
        self.draft["models"]
            .as_array()
            .is_some_and(|list| list.iter().any(available))
    }

    pub(super) fn model_available(&self) -> bool {
        self.current("models").is_some_and(available)
    }
}

fn available(model: &Value) -> bool {
    match text(model, "auth") {
        "oauth" => model["authorized"] == true,
        "adc" | "aws" => true,
        _ => model["hasKey"] == true,
    }
}

fn connection_kind(row: &Value) -> &'static str {
    match (text(row, "transport"), text(row, "kind")) {
        ("http", _) => "MCP · HTTP",
        ("stdio", _) => "MCP · 標準入出力",
        (_, "env") => "環境変数",
        _ => "SSH 鍵",
    }
}

pub(super) fn add_connection(ui: &mut Ui, section: Section, key: &str, editor: &mut Editor) {
    let Some(rows) = editor.draft[key].as_array_mut() else {
        return;
    };
    let (label, max) = match section {
        Section::Models => ("接続を追加", 10),
        Section::Mcp => ("サーバーを追加 ▾", 10),
        _ => ("認証情報を追加 ▾", 32),
    };
    if rows.len() >= max {
        return;
    }
    let add = theme::primary(ui, true, label);
    if section == Section::Models {
        if add.clicked() {
            editor.choosing_provider = true;
            editor.notice.clear();
        }
        return;
    }
    let mcp = section == Section::Mcp;
    let choices = if mcp {
        [("HTTP", "http"), ("標準入出力", "stdio")]
    } else {
        [("環境変数", "env"), ("SSH 鍵", "ssh")]
    };
    egui::Popup::menu(&add).show(|ui| {
        theme::menu(ui);
        ui.set_min_width(150.);
        for (label, kind) in choices {
            if ui.button(label).clicked() {
                let id = Uuid::new_v4();
                let new = if mcp {
                    json!({
                        "id": id, "name": "", "transport": kind, "enabled": true,
                        "auth": "none", "command": "", "url": "", "args": [],
                        "privateHosts": [], "clientId": ""
                    })
                } else {
                    json!({"id":id,"name":"","kind":kind})
                };
                rows.insert(0, new);
                editor.selected = Some(id.to_string());
                editor.notice.clear();
                ui.close();
            }
        }
    });
}

fn list_row(ui: &mut Ui, label: &str, detail: &str) -> bool {
    let button = theme::quiet(label)
        .shortcut_text(format!("{detail}    ›"))
        .min_size(egui::vec2(ui.available_width(), 46.))
        .truncate();
    ui.add(button).on_hover_text(label).clicked()
}

fn models(ui: &mut Ui, editor: &mut Editor, confirm: &mut Option<Confirm>) -> Option<Request> {
    if editor.choosing_provider {
        ui.spacing_mut().item_spacing.y = 6.;
        for idx in [1, 2, 0, 3, 4, 7, 5, 6] {
            let (name, p, auth) = PROVIDERS[idx];
            let name = match p {
                "amazon-bedrock" => "Amazon Bedrock",
                "google-vertex" => "Vertex AI",
                _ => name,
            };
            let method = match auth {
                "oauth" => "ログイン",
                "api_key" => "API キー",
                "aws" => "AWS 認証情報",
                _ => "ADC",
            };
            if list_row(ui, name, method) {
                add_model(editor, p, auth);
                break;
            }
        }
        return None;
    }
    let rows = editor.draft["models"].as_array()?;
    if editor.selected.is_none() {
        if editor.dirty() {
            ui.weak("削除を反映するには「変更を保存」を押してください。");
        } else if rows.is_empty() {
            ui.weak("登録済みの接続はありません。");
        }
        ui.scope(|ui| {
            ui.spacing_mut().item_spacing.y = 6.;
            for row in rows {
                let name = text(row, "name");
                let label = if name.is_empty() { provider(row) } else { name };
                let status = if available(row) {
                    "設定済み"
                } else if row["auth"] == "oauth" {
                    "未認証"
                } else {
                    "キー未登録"
                };
                if list_row(ui, label, status) {
                    editor.selected = Some(text(row, "id").to_owned());
                    editor.notice.clear();
                }
            }
        });
        return None;
    }
    let clean = !editor.dirty();
    let rows = editor.draft["models"].as_array_mut()?;
    let i = rows
        .iter()
        .position(|r| Some(text(r, "id")) == editor.selected.as_deref())?;
    let row = &mut rows[i];
    let id = text(row, "id").to_owned();
    let mut request = None;
    let new = row.get("status").is_none();
    ui.push_id(&id, |ui| {
        field(ui, row, "name", "接続名（任意）", provider(row), false, 1);
        if row["provider"] == "amazon-bedrock" {
            line(ui, row, "region", "リージョン");
            if row["auth"] == "aws" {
                line(ui, row, "profile", "プロファイル（任意）");
            }
        }
        if row["auth"] == "adc" {
            line(ui, row, "project", "プロジェクト ID");
            line(ui, row, "location", "ロケーション");
        }
        let oauth = row["auth"] == "oauth";
        if oauth {
            if new {
                ui.weak("保存後に「ログイン」から認証を開始できます。");
            }
        } else if row["auth"] == "aws" || row["auth"] == "adc" {
            ui.weak("VM 内の認証情報を利用します。");
        } else {
            secret(ui, row, "key", "API キー", row["hasKey"] == true);
        }
        if new {
            return;
        }
        if let Some(status) = row["status"].as_str() {
            ui.weak(status);
        }
        if !clean {
            return;
        }
        ui.horizontal(|ui| {
            let post = |action: &str, body: Value| {
                Request::write(
                    if action == "oauth" {
                        Task::Login
                    } else {
                        Task::Inspect
                    },
                    Method::POST,
                    format!("settings/models/{id}/{action}"),
                    body,
                )
            };
            if oauth && row["authorized"] != true && theme::primary(ui, true, "ログイン").clicked()
            {
                request = Some(post("oauth", json!({})));
            }
            let menu = theme::icon(ui, theme::Icon::More, "接続の操作");
            egui::Popup::menu(&menu).show(|ui| {
                theme::menu(ui);
                ui.set_min_width(170.);
                if oauth && row["authorized"] == true && ui.button("再ログイン").clicked() {
                    request = Some(post("oauth", json!({})));
                    ui.close();
                }
                if ui
                    .add_enabled(available(row), Button::new("接続テスト…"))
                    .clicked()
                {
                    *confirm = Some(Confirm::Request(
                        "推論を1回実行します。料金が発生する場合があります。接続をテストしますか？",
                        post("test", json!({"confirmPaid":true})),
                    ));
                    ui.close();
                }
                if oauth && row["authorized"] == true && ui.button("認証を解除…").clicked() {
                    *confirm = Some(Confirm::Request(
                        "この接続の認証を解除しますか？",
                        post("disconnect", json!({})),
                    ));
                    ui.close();
                }
                ui.separator();
                if theme::danger(ui, true, "削除…").clicked() {
                    *confirm = Some(Confirm::Remove("models", i));
                    ui.close();
                }
            });
        });
    });
    request
}

fn auto(ui: &mut Ui, d: &mut Value) {
    ui.label("短い依頼文と条件を Cloudflare Workers AI に送り、モデルを選びます。");
    let mut enabled = !d["autoModel"].is_null();
    if ui.checkbox(&mut enabled, "Auto を使う").changed() {
        d["autoModel"] = if enabled {
            json!({"rules":[],"connectionId":"","accountId":"","fallback":""})
        } else {
            Value::Null
        };
    }
    if !enabled {
        return;
    }
    ui.scope(|ui| {
        ui.spacing_mut().item_spacing.y = 8.;
        ui.label("生成に使う接続");
        let connections = d["models"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let label = |row: &Value| {
            let name = text(row, "name");
            if name.is_empty() { provider(row) } else { name }.to_owned()
        };
        let selected = connections
            .iter()
            .find(|m| m["id"] == d["autoModel"]["connectionId"]);
        let mut choice = None;
        egui::ComboBox::from_id_salt("auto-connection")
            .width(ui.available_width())
            .selected_text(selected.map(label).unwrap_or_else(|| "接続を選択".into()))
            .show_ui(ui, |ui| {
                theme::menu(ui);
                if connections.is_empty() {
                    ui.weak("「モデル接続」で接続を追加してください。");
                }
                for row in connections {
                    if ui
                        .selectable_label(row["id"] == d["autoModel"]["connectionId"], label(row))
                        .clicked()
                    {
                        choice = Some(row["id"].clone());
                    }
                }
            });
        if let Some(id) = choice {
            d["autoModel"]["connectionId"] = id;
        }
    });
    let a = &mut d["autoModel"];
    line(ui, a, "fallback", "既定のモデル ID");
    line(ui, a, "accountId", "Cloudflare アカウント ID");
    secret(ui, a, "token", "Workers AI トークン", false);
    ui.weak("同じアカウントでは空欄で登録済みトークンを保持します。");
    if let Some(rules) = a["rules"].as_array_mut() {
        edit_rows(ui, rules, |ui, r| {
            line(ui, r, "condition", "条件");
            line(ui, r, "model", "モデル ID");
        });
        if ui
            .add_enabled(rules.len() < 8, Button::new("＋ 条件を追加"))
            .clicked()
        {
            rules.push(json!({"id":Uuid::new_v4(),"condition":"","model":""}));
        }
    }
}

fn edit_rows(ui: &mut Ui, rows: &mut Vec<Value>, mut edit: impl FnMut(&mut Ui, &mut Value)) {
    let mut remove = None;
    for (i, row) in rows.iter_mut().enumerate() {
        ui.push_id(i, |ui| {
            edit(ui, row);
            if ui.add(theme::quiet("この行を削除")).clicked() {
                remove = Some(i);
            }
        });
    }
    if let Some(i) = remove {
        rows.remove(i);
    }
}

fn variables(ui: &mut Ui, row: &mut Value) {
    ui.strong("環境変数");
    if let Some(vars) = row.get_mut("variables").and_then(Value::as_array_mut) {
        edit_rows(ui, vars, |ui, r| {
            if r.get("value").is_none() {
                ui.label(format!("{} （登録済み）", text(r, "name")));
            } else {
                field(ui, r, "name", "", "変数名", false, 1);
                field(ui, r, "value", "", "値", true, 1);
            }
        });
    }
    if ui.button("＋ 変数を追加").clicked() {
        if row["variables"].is_null() {
            row["variables"] = json!([]);
        }
        row["variables"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"","value":""}));
    }
}

fn list_field(ui: &mut Ui, row: &mut Value, key: &str, label: &str) {
    ui.label(label);
    let mut s = row[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n");
    if ui
        .add(
            TextEdit::multiline(&mut s)
                .desired_rows(2)
                .desired_width(f32::INFINITY),
        )
        .changed()
    {
        row[key] = if s.is_empty() {
            json!([])
        } else {
            json!(s.split('\n').collect::<Vec<_>>())
        };
    }
}

fn connections(
    ui: &mut Ui,
    editor: &mut Editor,
    key: &'static str,
    confirm: &mut Option<Confirm>,
) -> Option<Request> {
    let clean = !editor.dirty();
    let mcp = key == "mcp";
    let rows = editor.draft[key].as_array_mut()?;
    let Some(id) = editor.selected.as_deref() else {
        ui.weak(if !clean {
            "削除を反映するには「変更を保存」を押してください。"
        } else if mcp {
            "有効なツールは全セッションで利用できます。"
        } else {
            "全セッションのコマンドで利用できます。作業コードから環境変数を読み取れます。"
        });
        ui.spacing_mut().item_spacing.y = 6.;
        for row in rows {
            let kind = connection_kind(row);
            let status = if mcp {
                let enabled = if row["enabled"] == true {
                    "有効"
                } else {
                    "無効"
                };
                format!("{}  ·  {enabled}", kind.trim_start_matches("MCP · "))
            } else {
                kind.to_owned()
            };
            if list_row(ui, text(row, "name"), &status) {
                editor.selected = Some(text(row, "id").to_owned());
                editor.notice.clear();
            }
        }
        return None;
    };
    let i = rows.iter().position(|r| text(r, "id") == id)?;
    let row = &mut rows[i];
    let mut request = None;
    ui.push_id(id, |ui| {
        line(ui, row, "name", "名前");
        if mcp {
            flag(ui, row, "enabled", "有効");
            if row["transport"] == "stdio" {
                line(ui, row, "command", "コマンドの絶対パス");
                list_field(ui, row, "args", "引数（1行に1つ）");
                variables(ui, row);
            } else {
                line(ui, row, "url", "サーバー URL");
                list_field(
                    ui,
                    row,
                    "privateHosts",
                    "プライベート接続を許可するホスト（1行に1つ）",
                );
                ui.horizontal_wrapped(|ui| {
                    for (auth, label) in [
                        ("none", "認証なし"),
                        ("bearer", "Bearer"),
                        ("oauth", "OAuth"),
                    ] {
                        ui.radio_value(&mut row["auth"], json!(auth), label);
                    }
                });
                if row["auth"] == "oauth" {
                    line(ui, row, "clientId", "クライアント ID（任意）");
                    secret(
                        ui,
                        row,
                        "clientSecret",
                        "クライアントシークレット",
                        row["hasClientSecret"] == true,
                    );
                    ui.weak(if row["authorized"] == true {
                        "認証済み"
                    } else {
                        "未認証"
                    });
                } else if row["auth"] == "bearer" {
                    secret(
                        ui,
                        row,
                        "bearer",
                        "Bearer トークン",
                        row["hasBearer"] == true,
                    );
                }
            }
            if let Some(message) = row["status"]["message"].as_str() {
                ui.weak(message);
            }
        } else if row["kind"] == "env" {
            variables(ui, row);
        } else {
            let saved = row["publicKey"].is_string();
            if saved {
                ui.label(text(row, "publicKey"));
                if ui.button("公開鍵をコピー").clicked() {
                    ui.ctx().copy_text(text(row, "publicKey").into());
                }
            } else {
                flag(ui, row, "generateKey", "Ed25519 鍵を生成");
                if row["generateKey"] == false {
                    row.as_object_mut().unwrap().remove("generateKey");
                }
            }
            if row["generateKey"] != true {
                field(
                    ui,
                    row,
                    "privateKey",
                    "SSH 秘密鍵",
                    "パスフレーズなしの秘密鍵",
                    true,
                    3,
                );
            } else {
                row.as_object_mut().unwrap().remove("privateKey");
            }
        }
        if !clean {
            return;
        }
        let post = |action: &str| {
            let login = action == "oauth";
            Request::write(
                if login { Task::Handoff } else { Task::Inspect },
                Method::POST,
                format!("settings/mcp/{id}/{action}"),
                if login {
                    json!({"desktop":true})
                } else {
                    json!({})
                },
            )
        };
        ui.horizontal(|ui| {
            if mcp && row["auth"] == "oauth" && theme::primary(ui, true, "認証").clicked() {
                request = Some(post("oauth"));
            }
            let menu = theme::icon(ui, theme::Icon::More, "その他の操作");
            egui::Popup::menu(&menu).show(|ui| {
                theme::menu(ui);
                ui.set_min_width(170.);
                if mcp {
                    if ui.button("接続テスト…").clicked() {
                        *confirm = Some(Confirm::Request(
                            "登録したサーバーを起動または接続してツールを確認しますか？",
                            post("test"),
                        ));
                        ui.close();
                    }
                    if ui.button("認証を解除…").clicked() {
                        *confirm = Some(Confirm::Request(
                            "認証情報と環境変数を削除しますか？",
                            post("disconnect"),
                        ));
                        ui.close();
                    }
                    ui.separator();
                }
                if theme::danger(ui, true, "削除…").clicked() {
                    *confirm = Some(Confirm::Remove(key, i));
                    ui.close();
                }
            });
        });
    });
    request
}

pub(super) fn item_action(
    ui: &mut Ui,
    section: Section,
    editor: &mut Editor,
    allowed: bool,
) -> Option<Request> {
    let skills = section == Section::Skills;
    let key = if skills { "skills" } else { "memories" };
    let writable = !skills || (editor.draft["writable"] == true && editor.draft["busy"] != true);
    if editor.item.is_null() {
        if theme::primary(
            ui,
            allowed && writable,
            if skills {
                "Skill を追加"
            } else {
                "記憶を追加"
            },
        )
        .clicked()
        {
            editor.item = if skills {
                json!({"content":"---\nname: \ndescription: \n---\n"})
            } else {
                json!({"requestId":Uuid::new_v4(),"text":""})
            };
            editor.original_item = editor.item.clone();
            editor.notice.clear();
        }
        return None;
    }
    let field_name = if skills { "content" } else { "text" };
    let item = &editor.item;
    if !writable
        || !editor.dirty()
        || !theme::primary(
            ui,
            allowed && !text(item, field_name).trim().is_empty(),
            "変更を保存",
        )
        .clicked()
    {
        return None;
    }
    let content = text(item, field_name);
    let revision = &item["revision"];
    let (method, path, body) = match (skills, revision.is_null()) {
        (true, true) => (
            Method::POST,
            key.into(),
            json!({"files":[{"path":"SKILL.md","data":STANDARD.encode(content)}]}),
        ),
        (true, false) => (
            Method::PUT,
            format!("skills/{}", text(item, "name")),
            json!({"revision":revision,"content":content}),
        ),
        (false, true) => (Method::POST, key.into(), item.clone()),
        (false, false) => (
            Method::PATCH,
            format!("memories/{}", text(item, "id")),
            json!({"revision":revision,"text":content}),
        ),
    };
    Some(Request::write(
        if skills { Task::Save } else { Task::Memory },
        method,
        path,
        body,
    ))
}

fn items(
    ui: &mut Ui,
    editor: &mut Editor,
    skills: bool,
    confirm: &mut Option<Confirm>,
) -> Option<Request> {
    let key = if skills { "skills" } else { "memories" };
    let data = &editor.draft;
    let item = &mut editor.item;
    let writable = !skills || (data["writable"] == true && data["busy"] != true);
    if !writable {
        ui.weak("実行中の作業や保存先の権限を確認してください。");
    }
    for e in data["errors"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        ui.colored_label(ui.visuals().error_fg_color, e);
    }
    if item.is_null() {
        let rows = data[key].as_array()?;
        if rows.is_empty() {
            ui.weak(if skills {
                "共有の Skills はありません。"
            } else {
                "共有の記憶はありません。"
            });
        }
        ui.spacing_mut().item_spacing.y = 6.;
        for row in rows {
            let id = text(row, if skills { "name" } else { "id" });
            let path = format!("{key}/{id}");
            let mut open = false;
            ui.horizontal(|ui| {
                let label = if skills { id } else { text(row, "text") };
                let editable = writable && !row["revision"].is_null();
                let width = ui.available_width()
                    - if editable {
                        theme::CONTROL + ui.spacing().item_spacing.x
                    } else {
                        0.
                    };
                open = ui
                    .allocate_ui_with_layout(
                        egui::vec2(width, 46.),
                        egui::Layout::top_down(egui::Align::Min),
                        |ui| list_row(ui, label, if writable { "編集" } else { "表示" }),
                    )
                    .inner;
                if editable {
                    let menu = theme::icon(ui, theme::Icon::More, "その他の操作");
                    egui::Popup::menu(&menu).show(|ui| {
                        theme::menu(ui);
                        ui.set_min_width(140.);
                        if ui.button("編集").clicked() {
                            open = true;
                            ui.close();
                        }
                        if theme::danger(ui, true, "削除…").clicked() {
                            let req = Request::write(
                                if skills { Task::Save } else { Task::Memory },
                                Method::DELETE,
                                &path,
                                json!({"revision":row["revision"]}),
                            );
                            *confirm =
                                Some(Confirm::Request("全セッションから削除しますか？", req));
                            ui.close();
                        }
                    });
                }
            });
            if skills {
                ui.weak(text(row, "description"));
                if let Some(e) = row["error"].as_str() {
                    ui.colored_label(ui.visuals().error_fg_color, e);
                }
            }
            if open {
                if skills {
                    return Some(Request::read(Task::Skill, path));
                }
                *item = json!({"id":id,"text":row["text"],"revision":row["revision"]});
                editor.original_item = item.clone();
            }
        }
    } else {
        let field_name = if skills { "content" } else { "text" };
        ui.add_enabled_ui(writable, |ui| {
            field(
                ui,
                item,
                field_name,
                if skills { "SKILL.md" } else { "内容" },
                "",
                false,
                if skills { 9 } else { 4 },
            )
        });
    }
    None
}

pub(super) fn show(
    ui: &mut Ui,
    section: Section,
    editor: &mut Editor,
    confirm: &mut Option<Confirm>,
) -> Option<Request> {
    let d = &mut editor.draft;
    match section {
        Section::Models => return models(ui, editor, confirm),
        Section::Auto => auto(ui, d),
        Section::Credentials | Section::Mcp => {
            return connections(ui, editor, section.collection()?, confirm);
        }
        Section::Skills | Section::Memory => {
            return items(ui, editor, section == Section::Skills, confirm);
        }
        Section::Git => {
            ui.strong("Git のコミット作成者");
            line(ui, d, "name", "作成者名");
            line(ui, d, "email", "メールアドレス");
        }
        Section::Instructions => {
            field(
                ui,
                d,
                "instructions",
                "すべてのセッションで使う指示",
                "",
                false,
                7,
            );
        }
        Section::Agent => {
            ui.weak("すべてのセッションで、次の応答から適用されます。");
            for (key, label, max) in LIMITS {
                number(ui, &mut d["limits"], key, label, max);
            }
        }
        Section::Network => {
            ui.strong("作業環境から接続を許可する宛先");
            if d["applied"] == false {
                ui.weak("未反映です。");
            }
            let rows = d["entries"].as_array_mut()?;
            if ui
                .add_enabled(rows.len() < 64, Button::new("＋ 接続先を追加"))
                .clicked()
            {
                rows.insert(0, json!({"name":"","ip":"","port":443}));
            }
            edit_rows(ui, rows, |ui, r| {
                line(ui, r, "name", "名前");
                line(ui, r, "ip", "IPv4 アドレス");
                number(ui, r, "port", "TCP ポート", 65535);
            });
        }
    }
    None
}
