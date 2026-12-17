use agent_launcher::Config;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, time::Duration};
use ureq::http::{Method, Request};
use uuid::Uuid;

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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: Uuid,
    pub title: String,
    pub status: Status,
    pub detail: String,
    pub model_config_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Deserialize)]
pub struct Entry {
    pub messages: Vec<Message>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub role: String,
    pub visible_in_transcript: bool,
    pub content: String,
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
}

#[derive(Deserialize)]
pub struct Progress {
    pub partial: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub conversation: Summary,
    pub transcript: Vec<Entry>,
    pub cursor: Option<String>,
    pub progress: Progress,
    pub model_configured: bool,
    pub pending_inputs: u32,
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
    Models,
    Create(String),
    Message(Value),
    Answer(Value),
    Stop,
    Resume,
    Model(Value),
    Archive(bool),
}

pub enum Reply {
    Snapshot(Vec<Summary>, Option<Box<View>>),
    Models(Models),
    Created(Uuid),
    Changed,
}

struct Credentials {
    cookie: String,
    csrf: String,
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
        body: Option<&Value>,
    ) -> Result<ureq::http::Response<ureq::Body>> {
        let mut req = Request::builder()
            .uri(format!("{}/api/{path}", self.origin))
            .method(method)
            .header("Origin", &self.origin)
            .header("Sec-Fetch-Site", "same-origin")
            .header("Accept", "application/json");
        if let Some(auth) = &self.credentials {
            req = req
                .header("Cookie", format!("agent_session={}", auth.cookie))
                .header("X-CSRF-Token", &auth.csrf);
        }
        let response = if let Some(data) = body {
            self.agent.run(
                req.header("Content-Type", "application/json")
                    .body(serde_json::to_vec(data)?)?,
            )
        } else {
            self.agent.run(req.body(())?)
        }
        .context("Agent との通信に失敗しました。")?;
        ensure!(
            response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|mime| mime
                    .split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .eq_ignore_ascii_case("application/json")),
            "Agent の応答を確認できません。"
        );
        Ok(response)
    }

    fn connect(&mut self) -> Result<()> {
        self.credentials = None;
        let mut response = self.request(Method::GET, "session", None)?;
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

    fn send<T: DeserializeOwned>(
        &mut self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<T> {
        for attempt in 0..=1 {
            if self.credentials.is_none() {
                self.connect()?;
            }
            let mut response = self.request(method.clone(), path, body.as_ref())?;
            let status = response.status();
            let bytes = response
                .body_mut()
                .with_config()
                .limit(if status.is_success() { 16 << 20 } else { 65536 })
                .read_to_vec()
                .context("Agent の応答を読み込めません。")?;
            if status.is_success() {
                return serde_json::from_slice(&bytes)
                    .context("Agent の応答形式を確認してください。");
            }
            let failure = serde_json::from_slice::<Value>(&bytes).unwrap_or_default();
            // Only the pre-handler session rejection guarantees a write was never admitted.
            if status == 401 && failure["code"] == "session_expired" && attempt == 0 {
                self.credentials = None;
                continue;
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

    fn submit<T: DeserializeOwned>(&mut self, path: &str, mut body: Value) -> Result<T> {
        // A fresh manual attempt can follow a lost acknowledgement. Match the
        // server's receipt without retaining another copy of the user's text.
        let digest: [u8; 32] = Sha256::digest(serde_json::to_vec(&body)?).into();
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
            Operation::Refresh => {
                #[derive(Deserialize)]
                struct List {
                    conversations: Vec<Summary>,
                }
                let rows = self.send::<List>(Method::GET, LIST, None)?.conversations;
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
            Operation::Create(title) => {
                #[derive(Deserialize)]
                struct Created {
                    id: Uuid,
                }
                let body = json!({"title":title});
                Ok(Reply::Created(self.submit::<Created>(LIST, body)?.id))
            }
            _ => {
                let id = selected.context("セッションを選択してください。")?;
                let (method, suffix, body) = match op {
                    Operation::Message(input) => (Method::POST, "/messages", input.clone()),
                    Operation::Answer(input) => (Method::POST, "/choices", json!({"choice":input})),
                    Operation::Stop => (Method::POST, "/stop", json!({})),
                    Operation::Resume => (Method::POST, "/resume", json!({})),
                    Operation::Model(input) => (Method::PUT, "/model", input.clone()),
                    Operation::Archive(value) => (Method::PATCH, "", json!({"archived":value})),
                    _ => unreachable!(),
                };
                let path = format!("{LIST}/{id}{suffix}");
                let _: serde::de::IgnoredAny =
                    if method == Method::POST && !matches!(op, Operation::Stop) {
                        self.submit(&path, body)?
                    } else {
                        self.send(method, &path, Some(body))?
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
                assert!(headers.contains("sec-fetch-site: same-origin"));
                if headers.starts_with("post ") {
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
        let create = Operation::Create("plan".into());
        assert!(client.execute(None, &create).is_err());
        client.execute(None, &Operation::Refresh).unwrap();
        assert!(matches!(client.execute(None, &create), Ok(Reply::Created(found)) if found == id));
        client.execute(None, &create).unwrap();
        let sent = task.join().unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(
            sent[0],
            json!({"title":"plan","requestId":sent[0]["requestId"]})
        );
        assert_eq!(sent[0], sent[1]);
        assert_ne!(sent[1]["requestId"], sent[2]["requestId"]);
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
