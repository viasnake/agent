use agent_launcher::Config;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, time::Duration};
use ureq::http::{Method, Request};
use uuid::Uuid;

pub const MAX_MESSAGE_CHARS: usize = 64_000;

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Idle,
    Running,
    Stopping,
    Interrupted,
}

impl Status {
    pub fn label(self) -> &'static str {
        match self {
            Self::Idle => "待機中",
            Self::Running => "実行中",
            Self::Stopping => "停止処理中",
            Self::Interrupted => "中断",
        }
    }
    pub fn active(self) -> bool {
        matches!(self, Self::Running | Self::Stopping)
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    #[serde(default)]
    pub activity_at: i64,
    pub id: Uuid,
    pub title: String,
    pub status: Status,
    pub detail: String,
    pub skill_notice: Option<String>,
    pub model_config_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Deserialize)]
pub struct Entry {
    pub id: u64,
    pub messages: Vec<Message>,
}

#[derive(Deserialize)]
pub struct Page {
    pub transcript: Vec<Entry>,
    pub cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub role: String,
    pub visible_in_transcript: bool,
    pub content: String,
    #[serde(default)]
    pub images: Vec<MessageImage>,
    #[serde(default)]
    pub tool_calls: Vec<ToolCall>,
    pub tool_call_id: Option<String>,
    pub question: Option<Box<Question>>,
    #[serde(default)]
    pub is_error: bool,
}

#[derive(Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub target: Option<String>,
    pub detail: Option<usize>,
}

#[derive(Clone, Copy, Deserialize, Debug, PartialEq, Eq, Hash)]
pub struct ActivityKey {
    pub entry: u64,
    pub call: usize,
    pub result: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDetail {
    pub session_id: Uuid,
    #[serde(flatten)]
    pub key: ActivityKey,
    pub command: Option<String>,
    pub output: Option<String>,
    pub duration_ms: Option<f64>,
}

#[derive(Deserialize)]
pub struct MessageImage {
    pub url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub current: bool,
    pub revision: u64,
    pub status: String,
    pub summary: String,
    pub question: Option<Question>,
    result_post: Option<u64>,
}

#[derive(Deserialize)]
struct Timeline {
    posts: Vec<Post>,
}

#[derive(Deserialize)]
pub struct Post {
    id: u64,
    pub revision: u64,
    kind: String,
    pub deliverable: Option<String>,
    pub review: Option<Review>,
}

#[derive(Deserialize)]
pub struct Review {
    pub evidence: String,
    pub reason: String,
}

impl Project {
    fn delivery<'a>(&self, timeline: &'a Timeline) -> Option<&'a Post> {
        let id = self.result_post?;
        if self.status != "delivered" {
            return None;
        }
        timeline
            .posts
            .iter()
            .find(|post| post.id == id && post.revision == self.revision && post.kind == "delivery")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub entry_id: u64,
    pub question: String,
    pub context: Option<String>,
    pub options: Vec<String>,
    #[serde(default)]
    pub option_details: Vec<Option<String>>,
    #[serde(default)]
    pub option_info: Vec<Option<OptionInfo>>,
    pub recommendation: Option<Recommendation>,
}

#[derive(Deserialize)]
pub struct OptionInfo {
    pub name: String,
    pub detail: Option<String>,
}

#[derive(Deserialize)]
pub struct Recommendation {
    pub index: usize,
    pub reason: String,
}

#[derive(Deserialize)]
pub struct Progress {
    pub partial: String,
    pub note: Option<String>,
    pub compacting: bool,
    #[serde(default)]
    pub generating: bool,
    #[serde(default)]
    pub tools: Vec<LiveTool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTool {
    pub call_id: String,
    pub name: String,
    pub status: String,
}

#[derive(Deserialize)]
pub struct Command {
    pub state: String,
}

#[derive(Deserialize)]
pub struct Work {
    pub id: Uuid,
    pub status: String,
    pub assignments: Vec<Assignment>,
}

#[derive(Deserialize)]
pub struct Assignment {
    pub path: String,
}

#[derive(Clone, Copy)]
pub enum WorkAction {
    Pause,
    Resume,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
    pub cost: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    pub name: String,
    pub total_tokens: u64,
    pub cost: Option<f64>,
}

#[derive(Deserialize)]
pub struct Usage {
    pub total: UsageTotals,
    pub models: Vec<UsageRow>,
    pub tools: Vec<UsageRow>,
}

#[cfg(test)]
pub fn test_usage(tokens: u64) -> Value {
    json!({
        "total": {"input":tokens,"output":0,"cacheRead":0,"cacheWrite":0,
                  "totalTokens":tokens,"cost":(tokens == 0).then_some(0.)},
        "models":[],"tools":[]
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub setup: Option<Value>,
    pub conversation: Summary,
    pub transcript: Vec<Entry>,
    pub cursor: Option<String>,
    pub progress: Progress,
    pub command: Option<Command>,
    #[serde(default)]
    pub work: Vec<Work>,
    pub usage: Usage,
    pub model_configured: bool,
    pub pending_inputs: Vec<String>,
    pub question: Option<Question>,
    pub project: Option<Project>,
    timeline: Option<Timeline>,
}

impl View {
    pub fn current_work(&self) -> Option<&Project> {
        self.project.as_ref().filter(|p| p.current)
    }

    pub fn delivery(&self) -> Option<&Post> {
        self.project.as_ref()?.delivery(self.timeline.as_ref()?)
    }

    pub fn question(&self) -> Option<&Question> {
        self.question
            .as_ref()
            .or_else(|| self.current_work()?.question.as_ref())
    }
}

#[derive(Deserialize)]
pub struct Connection {
    pub error: Option<String>,
    pub id: String,
    pub name: String,
    pub available: bool,
    pub catalog: Vec<String>,
    pub efforts: HashMap<String, Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Models {
    pub models: Vec<Connection>,
    pub auto_available: bool,
    pub auto_efforts: Vec<String>,
}

pub enum Operation {
    Refresh,
    Files,
    Terminal,
    Editor,
    Preview(String),
    Transfer(super::files::Transfer),
    Older(String),
    Inspect(ActivityKey),
    Configure(super::setup::Section, Option<Value>),
    Setup(super::setup::Request),
    Models,
    Create {
        model: Value,
        instruction: String,
        upload: Option<super::files::Transfer>,
    },
    Work(Uuid, Uuid, WorkAction),
    ConfirmDelete,
    Delete {
        id: Uuid,
        from: Option<Uuid>,
    },
    Message(Value),
    Answer(Value),
    Stop,
    Resume,
    Model(Value),
}

pub enum Reply {
    Files(super::files::Listing),
    Preview(super::files::Preview),
    Downloaded,
    Workspace(Uuid),
    List(Vec<Summary>),
    Snapshot(Vec<Summary>, Option<Box<View>>),
    Older(Page),
    Inspected(ActivityDetail),
    Setup(Value),
    Models(Models),
    Selected(Summary),
    Created(Uuid),
    Deleted(Uuid),
    Changed,
}

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Json,
    Binary,
    Image,
    Events,
}

#[derive(Clone)]
struct Credentials {
    cookie: String,
    csrf: String,
}

#[derive(Debug)]
pub(super) struct ResponseFormat;

impl std::fmt::Display for ResponseFormat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            "Agent の応答形式が一致しません。「仮想マシン」で「通常の更新」をお試しください。",
        )
    }
}

pub struct Client {
    origin: String,
    agent: ureq::Agent,
    credentials: Option<Credentials>,
    unconfirmed: HashMap<String, ([u8; 32], Uuid)>,
}

fn token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Client {
    pub(super) fn origin(&self) -> &str {
        &self.origin
    }

    pub fn new(config: &Config) -> Self {
        Self {
            origin: config.url(),
            agent: ureq::Agent::config_builder()
                .max_redirects(0)
                .proxy(None)
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(25)))
                .build()
                .new_agent(),
            credentials: None,
            unconfirmed: HashMap::new(),
        }
    }

    fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&[u8]>,
        format: Format,
    ) -> Result<ureq::http::Response<ureq::Body>> {
        let mut req = Request::builder()
            .uri(format!("{}/api/{path}", self.origin))
            .method(method)
            .header("Origin", &self.origin)
            .header(
                "Accept",
                match format {
                    Format::Json => "application/json",
                    Format::Binary => "*/*",
                    Format::Image => "image/png,image/jpeg,image/webp",
                    Format::Events => "text/event-stream",
                },
            );
        if let Some(auth) = &self.credentials {
            req = req
                .header("Cookie", format!("agent_session={}", auth.cookie))
                .header("X-CSRF-Token", &auth.csrf);
        }
        let response = if let Some(data) = body {
            self.agent.run(
                req.header(
                    "Content-Type",
                    if format == Format::Binary {
                        "application/octet-stream"
                    } else {
                        "application/json"
                    },
                )
                .body(data)?,
            )
        } else {
            self.agent.run(req.body(())?)
        }
        .context("Agent との通信に失敗しました。")?;
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let valid = if body.is_some() || !response.status().is_success() {
            mime == "application/json"
        } else {
            match format {
                Format::Json => mime == "application/json",
                Format::Binary => mime == "application/octet-stream",
                Format::Events => mime == "text/event-stream",
                Format::Image => matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp"),
            }
        };
        ensure!(valid, "Agent の応答を確認できません。");
        Ok(response)
    }

    pub fn event_client(&self) -> Self {
        Self {
            origin: self.origin.clone(),
            agent: ureq::Agent::config_builder()
                .max_redirects(0)
                .proxy(None)
                .http_status_as_error(false)
                .timeout_connect(Some(Duration::from_secs(4)))
                .timeout_recv_response(Some(Duration::from_secs(15)))
                .timeout_per_read(Some(Duration::from_secs(20)))
                .build()
                .new_agent(),
            credentials: self.credentials.clone(),
            unconfirmed: HashMap::new(),
        }
    }

    pub fn events(&self, id: Uuid) -> Result<impl std::io::BufRead + use<>> {
        ensure!(self.credentials.is_some(), "missing event credentials");
        let response = self.request(
            Method::GET,
            &format!("conversations/{id}/events"),
            None,
            Format::Events,
        )?;
        ensure!(response.status() == 200, "event stream unavailable");
        Ok(std::io::BufReader::new(response.into_body().into_reader()))
    }

    pub fn list(&mut self) -> Result<Vec<Summary>> {
        #[derive(Deserialize)]
        struct List {
            conversations: Vec<Summary>,
        }
        Ok(self
            .send::<List>(Method::GET, "conversations", None)?
            .conversations)
    }

    fn connect(&mut self) -> Result<()> {
        self.credentials = None;
        let mut response = self.request(Method::GET, "session", None, Format::Json)?;
        ensure!(response.status() == 200, "Agent に接続できません。");
        let cookie = response
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|v| {
                v.to_str()
                    .ok()?
                    .split(';')
                    .next()?
                    .strip_prefix("agent_session=")
            })
            .find(|v| token(v))
            .context("セッションを確認できません。")?
            .to_owned();
        #[derive(Deserialize)]
        struct Session {
            csrf: String,
        }
        let session: Session = serde_json::from_slice(
            &response
                .body_mut()
                .with_config()
                .limit(4096)
                .read_to_vec()?,
        )?;
        ensure!(token(&session.csrf), "接続情報が無効です。");
        self.credentials = Some(Credentials {
            cookie,
            csrf: session.csrf,
        });
        Ok(())
    }

    pub(super) fn send<T: DeserializeOwned>(
        &mut self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<T> {
        let data = body.as_ref().map(serde_json::to_vec).transpose()?;
        if method == Method::POST && path.ends_with("/messages") {
            ensure!(
                body.as_ref()
                    .and_then(|b| b["text"].as_str())
                    .is_some_and(|text| (1..=MAX_MESSAGE_CHARS).contains(&text.chars().count())),
                "指示は 1〜64,000 文字で入力してください。"
            );
            ensure!(
                data.as_ref()
                    .is_some_and(|bytes| bytes.len() <= 12 * MAX_MESSAGE_CHARS + 32 * 1024),
                "送信できるサイズを超えています。指示を短くするか、添付を減らしてください。"
            );
        }
        let bytes = self.exchange(method, path, data.as_deref(), false)?;
        match serde_json::from_slice(&bytes) {
            Err(err) if err.is_data() => Err(anyhow::Error::new(err).context(ResponseFormat)),
            result => result.context("Agent の応答を読み取れません。"),
        }
    }

    pub(super) fn exchange(
        &mut self,
        method: Method,
        path: &str,
        data: Option<&[u8]>,
        binary: bool,
    ) -> Result<Vec<u8>> {
        self.exchange_as(
            method,
            path,
            data,
            if binary { Format::Binary } else { Format::Json },
        )
    }

    pub(super) fn image(&mut self, path: &str) -> Result<Vec<u8>> {
        self.exchange_as(Method::GET, path, None, Format::Image)
    }

    fn exchange_as(
        &mut self,
        method: Method,
        path: &str,
        data: Option<&[u8]>,
        format: Format,
    ) -> Result<Vec<u8>> {
        for attempt in 0..=1 {
            if self.credentials.is_none() {
                self.connect()?;
            }
            let mut response = self.request(method.clone(), path, data, format)?;
            let status = response.status();
            let bytes = response
                .body_mut()
                .with_config()
                .limit(if !status.is_success() {
                    65536
                } else {
                    match format {
                        Format::Image => 5_000_000,
                        Format::Binary => 20 << 20,
                        Format::Json => 16 << 20,
                        Format::Events => unreachable!(),
                    }
                })
                .read_to_vec()
                .context("Agent の応答を読み込めません。")?;
            if status.is_success() {
                return Ok(bytes);
            }
            let failure = serde_json::from_slice::<Value>(&bytes).unwrap_or_default();
            // Only the pre-handler session rejection guarantees a write was never admitted.
            if status == 401 && failure["code"] == "session_expired" && attempt == 0 {
                self.credentials = None;
                continue;
            }
            if status == 404 && path.ends_with("/workspace") {
                bail!(
                    "セッションが見つからないか、VM の更新が必要です。「仮想マシン」で通常の更新を実行してください。"
                );
            }
            let message = failure["error"].as_str().unwrap_or("操作に失敗しました。");
            bail!(
                "{}（{}）",
                message.chars().take(200).collect::<String>(),
                status.as_u16()
            );
        }
        unreachable!()
    }

    pub(super) fn terminal_session(&mut self) -> Result<(String, String)> {
        self.connect()?;
        let auth = self
            .credentials
            .take()
            .context("セッションを確認できません。")?;
        Ok((auth.cookie, auth.csrf))
    }

    fn submit<T: DeserializeOwned>(
        &mut self,
        path: &str,
        mut body: Value,
        scope: &[u8],
    ) -> Result<T> {
        // A fresh manual attempt can follow a lost acknowledgement. Match the
        // server's receipt without retaining another copy of the user's text.
        let digest: [u8; 32] = Sha256::new()
            .chain_update(serde_json::to_vec(&body)?)
            .chain_update(scope)
            .finalize()
            .into();
        let id = match self.unconfirmed.get(path) {
            Some((previous, id)) if *previous == digest => *id,
            _ => Uuid::new_v4(),
        };
        body["requestId"] = json!(id);
        self.unconfirmed.insert(path.to_owned(), (digest, id));
        let result = self.send(Method::POST, path, Some(body))?;
        self.unconfirmed.remove(path);
        Ok(result)
    }

    pub fn execute(&mut self, selected: Option<Uuid>, op: &Operation) -> Result<Reply> {
        const LIST: &str = "conversations";
        match op {
            Operation::Editor => {
                #[derive(Deserialize)]
                struct Workspace {
                    id: Uuid,
                }
                let id = selected.context("セッションを選択してください。")?;
                let workspace: Workspace = self.send(
                    Method::POST,
                    &format!("{LIST}/{id}/workspace"),
                    Some(json!({})),
                )?;
                ensure!(workspace.id == id, "セッションが一致しません。");
                Ok(Reply::Workspace(id))
            }
            Operation::Preview(path) => {
                let id = selected.context("セッションを選択してください。")?;
                let bytes = super::files::read(self, &format!("{LIST}/{id}"), path, None)?;
                Ok(Reply::Preview(super::files::Preview::new(path, bytes)))
            }
            Operation::Files | Operation::Transfer(_) => {
                let id = selected.context("セッションを選択してください。")?;
                let path = format!("{LIST}/{id}");
                if let Operation::Transfer(transfer) = op
                    && transfer.execute(self, &path)?
                {
                    return Ok(Reply::Downloaded);
                }
                Ok(Reply::Files(self.send(
                    Method::GET,
                    &format!("{path}/files"),
                    None,
                )?))
            }
            Operation::Configure(..) | Operation::Terminal | Operation::ConfirmDelete => {
                unreachable!("local navigation")
            }
            Operation::Setup(request) => Ok(Reply::Setup(request.execute(self)?)),
            Operation::Inspect(key) => {
                let id = selected.context("セッションを選択してください。")?;
                let mut path =
                    format!("{LIST}/{id}/activity?entry={}&call={}", key.entry, key.call);
                if let Some(result) = key.result {
                    path.push_str(&format!("&result={result}"));
                }
                let detail: ActivityDetail = self.send(Method::GET, &path, None)?;
                ensure!(
                    detail.session_id == id && detail.key == *key,
                    "操作の詳細が一致しません。"
                );
                Ok(Reply::Inspected(detail))
            }
            Operation::Older(cursor) => {
                let id = selected.context("セッションを選択してください。")?;
                ensure!(
                    !cursor.is_empty()
                        && cursor.len() <= 3000
                        && cursor
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')),
                    "履歴の位置が不正です。"
                );
                Ok(Reply::Older(self.send(
                    Method::GET,
                    &format!("{LIST}/{id}?cursor={cursor}"),
                    None,
                )?))
            }
            Operation::Refresh => {
                let rows = self.list()?;
                let view = if let Some(id) = selected.filter(|id| rows.iter().any(|r| r.id == *id))
                {
                    let view: Box<View> = self.send(Method::GET, &format!("{LIST}/{id}"), None)?;
                    ensure!(view.conversation.id == id, "セッションが一致しません。");
                    Some(view)
                } else {
                    None
                };
                Ok(Reply::Snapshot(rows, view))
            }
            Operation::Models => Ok(Reply::Models(self.send(
                Method::GET,
                "model-options",
                None,
            )?)),
            Operation::Model(input) => {
                #[derive(Deserialize)]
                struct Changed {
                    conversation: Summary,
                }
                let id = selected.context("セッションを選択してください。")?;
                let reply: Changed = self.send(
                    Method::PUT,
                    &format!("{LIST}/{id}/model"),
                    Some(input.clone()),
                )?;
                ensure!(reply.conversation.id == id, "セッションが一致しません。");
                Ok(Reply::Selected(reply.conversation))
            }
            Operation::Delete { id, from } => {
                // A sidebar deletion can target a different row from the open conversation.
                ensure!(selected == *from, "削除対象のセッションが変わりました。");
                #[derive(Deserialize)]
                struct Deleted {
                    id: Uuid,
                }
                let deleted: Deleted = self.send(Method::DELETE, &format!("{LIST}/{id}"), None)?;
                ensure!(deleted.id == *id, "セッションが一致しません。");
                Ok(Reply::Deleted(*id))
            }
            Operation::Create {
                model, instruction, ..
            } => {
                #[derive(Deserialize)]
                struct Created {
                    id: Uuid,
                }
                // Creation itself never starts inference or sends a draft. Scope
                // manual retries to the same initial text as well as the model.
                let created: Created = self.submit(LIST, model.clone(), instruction.as_bytes())?;
                Ok(Reply::Created(created.id))
            }
            Operation::Work(session, work, action) => {
                ensure!(selected == Some(*session), "セッションが変わりました。");
                let action = match action {
                    WorkAction::Pause => "pause",
                    WorkAction::Resume => "resume",
                };
                #[derive(Deserialize)]
                struct Controlled {
                    id: Uuid,
                }
                let controlled: Controlled = self.send(
                    Method::POST,
                    &format!("{LIST}/{session}/work/{work}/control"),
                    Some(json!({"action":action})),
                )?;
                ensure!(controlled.id == *work, "並列作業が一致しません。");
                Ok(Reply::Changed)
            }
            _ => {
                let id = selected.context("セッションを選択してください。")?;
                let (suffix, body) = match op {
                    Operation::Message(input) => ("messages", input.clone()),
                    Operation::Answer(input) => ("choices", json!({"choice":input})),
                    Operation::Stop => ("stop", json!({})),
                    Operation::Resume => ("resume", json!({})),
                    _ => unreachable!(),
                };
                let path = format!("{LIST}/{id}/{suffix}");
                let _: serde::de::IgnoredAny = if matches!(op, Operation::Stop) {
                    self.send(Method::POST, &path, Some(body))?
                } else {
                    self.submit(&path, body, &[])?
                };
                Ok(Reply::Changed)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    #[test]
    fn delivery_must_match_the_completed_revision_and_result_post() {
        let mut project: Project = serde_json::from_value(json!({
            "current":true,"revision":2,"status":"delivered","resultPost":5,"summary":"done"
        }))
        .unwrap();
        let timeline: Timeline = serde_json::from_value(json!({"posts":[
            {"id":2,"kind":"delivery","revision":1,"deliverable":"prior"},
            {"id":4,"kind":"review","revision":2},
            {"id":5,"kind":"delivery","revision":2,"deliverable":"current",
             "review":{"reason":"matched","evidence":"checked"}}
        ]}))
        .unwrap();
        let result = project.delivery(&timeline).unwrap();
        assert_eq!(result.deliverable.as_deref(), Some("current"));
        assert_eq!(result.review.as_ref().unwrap().reason, "matched");
        for id in [Some(2), Some(4), Some(6), None] {
            project.result_post = id;
            assert!(project.delivery(&timeline).is_none());
        }
        project.result_post = Some(5);
        project.status = "working".into();
        assert!(project.delivery(&timeline).is_none());
    }

    fn exchange(replies: Vec<(u16, Value)>) -> (Client, thread::JoinHandle<Vec<Value>>) {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap());
        let client=Client::new(&serde_json::from_value(json!({
            "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":server.local_addr().unwrap().port()
        })).unwrap());
        let task = thread::spawn(move || {
            let mut writes = Vec::new();
            for (status, reply) in replies {
                let (socket, _) = server.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(4)))
                    .unwrap();
                let mut reader = BufReader::new(socket);
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    headers.push_str(&line.to_lowercase());
                }
                assert!(headers.contains(&format!("origin: {origin}\r\n")));
                assert!(!headers.contains("sec-fetch-site:"));
                if headers.starts_with("delete ") {
                    assert!(headers.contains(&format!("cookie: agent_session={}", "a".repeat(64))));
                    assert!(headers.contains(&format!("x-csrf-token: {}", "b".repeat(64))));
                    writes.push(json!(headers.lines().next().unwrap()));
                }
                if headers.starts_with("post ") || headers.starts_with("put ") {
                    assert!(headers.contains(&format!("cookie: agent_session={}", "a".repeat(64))));
                    assert!(headers.contains(&format!("x-csrf-token: {}", "b".repeat(64))));
                    let len = headers
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: "))
                        .unwrap()
                        .parse()
                        .unwrap();
                    let mut data = vec![0; len];
                    reader.read_exact(&mut data).unwrap();
                    writes.push(serde_json::from_slice(&data).unwrap());
                }
                let json = reply.to_string();
                write!(reader.get_mut(),"HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Type: application/json\r\nSet-Cookie: agent_session={}; Path=/; HttpOnly; SameSite=Strict\r\nContent-Length: {}\r\n\r\n{json}","a".repeat(64),json.len()).unwrap();
            }
            writes
        });
        (client, task)
    }

    #[test]
    fn files_use_authenticated_binary_requests_and_never_replace_local_files() {
        use crate::files::Transfer;
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client=Client::new(&serde_json::from_value(json!({
            "ID":"0".repeat(32),"Arch":"x86_64","CPUs":4,"MemoryMiB":8192,"Port":server.local_addr().unwrap().port()
        })).unwrap());
        client.credentials = Some(Credentials {
            cookie: "a".repeat(64),
            csrf: "b".repeat(64),
        });
        let id = Uuid::new_v4();
        let task = thread::spawn(move || {
            for step in 0..4 {
                let (socket, _) = server.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(4)))
                    .unwrap();
                let mut reader = BufReader::new(socket);
                let mut headers = String::new();
                loop {
                    let mut line = String::new();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    headers.push_str(&line.to_lowercase());
                }
                assert!(headers.contains(&format!("cookie: agent_session={}", "a".repeat(64))));
                assert!(headers.contains(&format!("x-csrf-token: {}", "b".repeat(64))));
                let (mime, body) = if step == 0 {
                    assert!(
                        headers.starts_with(&format!(
                            "post /api/conversations/{id}/uploads?requestid="
                        ))
                    );
                    assert!(headers.contains("name=a%20b%2ebin"));
                    assert!(headers.contains("content-type: application/octet-stream"));
                    let mut bytes = [0; 3];
                    reader.read_exact(&mut bytes).unwrap();
                    assert_eq!(bytes, [0, 255, 42]);
                    ("application/json", b"{}".as_slice())
                } else {
                    let url =
                        format!("get /api/conversations/{id}/download?path=outputs%2fresult%2ebin");
                    if step == 3 {
                        let digest = Sha256::digest([0, 255, 42]);
                        assert!(headers.starts_with(&format!("{url}&sha256={digest:x} ")));
                        write!(reader.get_mut(), "HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}").unwrap();
                        continue;
                    }
                    assert!(headers.starts_with(&format!("{url} ")));
                    ("application/octet-stream", b"\0\xff*".as_slice())
                };
                write!(reader.get_mut(),"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: {mime}\r\nContent-Length: {}\r\n\r\n",body.len()).unwrap();
                reader.get_mut().write_all(body).unwrap();
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("a b.bin");
        let dest = dir.path().join("result.bin");
        std::fs::write(&src, [0, 255, 42]).unwrap();
        let session = format!("conversations/{id}");
        assert!(
            !Transfer::Upload(src)
                .execute(&mut client, &session)
                .unwrap()
        );
        let download = Transfer::Download("outputs/result.bin".into(), dest.clone(), None);
        assert!(download.execute(&mut client, &session).unwrap());
        assert_eq!(std::fs::read(&dest).unwrap(), [0, 255, 42]);
        std::fs::write(&dest, "edited").unwrap();
        assert!(download.execute(&mut client, &session).is_err());
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "edited");
        let preview = crate::files::Preview::new("outputs/result.bin", vec![0, 255, 42]);
        let changed = dir.path().join("changed.bin");
        let save = Transfer::Download(
            "outputs/result.bin".into(),
            changed.clone(),
            Some(preview.sha256),
        );
        assert!(
            save.execute(&mut client, &session)
                .unwrap_err()
                .to_string()
                .contains("409")
        );
        assert!(!changed.exists());
        task.join().unwrap();
    }

    #[test]
    fn incompatible_session_snapshot_points_to_a_normal_update_without_writing() {
        let id = Uuid::new_v4();
        let conversation = json!({"id":id,"title":"Private session","status":"idle","detail":""});
        let list = json!({"conversations":[conversation]});
        let snapshot = json!({
            "conversation":conversation,"transcript":[],"modelConfigured":false,
            "usage":test_usage(0),
            "progress":{"partial":""},"pendingInputs":0
        });
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (200, list.clone()),
            (200, snapshot),
            (200, list),
            (
                200,
                json!({
                    "conversation":conversation,"transcript":[],"modelConfigured":false,
                    "usage":test_usage(0),
                    "progress":{"partial":"","compacting":false},"pendingInputs":[]
                }),
            ),
        ]);
        let error = client.execute(Some(id), &Operation::Refresh).err().unwrap();
        assert!(error.is::<ResponseFormat>());
        assert!(error.to_string().contains("通常の更新"));
        assert!(!error.to_string().contains("Private session"));
        assert!(matches!(
            client.execute(Some(id), &Operation::Refresh).unwrap(),
            Reply::Snapshot(_, Some(view)) if view.conversation.id == id
        ));
        assert!(task.join().unwrap().is_empty());
    }

    #[test]
    fn deletion_requires_the_confirmed_session_and_authenticates_the_request() {
        let id = Uuid::new_v4();
        let other = Uuid::new_v4();
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (409, json!({"error":"作業中"})),
            (200, json!({"id":id})),
        ]);
        let op = Operation::Delete { id, from: Some(id) };
        assert!(client.execute(Some(other), &op).is_err());
        assert!(client.execute(None, &op).is_err());
        assert!(
            client
                .execute(Some(id), &op)
                .err()
                .unwrap()
                .to_string()
                .contains("作業中")
        );
        assert!(
            matches!(client.execute(Some(id), &op), Ok(Reply::Deleted(target)) if target == id)
        );
        let path = json!(format!("delete /api/conversations/{id} http/1.1"));
        assert_eq!(task.join().unwrap(), [path.clone(), path]);
    }

    #[test]
    fn sidebar_deletion_uses_the_confirmed_id_not_the_open_conversation() {
        let open = Uuid::new_v4();
        let id = Uuid::new_v4();
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (200, json!({"id":open})),
            (200, json!({"id":id})),
        ]);
        let op = Operation::Delete {
            id,
            from: Some(open),
        };
        assert!(client.execute(Some(id), &op).is_err());
        assert!(client.execute(Some(open), &op).is_err());
        assert!(matches!(client.execute(Some(open), &op),Ok(Reply::Deleted(found)) if found==id));
        let request = json!(format!("delete /api/conversations/{id} http/1.1"));
        assert_eq!(task.join().unwrap(), [request.clone(), request]);
    }

    #[test]
    fn the_activity_inspector_only_accepts_the_selected_session_and_result() {
        let id = Uuid::new_v4();
        let receipt = |session, result| json!({"sessionId":session,"entry":6,"call":1,"result":result,"command":"git log -1","output":"example"});
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (200, receipt(Uuid::new_v4(), 7)),
            (200, receipt(id, 8)),
            (200, receipt(id, 7)),
        ]);
        let op = Operation::Inspect(ActivityKey {
            entry: 6,
            call: 1,
            result: Some(7),
        });
        assert!(client.execute(None, &op).is_err());
        assert!(client.execute(Some(id), &op).is_err());
        assert!(client.execute(Some(id), &op).is_err());
        assert!(matches!(
            client.execute(Some(id), &op),
            Ok(Reply::Inspected(_))
        ));
        assert!(task.join().unwrap().is_empty());
    }

    #[test]
    fn work_controls_require_the_selected_session_and_the_matching_receipt() {
        let session = Uuid::new_v4();
        let work = Uuid::new_v4();
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (200, json!({"id":work})),
            (200, json!({"id":Uuid::new_v4()})),
        ]);
        let pause = Operation::Work(session, work, WorkAction::Pause);
        assert!(client.execute(Some(Uuid::new_v4()), &pause).is_err());
        assert!(matches!(
            client.execute(Some(session), &pause),
            Ok(Reply::Changed)
        ));
        let resume = Operation::Work(session, work, WorkAction::Resume);
        assert!(client.execute(Some(session), &resume).is_err());
        assert_eq!(
            task.join().unwrap(),
            [json!({"action":"pause"}), json!({"action":"resume"})]
        );
    }

    #[test]
    fn editor_preparation_is_bound_to_the_selected_session() {
        let id = Uuid::new_v4();
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (200, json!({"id":id})),
            (200, json!({"id":Uuid::new_v4()})),
            (404, json!({})),
        ]);
        assert!(client.execute(None, &Operation::Editor).is_err());
        assert!(
            matches!(client.execute(Some(id),&Operation::Editor),Ok(Reply::Workspace(found)) if id==found)
        );
        assert!(client.execute(Some(id), &Operation::Editor).is_err());
        let error = client.execute(Some(id), &Operation::Editor).err().unwrap();
        assert!(error.to_string().contains("通常の更新"));
        assert_eq!(task.join().unwrap(), [json!({}), json!({}), json!({})]);
    }

    #[test]
    fn model_change_uses_the_confirmed_session_without_refetching_history() {
        let id = Uuid::new_v4();
        let changed = |id: Uuid| {
            (
                200,
                json!({
                    "conversation":{"id":id, "title":"Session","status":"idle","detail":"",
                                    "modelConfigId":"local","model":"one","effort":"high"}
                }),
            )
        };
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            changed(id),
            changed(Uuid::new_v4()),
        ]);
        let body = json!({"modelId":"local","model":"one","effort":"high"});
        let op = Operation::Model(body.clone());
        let Reply::Selected(c) = client.execute(Some(id), &op).unwrap() else {
            panic!()
        };
        assert_eq!(c.id, id);
        assert_eq!(c.effort.as_deref(), Some("high"));
        assert!(client.execute(Some(id), &op).is_err());
        assert_eq!(task.join().unwrap(), [body.clone(), body]);
    }

    #[test]
    fn explicit_session_expiry_reuses_request_id_once() {
        let connect = (200, json!({"csrf":"b".repeat(64)}));
        let (mut client, task) = exchange(vec![
            connect.clone(),
            (401, json!({"code":"session_expired"})),
            connect,
            (202, json!({})),
        ]);
        let op = Operation::Message(json!({"text":"test"}));
        assert!(matches!(
            client.execute(Some(Uuid::nil()), &op),
            Ok(Reply::Changed)
        ));
        let sent = task.join().unwrap();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0], sent[1]);
        assert!(
            serde_json::from_value::<Uuid>(sent[0]["requestId"].clone())
                .unwrap()
                .get_version_num()
                == 4
        );
    }

    #[test]
    fn manual_retry_after_an_unreadable_creation_receipt_is_idempotent() {
        let id = Uuid::new_v4();
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (201, json!({})),
            (200, json!({"conversations":[]})),
            (201, json!({"id":id})),
            (201, json!({"id":Uuid::new_v4()})),
        ]);
        let create = Operation::Create {
            model: json!({}),
            instruction: "plan".into(),
            upload: None,
        };
        assert!(client.execute(None, &create).is_err());
        client.execute(None, &Operation::Refresh).unwrap();
        assert!(matches!(client.execute(None, &create), Ok(Reply::Created(found)) if found == id));
        client.execute(None, &create).unwrap();
        let sent = task.join().unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0], json!({"requestId":sent[0]["requestId"]}));
        assert_eq!(sent[0], sent[1]);
        assert_ne!(sent[1]["requestId"], sent[2]["requestId"]);
    }

    #[test]
    fn message_limits_are_checked_on_the_final_json_before_sending() {
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (202, json!({})),
        ]);
        let id = Some(Uuid::new_v4());
        let message =
            |text: &str, path: &str| Operation::Message(json!({"text":text,"attachments":[path]}));
        let text = "🙂あ\n\"".repeat(16_000);
        assert!(
            client
                .execute(id, &message(&format!("{text}a"), "a"))
                .is_err()
        );
        assert!(
            client
                .execute(id, &message("text", &"x".repeat(810_000)))
                .is_err()
        );
        client
            .execute(id, &message(&text, "attachments/資料.csv"))
            .unwrap();
        let sent = task.join().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["text"], text);
    }

    #[test]
    fn unconfirmed_messages_are_scoped_to_the_session_and_content() {
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (502, json!({})),
            (202, json!({})),
            (502, json!({})),
            (202, json!({})),
        ]);
        let first = Some(Uuid::new_v4());
        let message = Operation::Message(json!({"text":"one"}));
        assert!(client.execute(first, &message).is_err());
        client.execute(Some(Uuid::new_v4()), &message).unwrap();
        assert!(client.execute(first, &message).is_err());
        client
            .execute(first, &Operation::Message(json!({"text":"two"})))
            .unwrap();
        let sent = task.join().unwrap();
        assert_ne!(sent[0]["requestId"], sent[1]["requestId"]);
        assert_eq!(sent[0]["requestId"], sent[2]["requestId"]);
        assert_ne!(sent[2]["requestId"], sent[3]["requestId"]);
    }

    #[test]
    fn an_answer_receipt_is_scoped_to_the_exact_question_and_choice() {
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (502, json!({})),
            (202, json!({})),
            (502, json!({})),
            (502, json!({})),
            (202, json!({})),
        ]);
        let id = Some(Uuid::new_v4());
        let choice = |entry_id| Operation::Answer(json!({"entryId":entry_id,"option":1}));
        assert!(client.execute(id, &choice(7)).is_err());
        client.execute(id, &choice(7)).unwrap();
        assert!(client.execute(id, &choice(8)).is_err());
        assert!(client.execute(id, &choice(9)).is_err());
        client
            .execute(id, &Operation::Answer(json!({"entryId":9,"answer":"Both"})))
            .unwrap();
        let sent = task.join().unwrap();
        assert_eq!(sent[0]["choice"], json!({"entryId":7,"option":1}));
        assert_eq!(sent[4]["choice"], json!({"entryId":9,"answer":"Both"}));
        assert_eq!(sent[0], sent[1]);
        assert_ne!(sent[2]["requestId"], sent[3]["requestId"]);
        assert_ne!(sent[3]["requestId"], sent[4]["requestId"]);
    }

    #[test]
    fn provider_failure_does_not_replay_a_write() {
        let (mut client, task) = exchange(vec![
            (200, json!({"csrf":"b".repeat(64)})),
            (401, json!({"error":"provider failure"})),
        ]);
        let op = Operation::Message(json!({"text":"test"}));
        let error = client.execute(Some(Uuid::nil()), &op).err().unwrap();
        assert!(error.to_string().contains("provider failure"));
        assert_eq!(task.join().unwrap().len(), 1);
    }
}
