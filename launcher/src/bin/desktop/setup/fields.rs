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
    pub(super) fn new_model(&self) -> Option<usize> {
        self.draft["models"].as_array()?.iter().position(|row| {
            row.get("status").is_none() && Some(text(row, "id")) == self.selected.as_deref()
        })
    }

    pub(super) fn cancel_new_model(&mut self) {
        if let Some(index) = self.new_model() {
            self.draft["models"].as_array_mut().unwrap().remove(index);
            self.selected = None;
            self.proposed = None;
            self.error = None;
        }
    }
}

fn models(ui: &mut Ui, editor: &mut Editor, confirm: &mut Option<Confirm>) -> Option<Request> {
    let rows = editor.draft["models"].as_array()?;
    if rows.is_empty() || editor.choosing_provider {
        ui.label("接続方法を選択");
        ui.add_space(4.);
        ui.columns(2, |cols| {
            for (col, (name, p, a)) in cols.iter_mut().zip([PROVIDERS[1], PROVIDERS[2]]) {
                if col
                    .add(Button::new(name).min_size(egui::vec2(col.available_width(), 46.)))
                    .clicked()
                {
                    add_model(editor, p, a);
                }
            }
        });
        ui.columns(2, |cols| {
            for (col, (title, indices)) in cols.iter_mut().zip([
                ("API キー  ▾", &[0, 3, 4, 7][..]),
                ("VM 内の認証情報  ▾", &[5, 6][..]),
            ]) {
                egui::containers::menu::MenuButton::from_button(
                    Button::new(title).min_size(egui::vec2(col.available_width(), 46.)),
                )
                .ui(col, |ui| {
                    theme::menu(ui);
                    for &index in indices {
                        let (name, p, a) = PROVIDERS[index];
                        if ui.button(name).clicked() {
                            add_model(editor, p, a);
                            ui.close();
                        }
                    }
                });
            }
        });
        ui.weak("全セッションで共有します。認証情報は会話に送信されません。");
        return None;
    }
    let clean = !editor.dirty();
    let current = rows
        .iter()
        .find(|r| Some(text(r, "id")) == editor.selected.as_deref())
        .unwrap_or(&rows[0]);
    let name = |row| {
        let label = text(row, "name");
        if label.is_empty() {
            provider(row).to_owned()
        } else {
            label.to_owned()
        }
    };
    ui.horizontal(|ui| {
        if rows.len() == 1 || current.get("status").is_none() {
            ui.strong(provider(current));
        } else {
            egui::ComboBox::from_id_salt("connection")
                .selected_text(name(current))
                .width(ui.available_width() * 0.55)
                .truncate()
                .show_ui(ui, |ui| {
                    theme::menu(ui);
                    for row in rows {
                        let id = text(row, "id");
                        if ui
                            .selectable_label(id == text(current, "id"), name(row))
                            .clicked()
                        {
                            editor.selected = Some(id.into());
                        }
                    }
                });
        }
        if rows.len() < 10 && clean {
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if ui.add(theme::quiet("＋ 接続を追加")).clicked() {
                    editor.choosing_provider = true;
                    editor.notice.clear();
                }
            });
        }
    });
    let rows = editor.draft["models"].as_array_mut()?;
    let i = rows
        .iter()
        .position(|r| Some(text(r, "id")) == editor.selected.as_deref())
        .unwrap_or(0);
    let row = &mut rows[i];
    let id = text(row, "id").to_owned();
    editor.selected = Some(id.clone());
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
        ui.horizontal_wrapped(|ui| {
            if let Some(status) = row["status"].as_str() {
                ui.weak(status);
            }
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
            if oauth && theme::primary(ui, clean, "ログイン").clicked() {
                request = Some(post("oauth", json!({})));
            }
            if ui
                .add_enabled(clean, Button::new("接続テスト…"))
                .on_disabled_hover_text("先に変更を保存してください。")
                .clicked()
            {
                *confirm = Some(Confirm::Request(
                    "推論を1回実行します。料金が発生する場合があります。接続をテストしますか？",
                    post("test", json!({"confirmPaid":true})),
                ));
            }
            if oauth
                && row["authorized"] == true
                && theme::danger(ui, clean, "認証を解除…").clicked()
            {
                *confirm = Some(Confirm::Request(
                    "この接続の認証を解除しますか？",
                    post("disconnect", json!({})),
                ));
            }
            if theme::danger(ui, true, "削除…").clicked() {
                *confirm = Some(Confirm::Remove("models", i));
            }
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
    ui.horizontal_wrapped(|ui| {
        ui.label("生成に使う接続");
        let mut choice = None;
        for m in d["models"].as_array().into_iter().flatten() {
            let name = text(m, "name");
            if ui
                .selectable_label(
                    m["id"] == d["autoModel"]["connectionId"],
                    if name.is_empty() { provider(m) } else { name },
                )
                .clicked()
            {
                choice = Some(m["id"].clone());
            }
        }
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
    mcp: bool,
    confirm: &mut Option<Confirm>,
) -> Option<Request> {
    let clean = !editor.dirty();
    let key = if mcp { "mcp" } else { "workCredentials" };
    let rows = editor.draft[key].as_array_mut()?;
    let mut request = None;
    if mcp {
        ui.weak("有効なツールは全セッションで利用できます。");
    } else {
        ui.weak("全セッションのコマンドで利用できます。作業コードから環境変数を読み取れます。");
    }
    let choices = if mcp {
        [("＋ HTTP", "http"), ("＋ 標準入出力", "stdio")]
    } else {
        [("＋ 環境変数", "env"), ("＋ SSH 鍵", "ssh")]
    };
    ui.horizontal(|ui| {
        let max = if mcp { 10 } else { 32 };
        for (label, kind) in choices {
            if ui
                .add_enabled(rows.len() < max, Button::new(label))
                .clicked()
            {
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
            }
        }
    });
    for (i, row) in rows.iter_mut().enumerate() {
        let id = text(row, "id").to_owned();
        let title = format!(
            "{}  {}",
            text(row, "name"),
            text(row, if mcp { "transport" } else { "kind" })
        );
        egui::CollapsingHeader::new(title)
            .default_open(i == 0)
            .id_salt(&id)
            .show(ui, |ui| {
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
                    ui.label(text(&row["status"], "message"));
                    ui.horizontal_wrapped(|ui| {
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
                        if row["auth"] == "oauth"
                            && ui.add_enabled(clean, Button::new("認証")).clicked()
                        {
                            request = Some(post("oauth"));
                        }
                        if ui.add_enabled(clean, Button::new("接続テスト…")).clicked() {
                            *confirm = Some(Confirm::Request(
                                "登録したサーバーを起動または接続してツールを確認しますか？",
                                post("test"),
                            ));
                        }
                        if theme::danger(ui, clean, "認証を解除…").clicked() {
                            *confirm = Some(Confirm::Request(
                                "認証情報と環境変数を削除しますか？",
                                post("disconnect"),
                            ));
                        }
                    });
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
                if theme::danger(ui, true, "削除…").clicked() {
                    *confirm = Some(Confirm::Remove(key, i));
                }
            });
    }
    request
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
    ui.strong(if skills {
        "共有 Skills"
    } else {
        "共有の記憶"
    });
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
        if ui.add_enabled(writable, Button::new("＋ 新規")).clicked() {
            *item = if skills {
                json!({"content":"---\nname: \ndescription: \n---\n"})
            } else {
                json!({"requestId":Uuid::new_v4(),"text":""})
            };
        }
        for row in data[key].as_array().into_iter().flatten() {
            ui.separator();
            let id = text(row, if skills { "name" } else { "id" });
            if skills {
                ui.strong(id);
                ui.label(text(row, "description"));
                if let Some(e) = row["error"].as_str() {
                    ui.colored_label(ui.visuals().error_fg_color, e);
                }
            } else {
                ui.label(text(row, "text"));
            }
            let path = format!("{key}/{id}");
            let mut open = false;
            ui.horizontal(|ui| {
                open = ui.button(if writable { "編集" } else { "表示" }).clicked();
                if theme::danger(ui, writable && !row["revision"].is_null(), "削除…").clicked()
                {
                    let req = Request::write(
                        if skills { Task::Save } else { Task::Memory },
                        Method::DELETE,
                        &path,
                        json!({"revision":row["revision"]}),
                    );
                    *confirm = Some(Confirm::Request("全セッションから削除しますか？", req));
                }
            });
            if open {
                if skills {
                    return Some(Request::read(Task::Skill, path));
                }
                *item = json!({"id":id,"text":row["text"],"revision":row["revision"]});
            }
        }
    } else {
        let field_name = if skills { "content" } else { "text" };
        field(
            ui,
            item,
            field_name,
            if skills { "SKILL.md" } else { "内容" },
            "",
            false,
            if skills { 9 } else { 4 },
        );
        let mut save = false;
        ui.horizontal(|ui| {
            save = theme::primary(
                ui,
                writable && !text(item, field_name).trim().is_empty(),
                "保存",
            )
            .clicked();
            if ui.button("キャンセル").clicked() {
                *item = Value::Null;
            }
        });
        if save {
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
            return Some(Request::write(
                if skills { Task::Save } else { Task::Memory },
                method,
                path,
                body,
            ));
        }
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
            return connections(ui, editor, section == Section::Mcp, confirm);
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
