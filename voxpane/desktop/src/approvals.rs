//! What the user has to approve: requests that Gatepane holds back, and what OpenCode asks before some actions.
//! Voxpane shows both like questions. Gatepane is asked directly, so the AI can't change what the user sees or signs.

use crate::client::{redeem, Client, Question};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{future::BoxFuture, StreamExt};
use reqwest::{Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use zeroize::Zeroizing;

// Longer requests are only complete on the website.
const MAX_TEXT: usize = 100_000;

/// What a security key has to sign. The answer has `id`, `client_data`, `auth_data` and `signature`.
#[derive(Clone, Serialize)]
pub struct Sign {
    pub rp_id: String,
    pub origin: String,
    pub challenge: String,
    // Without any, the key offers the ones it has.
    pub keys: Vec<String>,
    pub pin: bool,
    pub reason: String,
}

pub type Signer = Arc<dyn Fn(Sign) -> BoxFuture<'static, Result<Value>> + Send + Sync>;

/// The user's login at Gatepane.
#[derive(Clone)]
pub struct Gate {
    http: reqwest::Client,
    url: String,
    token: Arc<Zeroizing<String>>,
}

/// What a connection keeps secret. Without Gatepane, it's only the token for OpenCode, like in older versions.
#[derive(Serialize, Deserialize)]
struct Secret {
    opencode: String,
    url: String,
    gatepane: String,
}

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .https_only(!cfg!(test))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(60))
        .tcp_keepalive(Duration::from_secs(30))
        .build()?)
}

/// The token for OpenCode, and the login at Gatepane if there is one.
pub fn open(secret: &str) -> Result<(Zeroizing<String>, Option<Gate>)> {
    if !secret.starts_with('{') {
        return Ok((Zeroizing::new(secret.to_owned()), None));
    }
    let Secret {
        opencode,
        url,
        gatepane,
    } = serde_json::from_str(secret).context("Log in again")?;
    let gate = Gate {
        http: http()?,
        url,
        token: Arc::new(Zeroizing::new(gatepane)),
    };
    Ok((Zeroizing::new(opencode), Some(gate)))
}

/// The website of Gatepane, if this is its address and not a pairing link.
pub fn address(text: &str) -> Option<String> {
    let text = text.trim();
    let url = Url::parse(text)
        .ok()
        .filter(Url::has_host)
        .or_else(|| Url::parse(&format!("https://{text}")).ok())?;
    let plain = url.username().is_empty()
        && url.password().is_none()
        && !url.path().starts_with("/auth/connect/");
    let secure = url.scheme() == "https" || cfg!(test);
    (plain && secure && url.has_host()).then(|| url.origin().ascii_serialization())
}

async fn read(response: reqwest::Response) -> Result<(StatusCode, Value)> {
    let status = response.status();
    Ok((status, response.json().await.unwrap_or_default()))
}

fn refused(status: StatusCode, answer: &Value) -> anyhow::Error {
    match answer["message"].as_str() {
        Some(message) => anyhow::anyhow!("{message}"),
        None => anyhow::anyhow!("Gatepane answered with {status}"),
    }
}

/// Logs in with a security key and connects the devbox. Gives its address and the secret to keep.
pub async fn log_in(url: &str, sign: &Signer) -> Result<(String, Zeroizing<String>)> {
    let http = http()?;
    let post = |path: &str, body: Value| http.post(format!("{url}{path}")).json(&body).send();
    let host = url.split("://").last().unwrap_or(url);
    let unreachable = |_| anyhow::anyhow!("Can’t reach {host}");
    let (status, start) = read(
        post("/api/login/start", json!({}))
            .await
            .map_err(unreachable)?,
    )
    .await?;
    ensure!(
        status.is_success() && start["challenge"].is_string(),
        "This isn’t the address of Gatepane"
    );
    let mut signed = sign(Sign {
        rp_id: text(&start["rp_id"]),
        origin: url.to_owned(),
        challenge: text(&start["challenge"]),
        keys: vec![],
        pin: true,
        reason: "Log in".into(),
    })
    .await?;
    signed["app"] = json!(true);
    let (status, login) = read(post("/api/login", signed).await.map_err(unreachable)?).await?;
    ensure!(status.is_success(), refused(status, &login));
    let gatepane = Zeroizing::new(text(&login["token"]));
    ensure!(!gatepane.is_empty(), "Gatepane didn’t log you in");
    let gate = Gate {
        http: http.clone(),
        url: url.to_owned(),
        token: Arc::new(gatepane.clone()),
    };
    if login["management"] == true {
        let _ = gate
            .send(Method::POST, "/api/manage/logout", "{}", None)
            .await;
        bail!("This is the key for the management. Choose your own account.");
    }
    let (status, code) = gate.send(Method::POST, "/api/connect", "{}", None).await?;
    ensure!(status.is_success(), refused(status, &code));
    let link = format!(
        "{}/auth/connect/{}",
        text(&code["url"]),
        text(&code["code"])
    );
    let (server, opencode) = redeem(&link).await?;
    let secret = Secret {
        opencode: opencode.to_string(),
        url: url.to_owned(),
        gatepane: gatepane.to_string(),
    };
    Ok((server, Zeroizing::new(serde_json::to_string(&secret)?)))
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

#[derive(Clone)]
struct Item {
    // The conversation that asked, if it's known.
    session: Option<String>,
    question: Question,
}

/// Everything in Gatepane that waits for this user.
#[derive(Clone, Default)]
pub struct Waiting {
    url: String,
    items: Vec<Item>,
    // The login has ended. Only the user can change that.
    expired: bool,
}

impl Waiting {
    /// What to show in this conversation.
    #[cfg(not(target_os = "android"))]
    pub fn question(&self, session: Option<&str>) -> Option<&Question> {
        let session = session?;
        let own = |item: &&Item| item.session.as_deref() == Some(session);
        self.items.iter().find(own).map(|item| &item.question)
    }

    #[cfg(target_os = "android")]
    pub fn find(&self, id: &Value) -> Option<&Question> {
        let mut questions = self.items.iter().map(|item| &item.question);
        questions.find(|question| *id == question.id)
    }

    /// The app on Android keeps the open conversations in its page.
    #[cfg(target_os = "android")]
    pub fn all(&self) -> Value {
        let item = |item: &Item| json!({"session":item.session,"question":item.question});
        let items: Vec<_> = self.items.iter().map(item).collect();
        json!({"items":items,"expired":self.expired})
    }

    /// What isn't for any open conversation, as a line that leads to the website.
    #[cfg(not(target_os = "android"))]
    pub fn elsewhere(&self, open: impl Fn(&str) -> bool) -> Value {
        let shown = |item: &&Item| !item.session.as_deref().is_some_and(&open);
        let count = self.items.iter().filter(shown).count();
        if count == 0 && !self.expired {
            return Value::Null;
        }
        json!({"count":count,"expired":self.expired})
    }

    #[cfg(not(target_os = "android"))]
    pub fn is_empty(&self) -> bool {
        self.items.is_empty() && !self.expired
    }

    /// A page of Gatepane's website, by default the first one.
    pub fn page(&self, link: Option<&str>) -> Result<String> {
        ensure!(!self.url.is_empty(), "Not connected to Gatepane");
        let link = link.map_or_else(|| self.url.clone(), Into::into);
        let own = link.strip_prefix(&self.url);
        ensure!(
            own.is_some_and(|path| path.is_empty() || path.starts_with('/')),
            "This isn’t a page of Gatepane"
        );
        Ok(link)
    }
}

impl Gate {
    fn waiting(&self) -> Waiting {
        Waiting {
            url: self.url.clone(),
            ..Default::default()
        }
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: &str,
        signature: Option<String>,
    ) -> Result<(StatusCode, Value)> {
        let mut request = self
            .http
            .request(method.clone(), format!("{}{path}", self.url))
            .bearer_auth(self.token.as_str())
            .timeout(Duration::from_secs(30));
        if method != Method::GET {
            request = request
                .header("Content-Type", "application/json")
                .body(body.to_owned());
        }
        if let Some(signature) = signature {
            request = request.header("Gatepane-Confirmation", signature);
        }
        let response = request
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("Can’t reach Gatepane"))?;
        read(response).await
    }

    async fn item(&self, id: &str) -> Result<Option<Item>> {
        let path = format!("/api/requests/{id}");
        let (status, entry) = self.send(Method::GET, &path, "", None).await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        ensure!(status.is_success(), refused(status, &entry));
        if entry["state"] != "waiting" {
            return Ok(None);
        }
        Ok(Some(Item {
            session: entry["session"].as_str().map(Into::into),
            question: Question::approval(id, view(&entry)),
        }))
    }

    /// Reports everything that waits, whenever it changes. Ends only with the login.
    pub async fn follow(self, changed: impl Fn(Waiting)) {
        let mut waiting = self.waiting();
        let mut failures = 0;
        loop {
            if let Err(e) = self.listen(&mut waiting, &mut failures, &changed).await {
                if e.is::<LoggedOut>() {
                    waiting.items.clear();
                    waiting.expired = true;
                    changed(waiting);
                    return;
                }
            }
            tokio::time::sleep(crate::conversation::reconnect_delay(failures)).await;
            failures += 1;
        }
    }

    async fn listen(
        &self,
        waiting: &mut Waiting,
        failures: &mut u32,
        changed: &impl Fn(Waiting),
    ) -> Result<()> {
        let response = self
            .http
            .get(format!("{}/api/events", self.url))
            .bearer_auth(self.token.as_str())
            .send()
            .await?;
        if response.status() == StatusCode::UNAUTHORIZED {
            return Err(LoggedOut.into());
        }
        let mut stream = response.error_for_status()?.bytes_stream();
        // The events only tell what is new from now on.
        let path = "/api/requests?state=waiting";
        let (status, list) = self.send(Method::GET, path, "", None).await?;
        ensure!(status.is_success(), refused(status, &list));
        *failures = 0;
        let mut items = vec![];
        for entry in list["requests"].as_array().into_iter().flatten() {
            items.extend(self.item(&text(&entry["id"])).await?);
        }
        waiting.items = items;
        changed(waiting.clone());
        let mut buffer = vec![];
        while let Some(part) = stream.next().await {
            buffer.extend_from_slice(&part?);
            while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = buffer.drain(..=end).collect();
                let Some(data) = line.strip_prefix(b"data: ") else {
                    continue;
                };
                let entry: Value = serde_json::from_slice(data)?;
                let id = text(&entry["id"]);
                let next = if entry["state"] == "waiting" {
                    self.item(&id).await?
                } else {
                    None
                };
                let known = waiting.items.iter().position(|i| i.question.id == id);
                match (known, next) {
                    (Some(at), Some(item)) => waiting.items[at] = item,
                    (Some(at), None) => drop(waiting.items.remove(at)),
                    (None, Some(item)) => waiting.items.push(item),
                    (None, None) => continue,
                }
                changed(waiting.clone());
            }
        }
        Ok(())
    }

    async fn decide(&self, question: &Question, reply: &Value, sign: &Signer) -> Result<()> {
        let approve = reply["decision"] == "approve";
        let verb = if approve { "approve" } else { "deny" };
        let path = format!("/api/requests/{}/{verb}", question.id);
        let body = match reply["for"].as_str() {
            Some(span) if approve => json!({ "for": span }),
            _ => json!({}),
        }
        .to_string();
        let (mut status, mut answer) = self.send(Method::POST, &path, &body, None).await?;
        if answer["error"] == "confirmation_needed" {
            let keys = answer["keys"].as_array().into_iter().flatten();
            let signed = sign(Sign {
                rp_id: text(&answer["rp_id"]),
                origin: self.url.clone(),
                challenge: text(&answer["challenge"]),
                keys: keys.map(text).collect(),
                pin: answer["pin"] == true,
                reason: question.title().unwrap_or("Approve").to_owned(),
            })
            .await?;
            let signature = URL_SAFE_NO_PAD.encode(signed.to_string());
            (status, answer) = self
                .send(Method::POST, &path, &body, Some(signature))
                .await?;
        }
        // Somebody was faster, for example on the website.
        if status == StatusCode::CONFLICT || status == StatusCode::NOT_FOUND {
            return Ok(());
        }
        ensure!(status.is_success(), refused(status, &answer));
        Ok(())
    }
}

#[derive(Debug)]
struct LoggedOut;
impl std::fmt::Display for LoggedOut {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("Log in to Gatepane again")
    }
}
impl std::error::Error for LoggedOut {}

/// What the dialog shows of an entry in Gatepane.
fn view(entry: &Value) -> Value {
    let mut out = json!({
        "from":entry["service_title"],"title":entry["summary"],"note":entry["note"],
        "details":entry["details"],"strict":entry["strict"],"text":""
    });
    if let Some(secret) = entry["secret"].as_object() {
        out["secret"] = json!({"fields":secret["fields"],"asked":secret["asked"]});
        return out;
    }
    let request = &entry["request"];
    let body = &request["body"];
    let mut parts = vec![format!(
        "{} {}",
        text(&request["method"]),
        text(&request["url"])
    )];
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let (files, fields) = (list(&body["files"]), list(&body["fields"]));
    parts.extend(
        fields
            .iter()
            .map(|f| format!("{}: {}", text(&f[0]), text(&f[1]))),
    );
    parts.extend(files.iter().map(|f| {
        let (name, kind) = (text(&f["name"]), text(&f["content_type"]));
        format!("File {name} ({kind}, {} bytes)", f["size"])
    }));
    let mut whole = files.is_empty();
    if files.is_empty() && fields.is_empty() && !body.is_null() {
        match body["text"].as_str() {
            Some(text) if text.len() <= MAX_TEXT => out["body"] = json!(text),
            _ => {
                whole = false;
                let kind = text(&body["content_type"]);
                parts.push(format!("{} bytes {kind}", body["size"]));
            }
        }
    }
    out["text"] = json!(parts.join("\n"));
    // The website shows or downloads the rest.
    if !whole {
        out["link"] = entry["url"].clone();
    }
    out
}

/// Sends the user's decision to whoever asked.
pub async fn settle(
    question: &Question,
    reply: &Value,
    api: &Client,
    gate: Option<&Gate>,
    sign: &Signer,
) -> Result<()> {
    let answer = &reply["answer"];
    ensure!(
        matches!(answer["decision"].as_str(), Some("approve" | "deny")),
        "Approve or deny this"
    );
    if let Some(session) = question.permission() {
        return api
            .permit(session, &question.id, answer["decision"] == "approve")
            .await;
    }
    let gate = gate.context("Log in to Gatepane again")?;
    gate.decide(question, answer, sign).await
}
