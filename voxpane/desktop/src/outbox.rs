//! Recordings on their way to OpenCode. Desktop and Android share this queue.
//! A recording leaves it only when it was delivered or the user discards it.
use crate::client::{Client, Upload, VoiceReply};
use crate::conversation::reconnect_delay;
use crate::transfer::Content;
use anyhow::{Context, Result};
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard},
};

pub struct Recording {
    // OpenCode accepts each message ID once, so sending again cannot duplicate a prompt.
    pub id: String,
    pub ogg: Content,
    // Transcribes the recording for models without audio input.
    pub listener: String,
    pub files: Arc<Vec<Upload>>,
    // A model to select before delivery.
    pub model: Option<String>,
    // The single question this recording answers, fixed across retries.
    pub reply: Option<VoiceReply>,
}

impl Recording {
    pub fn new(ogg: Vec<u8>, listener: String, files: Arc<Vec<Upload>>) -> Self {
        Self {
            id: format!("msg_{}", uuid::Uuid::new_v4()),
            ogg: ogg.into(),
            listener,
            files,
            model: None,
            reply: None,
        }
    }

    pub fn contents(&self) -> impl Iterator<Item = &Content> {
        std::iter::once(&self.ogg).chain(self.files.iter().map(|file| &*file.content))
    }

    fn uploaded(&self) -> usize {
        self.contents().map(Content::uploaded).sum()
    }
}

pub enum Event {
    Attachments(u64),
    // The upload moved, stopped or finished.
    Changed,
    Created,
    Delivered(Option<String>),
    Failed,
}

pub trait Host: Send + Sync + 'static {
    fn client(&self) -> Option<Client>;
    // Never called while the outbox is locked.
    fn event(&self, event: Event);
}

#[derive(Debug)]
struct Offline;
impl std::fmt::Display for Offline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("No connection")
    }
}
impl std::error::Error for Offline {}

#[derive(Debug)]
pub struct Stalled;
impl std::fmt::Display for Stalled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The connection stalled")
    }
}
impl std::error::Error for Stalled {}

pub fn online(host: &dyn Host) -> Result<Client> {
    host.client().context(Offline)
}

#[derive(Serialize)]
pub struct Status {
    // From 0 to 1, which means that OpenCode has the recording.
    pub progress: f64,
    pub waiting: usize,
    pub error: Option<String>,
}

struct Pending {
    recording: Arc<Recording>,
    // Only an explicit retry can release this recording, even if it is behind another.
    error: Option<String>,
}

#[derive(Default)]
struct Queue {
    session: Option<String>,
    // For creating the session with its first recording.
    model: String,
    items: VecDeque<Pending>,
    progress: f64,
    // Part of an answer to a question. The question itself keeps the recording.
    answer: Option<Arc<Recording>>,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    // Changes made by a task that was stopped are ignored.
    run: u64,
    delivered: u64,
}

impl Queue {
    fn error(&self) -> Option<&String> {
        self.items.front()?.error.as_ref()
    }
}

#[derive(Clone, Default)]
pub struct Outbox(Arc<Mutex<Queue>>);

impl Outbox {
    pub fn new(session: Option<String>, model: String) -> Self {
        Self(Arc::new(Mutex::new(Queue {
            session,
            model,
            ..Default::default()
        })))
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.0.lock().unwrap()
    }

    pub fn session(&self) -> Option<String> {
        self.lock().session.clone()
    }

    pub fn set_model(&self, model: &str) {
        self.lock().model = model.into();
    }

    pub fn is_empty(&self) -> bool {
        let q = self.lock();
        q.items.is_empty() && q.answer.is_none()
    }

    #[cfg(not(target_os = "android"))]
    pub fn failed(&self) -> bool {
        self.lock().error().is_some()
    }

    #[cfg(not(target_os = "android"))]
    pub fn sending(&self) -> bool {
        self.lock().task.is_some()
    }

    // A conversation read before the latest delivery does not know about it yet.
    pub fn delivered(&self) -> u64 {
        self.lock().delivered
    }

    pub fn status(&self) -> Option<Status> {
        let q = self.lock();
        if q.answer.is_none() && q.items.is_empty() {
            return None;
        }
        Some(Status {
            progress: q.progress,
            waiting: q.items.len().saturating_sub(1),
            error: q.error().cloned(),
        })
    }

    pub fn push(&self, recording: Recording, host: Arc<dyn Host>) {
        self.lock().items.push_back(Pending {
            recording: Arc::new(recording),
            error: None,
        });
        self.start(host.clone());
        host.event(Event::Changed);
    }

    // Keep a recording until the user decides whether to send it.
    pub fn hold(&self, recording: impl Into<Arc<Recording>>, reason: &str) {
        self.lock().items.push_back(Pending {
            recording: recording.into(),
            error: Some(reason.into()),
        });
    }

    pub fn retry(&self, host: Arc<dyn Host>) {
        if let Some(item) = self.lock().items.front_mut() {
            item.error = None;
        }
        self.start(host.clone());
        host.event(Event::Changed);
    }

    pub fn discard(&self, host: Arc<dyn Host>) {
        {
            let mut q = self.lock();
            if q.error().is_none() {
                return;
            }
            q.items.pop_front();
            q.progress = 0.;
        }
        self.start(host.clone());
        host.event(Event::Changed);
    }

    pub fn stop(&self) {
        let mut q = self.lock();
        if let Some(task) = q.task.take() {
            task.abort();
            q.run += 1;
            if let Some(item) = q.items.front_mut() {
                item.error.get_or_insert_with(|| "Stopped".into());
            }
        }
    }

    pub fn clear(&self) {
        self.stop();
        self.lock().items.clear();
    }

    fn start(&self, host: Arc<dyn Host>) {
        let mut q = self.lock();
        if q.task.is_some() || q.items.is_empty() || q.error().is_some() {
            return;
        }
        q.run += 1;
        q.task = Some(tauri::async_runtime::spawn(
            self.clone().send_all(q.run, host),
        ));
    }

    async fn send_all(self, run: u64, host: Arc<dyn Host>) {
        loop {
            let item = {
                let mut q = self.lock();
                if q.run != run {
                    return;
                }
                q.progress = 0.;
                let Some(item) = q.items.front() else {
                    q.task = None;
                    return;
                };
                if item.error.is_some() {
                    q.task = None;
                    drop(q);
                    host.event(Event::Failed);
                    return;
                }
                item.recording.clone()
            };
            let mut attempt = 0;
            let mut uploaded = item.uploaded();
            let result = loop {
                let result = self.deliver(&*host, &item).await;
                // On a poor connection, every part that arrived is worth another try.
                if item.uploaded() > uploaded {
                    attempt = 0;
                }
                uploaded = item.uploaded();
                match result {
                    Err(e) if attempt < 3 && unreachable(&e) => {
                        tokio::time::sleep(reconnect_delay(attempt)).await;
                        attempt += 1;
                    }
                    result => break result,
                }
            };
            if result.is_ok() {
                self.progress(&*host)(1.);
            }
            let event = {
                let mut q = self.lock();
                if q.run != run {
                    return;
                }
                if let Err(e) = result {
                    q.items.front_mut().unwrap().error = Some(describe(&e));
                    q.task = None;
                    Event::Failed
                } else {
                    q.items.pop_front();
                    q.progress = 0.;
                    q.delivered += 1;
                    Event::Delivered(item.reply.as_ref().map(|reply| reply.id.clone()))
                }
            };
            let failed = matches!(event, Event::Failed);
            host.event(event);
            if failed {
                return;
            }
        }
    }

    async fn deliver(&self, host: &dyn Host, item: &Recording) -> Result<()> {
        let api = online(host)?;
        let (session, model) = {
            let q = self.lock();
            (q.session.clone(), q.model.clone())
        };
        let session = match session {
            Some(id) => id,
            None => {
                let id = api.create(&model).await?;
                self.lock().session = Some(id.clone());
                host.event(Event::Created);
                id
            }
        };
        if let Some(model) = &item.model {
            api.set_model(&session, model).await?;
        }
        api.send(&session, item, None, &self.progress(host)).await?;
        if let Some(reply) = &item.reply {
            api.reply(&session, &reply.id, &reply.answer).await?;
        }
        Ok(())
    }

    fn progress<'a>(&'a self, host: &'a dyn Host) -> impl Fn(f64) + Sync + 'a {
        move |progress| {
            self.lock().progress = progress;
            host.event(Event::Changed);
        }
    }

    // Show a recording that answers one part of a question while it is sent.
    pub async fn answer(
        &self,
        host: &dyn Host,
        session: &str,
        item: &Arc<Recording>,
        question: Option<&str>,
    ) -> Result<()> {
        struct Shown<'a>(&'a Outbox);
        impl Drop for Shown<'_> {
            fn drop(&mut self) {
                self.0.lock().answer = None;
            }
        }
        let api = online(host)?;
        {
            let mut q = self.lock();
            q.answer = Some(item.clone());
            q.progress = 0.;
        }
        let shown = Shown(self);
        let progress = self.progress(host);
        let result = api.send(session, item, question, &progress).await;
        if result.is_ok() {
            progress(1.);
        }
        drop(shown);
        host.event(Event::Changed);
        result
    }
}

fn http(error: &anyhow::Error) -> Option<&reqwest::Error> {
    error.chain().find_map(|e| e.downcast_ref())
}

fn unreachable(error: &anyhow::Error) -> bool {
    match http(error) {
        Some(e) => e.status().is_none_or(|s| matches!(s.as_u16(), 502..=504)),
        None => error.is::<Offline>() || error.is::<Stalled>(),
    }
}

// HTTP errors name the full URL, which says nothing to the user.
pub fn describe(error: &anyhow::Error) -> String {
    match http(error) {
        Some(e) => match e.status() {
            Some(status) => format!("OpenCode error {}", status.as_u16()),
            None => Offline.to_string(),
        },
        None => format!("{error:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recording::{encode, Quality};
    use serde_json::{json, Value};
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::{TcpListener, TcpStream},
        sync::mpsc,
        time::Duration,
    };

    struct Screen {
        api: Client,
        outbox: Outbox,
        events: Mutex<mpsc::Sender<&'static str>>,
        progress: Mutex<Vec<f64>>,
    }

    impl Host for Screen {
        fn client(&self) -> Option<Client> {
            Some(self.api.clone())
        }
        fn event(&self, event: Event) {
            let name = match event {
                Event::Attachments(_) => "attachments",
                Event::Changed => {
                    let progress = self.outbox.status().map_or(0., |s| s.progress);
                    return self.progress.lock().unwrap().push(progress);
                }
                Event::Created => "created",
                Event::Delivered(None) => "delivered",
                Event::Delivered(Some(_)) => "answered",
                Event::Failed => "failed",
            };
            self.events.lock().unwrap().send(name).unwrap();
        }
    }

    fn raw_request(socket: &TcpStream) -> (String, Vec<u8>) {
        let mut reader = BufReader::new(socket);
        let mut lines = reader.by_ref().lines().map(Result::unwrap);
        let path = lines.next().unwrap();
        let length = lines
            .by_ref()
            .take_while(|line| !line.is_empty())
            .filter_map(|line| {
                line.to_lowercase()
                    .strip_prefix("content-length: ")?
                    .parse()
                    .ok()
            })
            .last();
        let mut body = vec![0; length.unwrap_or(0)];
        reader.read_exact(&mut body).unwrap();
        (path, body)
    }

    // Stores uploaded parts on the way to the next other request.
    fn accept(listener: &TcpListener) -> (TcpStream, String, Value) {
        loop {
            let (socket, _) = listener.accept().unwrap();
            let (path, body) = raw_request(&socket);
            if !path.starts_with("POST /api/experimental/fs/write?path=") {
                return (
                    socket,
                    path,
                    serde_json::from_slice(&body).unwrap_or_default(),
                );
            }
            respond(socket, 200, "{}");
        }
    }

    fn respond(mut socket: TcpStream, status: u16, body: &str) {
        let length = body.len();
        write!(
            socket,
            "HTTP/1.1 {status} X\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}"
        )
        .unwrap();
    }

    fn recording_id(listener: &TcpListener) -> (TcpStream, Value) {
        let (socket, path, body) = accept(listener);
        assert_eq!(path, "POST /api/rpc/voxpane/voice_send HTTP/1.1");
        let input = &body["input"];
        assert_eq!(input["sessionId"], "ses_a");
        assert_eq!(input["files"], json!([]));
        assert!(!input["ogg"].as_array().unwrap().is_empty());
        (socket, input["id"].clone())
    }

    const ACCEPTED: &str = r#"{"output":{"messageId":"msg_a","attachments":[]}}"#;

    #[test]
    fn recordings_arrive_once_and_in_order_or_stay_with_the_user() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = format!("http://{}", listener.local_addr().unwrap());
        let (prompts, received) = mpsc::channel();
        std::thread::spawn(move || {
            for n in 0..6 {
                let (socket, id) = recording_id(&listener);
                prompts.send(id).unwrap();
                match n {
                    // The server has the recording, but its response is lost.
                    0 => drop(socket),
                    2 => respond(socket, 500, "{}"),
                    _ => respond(socket, 200, ACCEPTED),
                }
            }
        });
        let (events, seen) = mpsc::channel();
        let outbox = Outbox::new(Some("ses_a".into()), String::new());
        let host = Arc::new(Screen {
            api: Client::authenticated(server, "test", true).unwrap(),
            outbox: outbox.clone(),
            events: Mutex::new(events),
            progress: Default::default(),
        });
        let recording = |seconds: usize| {
            let take = encode(&vec![500; 16000 * seconds], 16000, Quality::Medium)
                .unwrap()
                .unwrap();
            Recording::new(take, String::new(), Default::default())
        };
        let next = || seen.recv_timeout(Duration::from_secs(20)).unwrap();
        let id = || received.recv_timeout(Duration::from_secs(20)).unwrap();

        // Twenty minutes, far beyond the previous limits.
        let first = recording(1200);
        let expected = json!(first.id);
        outbox.push(first, host.clone());
        assert_eq!(next(), "delivered");
        assert_eq!((id(), id()), (expected.clone(), expected));
        let progress = std::mem::take(&mut *host.progress.lock().unwrap());
        assert_eq!(progress.last(), Some(&1.));
        assert!(progress.iter().all(|p| (0. ..=1.).contains(p)));
        assert!(outbox.is_empty() && outbox.status().is_none());

        // A failure keeps this recording and everything behind it.
        let (second, third) = (recording(1), recording(1));
        let ids = (json!(second.id), json!(third.id));
        outbox.push(second, host.clone());
        assert_eq!(next(), "failed");
        outbox.push(third, host.clone());
        let status = outbox.status().unwrap();
        assert_eq!(status.waiting, 1);
        assert!(status.error.unwrap().contains("500"));
        assert_eq!(id(), ids.0);
        outbox.retry(host.clone());
        assert_eq!((next(), next()), ("delivered", "delivered"));
        assert_eq!((id(), id()), ids);

        // Discarding is up to the user and affects one recording.
        outbox.hold(recording(1), "Interrupted");
        let last = recording(1);
        let expected = json!(last.id);
        outbox.push(last, host.clone());
        assert!(outbox.failed() && received.try_recv().is_err());
        outbox.discard(host);
        assert_eq!(next(), "delivered");
        assert_eq!(id(), expected);
        assert_eq!(outbox.delivered(), 4);
    }
}
