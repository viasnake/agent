use super::{Section, text};
use crate::api::Client;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use ureq::http::Method;

#[derive(Clone, Copy, PartialEq)]
pub enum Task {
    Load,
    Save,
    Inspect,
    Login,
    Handoff,
    Skill,
    Memory,
}

pub struct Request {
    pub task: Task,
    method: Method,
    path: String,
    body: Option<Value>,
}

impl Request {
    pub fn read(task: Task, path: impl Into<String>) -> Self {
        Self {
            task,
            method: Method::GET,
            path: path.into(),
            body: None,
        }
    }

    pub fn write(task: Task, method: Method, path: impl Into<String>, body: Value) -> Self {
        Self {
            task,
            method,
            path: path.into(),
            body: Some(body),
        }
    }

    pub fn writing(&self) -> bool {
        self.method != Method::GET
    }

    pub fn execute(&self, client: &mut Client) -> Result<Value> {
        let path = &self.path;
        let valid = path
            .split('/')
            .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
        ensure!(valid, "設定の識別子が不正です。");
        let result: Value = client.send(self.method.clone(), path, self.body.clone())?;
        if self.task == Task::Handoff {
            let ticket = text(&result, "ticket");
            ensure!(
                ticket.len() == 64 && ticket.bytes().all(|b| b.is_ascii_hexdigit()),
                "認証リンクが無効です。"
            );
            return Ok(json!(format!("{}/oauth/desktop/{ticket}", client.origin())));
        }
        if self.task == Task::Memory {
            return client.send(Method::GET, "memories", None);
        }
        if path == "settings" || self.task == Task::Inspect {
            return snapshot(result);
        }
        Ok(result)
    }
}

fn retain(v: &mut Value, fields: &[&str]) {
    if let Some(map) = v.as_object_mut() {
        map.retain(|key, _| fields.contains(&key.as_str()));
    }
}

const MODEL: &[&str] = &[
    "id", "name", "provider", "auth", "project", "location", "region", "profile", "key",
];
const MCP: &[&str] = &[
    "id",
    "name",
    "enabled",
    "transport",
    "command",
    "args",
    "url",
    "privateHosts",
    "auth",
    "clientId",
    "bearer",
    "clientSecret",
];
const WORK: &[&str] = &["id", "name", "kind", "privateKey", "generateKey"];

// Management responses include the actual credentials. Retain only editable
// metadata. Absent secrets ask the service to preserve its current version.
fn snapshot(mut value: Value) -> Result<Value> {
    let invalid = "設定の形式を確認できません。";
    ensure!(
        value["revision"].is_u64()
            && value["instructions"].is_string()
            && value["limits"].is_object(),
        invalid
    );
    retain(
        &mut value,
        &[
            "revision",
            "models",
            "mcp",
            "workCredentials",
            "autoModel",
            "instructions",
            "limits",
        ],
    );
    if let Some(auto) = value.get_mut("autoModel") {
        retain(auto, &["connectionId", "accountId", "fallback", "rules"]);
    }
    for (key, fields) in [("models", MODEL), ("mcp", MCP), ("workCredentials", WORK)] {
        let items = value[key].as_array_mut().context(invalid)?;
        for item in items {
            ensure!(text(item, "id").parse::<uuid::Uuid>().is_ok(), invalid);
            let env: Vec<_> = item["env"]
                .as_object()
                .into_iter()
                .flat_map(|map| map.keys())
                .map(|name| json!({"name":name}))
                .collect();
            item.as_object_mut().context(invalid)?.retain(|k, _| {
                !matches!(
                    k.as_str(),
                    "key" | "privateKey" | "bearer" | "clientSecret" | "generateKey"
                ) && (fields.contains(&k.as_str())
                    || matches!(
                        k.as_str(),
                        "hasKey"
                            | "hasBearer"
                            | "hasClientSecret"
                            | "authorized"
                            | "status"
                            | "publicKey"
                    ))
            });
            if !env.is_empty() {
                item["variables"] = json!(env);
            }
        }
    }
    Ok(value)
}

pub(super) fn payload(draft: &Value, section: Section) -> Result<Value> {
    let mut data = draft.clone();
    if section == Section::Network {
        retain(&mut data, &["revision", "entries"]);
    }
    if section.path() != "settings" {
        return Ok(data);
    }
    for (key, fields) in [("models", MODEL), ("mcp", MCP), ("workCredentials", WORK)] {
        for item in data[key]
            .as_array_mut()
            .context("設定を読み直してください。")?
        {
            let variables = item.as_object_mut().and_then(|m| m.remove("variables"));
            retain(item, fields);
            if let Some(rows) = variables.and_then(|v| v.as_array().cloned()) {
                let mut seen = std::collections::HashSet::new();
                let mut keep = Vec::new();
                let mut env = serde_json::Map::new();
                for row in &rows {
                    let name = text(row, "name").trim();
                    ensure!(
                        !name.is_empty() && seen.insert(name),
                        "環境変数名が未入力か重複しています。"
                    );
                    if let Some(value) = row.get("value") {
                        env.insert(name.into(), value.clone());
                    } else {
                        keep.push(name);
                    }
                }
                item["envKeep"] = json!(keep);
                item["env"] = Value::Object(env);
            }
        }
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn a_name_edit_preserves_secrets_by_omission_and_keeps_the_revision() {
        let id = Uuid::new_v4();
        let mut draft = snapshot(json!({
            "revision":8,"instructions":"hello","limits":{"modelRequests":9},
            "models":[{"id":id,"provider":"openai","key":"private","hasKey":true,"status":"ok","oauth":{"access":"private"}}],
            "mcp":[{"id":id,"name":"mcp","env":{"X":"private"},"clientSecret":"private","bearer":"private","oauth":{"tokens":"private"}}],
            "autoModel":{"connectionId":id,"token":"private","rules":[],"fallback":"x","accountId":"a"},
            "workCredentials":[{"id":id,"kind":"ssh","privateKey":"private","publicKey":"public"}]
        })).unwrap();
        assert!(!draft.to_string().contains("private"));
        draft["models"][0]["name"] = json!("new");
        let body = payload(&draft, Section::Models).unwrap();
        assert_eq!(body["revision"], 8);
        assert_eq!(
            body["models"][0],
            json!({"id":id,"provider":"openai","name":"new"})
        );
        assert_eq!(body["mcp"][0]["envKeep"], json!(["X"]));
        assert!(body["workCredentials"][0].get("publicKey").is_none());
        assert_eq!(body["autoModel"]["fallback"], "x");
        draft["models"][0]["key"] = json!("replacement");
        assert_eq!(
            payload(&draft, Section::Models).unwrap()["models"][0]["key"],
            "replacement"
        );
    }
}
