use crate::profiles::{Profile, Profiles};
use crate::{
    approvals::{self, Sign, Signer},
    client::{startup::ModelFailure, version::Versions, Client},
    state, tray, update, windows,
};
use anyhow::{bail, ensure, Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

pub struct Connections {
    path: PathBuf,
    operation: tokio::sync::Mutex<()>,
    // A pairing link works only once. Keep its result until the connection
    // succeeds, so that the same link can be tried again.
    redeemed: std::sync::Mutex<Option<Redeemed>>,
}

struct Redeemed {
    link: Zeroizing<String>,
    server: String,
    token: Zeroizing<String>,
}

// Keep in-flight work separate from the current session. A failed switch
// must never discard the active connection or its open conversations.
#[derive(Default)]
pub struct Progress {
    pub pending: Option<Attempt>,
    pub retry: Option<Instant>,
    pub last: String,
    pub failure: Option<Failure>,
    pub pairing: Pairing,
    // Kept out of Failure, which is sent to the webview and tray.
    prompt: Option<VersionPrompt>,
}

// A saved connection has already been unlocked when the version check runs.
// Only an explicit "Connect anyway" can continue that one attempt.
struct VersionPrompt {
    profile: String,
    plugin: String,
    server: String,
    token: Zeroizing<String>,
    expires: Instant,
}

impl Progress {
    fn pause(
        &mut self,
        versions: &Versions,
        server: String,
        token: Zeroizing<String>,
    ) -> Option<Instant> {
        let attempt = self.pending.as_ref()?;
        if attempt.settings_closed || attempt.cancel.is_none() || !versions.compatible {
            return None;
        }
        let expires = Instant::now() + Duration::from_secs(60);
        self.prompt = Some(VersionPrompt {
            profile: attempt.id.clone(),
            plugin: versions.plugin.clone()?,
            server,
            token,
            expires,
        });
        Some(expires)
    }

    fn resume(
        &mut self,
        op: &str,
        id: &str,
        accepted: Option<&str>,
    ) -> Option<(String, Zeroizing<String>)> {
        let prompt = self.prompt.take()?;
        (op == "select"
            && prompt.profile == id
            && Some(prompt.plugin.as_str()) == accepted
            && Instant::now() < prompt.expires)
            .then_some((prompt.server, prompt.token))
    }

    pub fn settings_closed(&mut self) {
        self.prompt = None;
        // A connection can finish in the tray, but must not leave a new prompt behind.
        if let Some(attempt) = &mut self.pending {
            attempt.settings_closed = true;
        }
    }

    fn cancel(&mut self) {
        self.prompt = None;
        let tx = self
            .pending
            .as_mut()
            .and_then(|p| p.cancel.take())
            .or_else(|| self.pairing.cancel.take());
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
    }
}

fn pause_for_version(
    app: &AppHandle,
    versions: &Versions,
    server: String,
    token: Zeroizing<String>,
) {
    let Some(expires) = state(app).progress.pause(versions, server, token) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep_until(expires.into()).await;
        // A later attempt may already be waiting for its own confirmation.
        state(&app)
            .progress
            .prompt
            .take_if(|p| p.expires == expires);
    });
}

// The tray only knows saved connections. Settings shows the progress of a new one.
#[derive(Default)]
pub struct Pairing {
    pub failure: Option<Failure>,
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
}

pub struct Attempt {
    pub id: String,
    pub retry: Option<Instant>,
    pub cancel: Option<tokio::sync::oneshot::Sender<()>>,
    settings_closed: bool,
}

#[derive(Serialize)]
pub struct Failure {
    pub id: String,
    pub kind: &'static str,
    pub detail: String,
    pub server: Option<String>,
    pub models: Option<ModelFailure>,
}

impl Failure {
    fn new(id: String, error: &anyhow::Error, server: Option<String>) -> Self {
        let models = error.downcast_ref::<ModelFailure>().cloned();
        let http = error.downcast_ref::<reqwest::Error>();
        let code = models
            .as_ref()
            .and_then(|f| f.status)
            .or_else(|| http.and_then(|e| e.status()).map(|s| s.as_u16()));
        let kind = if matches!(code, Some(401 | 403)) || error.is::<approvals::LoggedOut>() {
            "denied"
        } else if let Some(f) = &models {
            if f.missing {
                "missing"
            } else if f.versions.is_some() {
                "version"
            } else if f.network {
                "offline"
            } else {
                "models"
            }
        } else if http.is_some() {
            "offline"
        } else {
            "locked"
        };
        let detail = if let Some(f) = &models {
            f.detail.clone()
        } else if let Some(e) = http {
            e.status().map_or_else(
                || "Network connection failed".into(),
                |code| code.to_string(),
            )
        } else {
            error.to_string()
        };
        Self {
            id,
            kind,
            detail,
            server,
            models,
        }
    }
}

pub fn cancel(app: &AppHandle) {
    state(app).progress.cancel();
}

fn retrying(app: &AppHandle, delay: Option<std::time::Duration>) {
    let until = delay.map(|d| Instant::now() + d);
    {
        let mut s = state(app);
        let Some(p) = &mut s.progress.pending else {
            return;
        };
        p.retry = until;
    }
    if let Some(until) = until {
        tray::countdown(app, until);
    } else {
        tray::refresh(app);
    }
}

#[derive(Default)]
pub struct Session {
    pub sessions: crate::sessions::Sessions,
    pub id: String,
    pub session_only: bool,
    pub server: Option<String>,
    pub saved: bool,
    pub active: bool,
    // The user's login at Gatepane, while connected.
    pub gate: Option<approvals::Gate>,
    #[cfg(windows)]
    accepted: String,
    #[cfg(windows)]
    token: Option<Zeroizing<String>>,
}

impl Profiles {
    fn store(&self, config: &Connections) -> Result<()> {
        save(
            &config.path.with_file_name("profiles.json"),
            &serde_json::to_vec(self)?,
        )
    }
}

impl Connections {
    fn slot(&self, id: &str) -> Result<PathBuf> {
        if id == "primary" {
            return Ok(self.path.clone());
        }
        let key = uuid::Uuid::parse_str(id)?;
        Ok(self.path.with_file_name(format!("connection-{key}.json")))
    }

    // The link can also be the address of Gatepane, where a security key logs in.
    async fn redeem(&self, link: &str, sign: &Signer) -> Result<(String, Zeroizing<String>)> {
        let link = Zeroizing::new(link.trim().to_owned());
        if let Some(r) = &*self.redeemed.lock().unwrap() {
            if r.link == link {
                return Ok((r.server.clone(), r.token.clone()));
            }
        }
        let (server, token) = approvals::log_in(&link, sign).await?;
        *self.redeemed.lock().unwrap() = Some(Redeemed {
            link,
            server: server.clone(),
            token: token.clone(),
        });
        Ok((server, token))
    }
}

pub fn save_model(app: &AppHandle, model: &str, listening: bool) -> Result<()> {
    let config = app.state::<Connections>();
    let _guard = config
        .operation
        .try_lock()
        .context("Connection setup in progress")?;
    let mut s = state(app);
    if listening {
        ensure!(!s.recording, "Finish recording first");
        ensure!(
            s.catalog
                .models
                .iter()
                .any(|m| m.audio && m.supports(model)),
            "Select an available listening model"
        );
    }
    let mut profiles = s.profiles.clone();
    if profiles.set_model(&s.connection.id, model, listening) {
        profiles.store(&config)?;
        s.profiles = profiles;
    }
    if listening {
        s.listening_model = model.to_owned();
    }
    Ok(())
}

pub fn disconnect(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(_activity) = update::Activity::begin(&app) else {
            return;
        };
        if let Err(e) = connect(&app, "disconnect", &Value::Null).await {
            crate::notice(&app, &e.to_string());
        }
    });
}

pub fn setup(app: &AppHandle) -> Result<bool> {
    let path = app.path().app_config_dir()?.join("connection.json");
    let index = path.with_file_name("profiles.json");
    let mut profiles = Profiles::default();
    if index.try_exists()? {
        profiles = serde_json::from_slice(&fs::read(index)?)?;
    } else if path.try_exists()? {
        profiles.entries.push(Profile {
            id: "primary".into(),
            name: "Remote".into(),
            model: state(app).prefs.model.clone(),
            ..Default::default()
        });
        profiles.selected = "primary".into();
    }
    let first = profiles.entries.is_empty();
    app.manage(Connections {
        path,
        operation: Default::default(),
        redeemed: Default::default(),
    });
    state(app).profiles = profiles;
    tray::refresh(app);
    Ok(first)
}

fn save(path: &std::path::Path, data: &[u8]) -> Result<()> {
    fs::create_dir_all(path.parent().unwrap())?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, data)?;
    fs::rename(temp, path)?;
    Ok(())
}

struct Switch(AppHandle);

impl Switch {
    fn begin(app: &AppHandle) -> Result<Self> {
        let mut s = state(app);
        ensure!(
            s.cards.values().all(|c| c.files.is_empty()),
            "Send or remove attachments before switching"
        );
        ensure!(
            s.cards.values().all(|c| c.outbox.is_empty()),
            "Send or discard recordings before switching"
        );
        ensure!(
            s.activities == 1 && !s.recording && !s.cards.values().any(|c| c.busy),
            "Finish active recordings and requests before switching"
        );
        s.switching = true;
        Ok(Self(app.clone()))
    }
}

impl Drop for Switch {
    fn drop(&mut self) {
        {
            let mut s = state(&self.0);
            s.switching = false;
            s.progress.pending = None;
        }
        tray::refresh(&self.0);
        windows::notify_cards(&self.0);
    }
}

/// Asks for a security key in front of this window.
pub fn signer(app: &AppHandle, label: &str) -> Signer {
    let window = app.get_window(label);
    std::sync::Arc::new(move |wanted: Sign| {
        let window = window.clone();
        Box::pin(async move {
            #[cfg(windows)]
            {
                let hwnd = window.context("Window closed")?.hwnd()?.0 as isize;
                tauri::async_runtime::spawn_blocking(move || {
                    crate::passkey::Windows(hwnd).sign(&wanted)
                })
                .await?
            }
            #[cfg(not(windows))]
            {
                let _ = (window, wanted);
                bail!("Voxpane can’t use security keys on Linux yet. Use the website of Gatepane.")
            }
        })
    })
}

// Everything that waits in Gatepane, for as long as this connection is in use.
fn follow(app: &AppHandle) {
    let Some(gate) = state(app).connection.gate.clone() else {
        return;
    };
    let handle = app.clone();
    let task = tauri::async_runtime::spawn(gate.follow(move |waiting| {
        state(&handle).waiting = waiting;
        windows::notify_cards(&handle);
    }));
    state(app).follower = Some(task);
}

fn unfollow(app: &AppHandle) {
    let mut s = state(app);
    if let Some(task) = s.follower.take() {
        task.abort();
    }
    s.waiting = Default::default();
}

// The passkey dialog needs a visible window that owns it.
#[cfg(windows)]
fn settings_hwnd(app: &AppHandle) -> Result<isize> {
    let window = app
        .get_webview_window("settings")
        .context("Open Settings")?;
    Ok(window.hwnd()?.0 as isize)
}

/// Returns false on cancellation or when the saved passkey could not be used.
pub async fn connect(app: &AppHandle, op: &str, value: &Value) -> Result<bool> {
    let config = app.state::<Connections>();
    let _guard = config
        .operation
        .try_lock()
        .context("Connection setup in progress")?;
    let id = value["id"].as_str().unwrap_or_default();
    let input_name = value["name"].as_str().unwrap_or_default();
    // A profile's previously saved acceptance must never stand in for a click.
    let unlocked = state(app)
        .progress
        .resume(op, id, value["accepted"].as_str());
    let mut profiles = state(app).profiles.clone();
    if op == "sessionOnly" {
        let mut s = state(app);
        ensure!(s.connection.active && !s.connection.saved, "Pair first");
        s.connection.session_only = true;
        return Ok(true);
    }
    if matches!(op, "rename" | "forget") {
        if op == "forget" {
            {
                let s = state(app);
                ensure!(
                    s.connection.id != id || !s.connection.active,
                    "Disconnect first"
                );
            }
            let path = config.slot(id)?;
            profiles.remove(id)?;
            if path.try_exists()? {
                fs::remove_file(path)?;
            }
        } else {
            profiles.rename(id, input_name)?;
        }
        profiles.store(&config)?;
        if op == "forget" {
            crate::cache::forget(app, id);
            {
                let mut s = state(app);
                if s.connection.id == id {
                    s.connection.sessions = Default::default();
                }
            }
            crate::sessions::forget(app, id)?;
        }
        {
            let mut s = state(app);
            s.profiles = profiles;
            if op == "forget" {
                if s.progress.last == id {
                    s.progress.last.clear();
                }
                if s.progress.failure.as_ref().is_some_and(|f| f.id == id) {
                    s.progress.failure = None;
                }
            }
        }
        tray::refresh(app);
        return Ok(true);
    }
    #[cfg(windows)]
    if op == "remember" {
        let hwnd = settings_hwnd(app)?;
        let (id, server, token) = {
            let s = state(app);
            (
                s.connection.id.clone(),
                s.connection.server.clone().context("No connection")?,
                s.connection.token.clone().context("Pair first")?,
            )
        };
        let label = crate::profiles::name(input_name, &server)?;
        let path = config.slot(&id)?;
        let known = profiles.get(&id).is_ok();
        let reuse = known && value["replacePasskey"] != true;
        let previous = reuse.then(|| path.clone());
        let vault = tauri::async_runtime::spawn_blocking(move || {
            crate::vault::Vault::seal(
                &crate::passkey::Windows(hwnd),
                &server,
                &token,
                previous.as_deref(),
            )
        })
        .await?;
        // Only offer a replacement for a failed passkey attempt, never for a write error.
        let vault = match vault {
            Err(error) if reuse => {
                eprintln!("Cannot reuse the saved passkey: {error}");
                return Ok(false);
            }
            other => other?,
        };
        {
            let mut s = state(app);
            ensure!(s.connection.active, "Connection expired");
            // A new link for a saved connection only replaces its credentials.
            if known {
                profiles.rename(&id, &label)?;
            } else {
                profiles.add(Profile {
                    id: id.clone(),
                    name: label,
                    model: s.prefs.model.clone(),
                    listening_model: s.listening_model.clone(),
                    accepted: s.connection.accepted.clone(),
                })?;
            }
            profiles.select(Some(&id))?;
            save(&path, &serde_json::to_vec(&vault)?)?;
            if let Err(e) = profiles.store(&config) {
                if !known {
                    let _ = fs::remove_file(path);
                }
                return Err(e);
            }
            s.profiles = profiles;
            s.connection.saved = true;
            s.connection.token = None;
            s.connection.sessions.enable(app, &id)?;
        }
        tray::refresh(app);
        return Ok(true);
    }
    let _switching = Switch::begin(app)?;
    let target = match op {
        "select" => Some(profiles.get(id)?.clone()),
        // Without an ID, the link adds a new connection.
        "pair" if !id.is_empty() => Some(profiles.get(id)?.clone()),
        "pair" | "disconnect" => None,
        _ => bail!("Unknown connection action"),
    };
    let accepted = value["accepted"]
        .as_str()
        .or(target.as_ref().map(|p| p.accepted.as_str()))
        .unwrap_or_default()
        .to_owned();
    let next = if op == "disconnect" {
        None
    } else {
        let mut origin = None;
        let (tx, mut cancelled) = tokio::sync::oneshot::channel();
        let mut cancel = Some(tx);
        if op == "pair" {
            state(app).progress.pairing = Pairing {
                failure: None,
                cancel: cancel.take(),
            };
        } else {
            let mut s = state(app);
            s.progress.pending = Some(Attempt {
                id: id.into(),
                retry: None,
                cancel: None,
                settings_closed: false,
            });
            s.progress.failure = None;
            s.notice = None;
            drop(s);
            tray::refresh(app);
            windows::notify_cards(app);
        }
        let prepare = async {
            let (server, token) = match (op, unlocked) {
                ("select", Some(login)) => login,
                ("pair", _) => {
                    let link = value["link"].as_str().context("Missing link")?;
                    let sign = signer(app, "settings");
                    tokio::select! {
                        biased;
                        _ = &mut cancelled => return Ok(None),
                        result = config.redeem(link, &sign) => result?,
                    }
                }
                #[cfg(windows)]
                ("select", None) => {
                    let hwnd = settings_hwnd(app)?;
                    let vault = crate::vault::Vault::load(&config.slot(id)?)?;
                    tauri::async_runtime::spawn_blocking(move || {
                        vault.open(&crate::passkey::Windows(hwnd))
                    })
                    .await??
                }
                _ => bail!("Unsupported connection option"),
            };
            origin = Some(server.clone());
            let (opencode, gate) = approvals::open(&token)?;
            let api = Client::authenticated(server.clone(), &opencode)?;
            // Do not cancel a passkey dialog, or a switch after committing the selection.
            if op == "select" {
                if let Some(p) = &mut state(app).progress.pending {
                    p.cancel = cancel.take();
                }
                tray::refresh(app);
            }
            let catalog = match tokio::select! {
                biased;
                _ = &mut cancelled => return Ok(None),
                result = api.load_models(&accepted, |delay| retrying(app, delay)) => result,
            } {
                Ok(catalog) => catalog,
                Err(error) => {
                    if let Some(versions) = error.versions.as_ref().filter(|_| op == "select") {
                        pause_for_version(app, versions, server, token);
                    }
                    return Err(error.into());
                }
            };
            let profile = target
                .as_ref()
                .map(|p| p.id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            let mut sessions =
                crate::sessions::Sessions::load(app, &profile, &token, op != "pair")?;
            if op == "pair" {
                // The saved list can't be read with the new credentials.
                let s = state(app);
                if s.connection.id == profile {
                    sessions.ids = s.connection.sessions.ids.clone();
                }
            }
            Ok(Some((
                (api, catalog),
                Session {
                    id: profile,
                    sessions,
                    session_only: false,
                    server: Some(server),
                    active: true,
                    saved: op != "pair",
                    gate: Some(gate),
                    #[cfg(windows)]
                    accepted: accepted.clone(),
                    #[cfg(windows)]
                    token: (op == "pair").then_some(token),
                },
            )))
        };
        match prepare.await {
            Ok(None) => {
                let mut s = state(app);
                if !s.connection.active && !id.is_empty() {
                    s.progress.last = id.into();
                }
                return Ok(false);
            }
            Ok(next) => next,
            Err(error) => {
                let redeemed = origin.is_some();
                let failure = Failure::new(id.into(), &error, origin);
                let progress = &mut state(app).progress;
                if op == "select" {
                    progress.failure = Some(failure);
                } else if redeemed {
                    progress.pairing.failure = Some(failure);
                }
                return Err(error);
            }
        }
    };
    profiles.select(target.as_ref().map(|p| p.id.as_str()))?;
    if let Some(p) = target.as_ref().filter(|p| p.accepted != accepted) {
        profiles.accept(&p.id, &accepted);
    }
    profiles.store(&config)?;
    *config.redeemed.lock().unwrap() = None;
    let listener = state(app).listener.take();
    if let Some(task) = listener {
        task.abort();
        let _ = task.await;
    }
    unfollow(app);
    let (mut api, session) = next.map_or((None, Session::default()), |(api, s)| (Some(api), s));
    if let Some((api, _)) = &mut api {
        api.cache = crate::cache::connect(app, &session.id);
    } else {
        let old = state(app).connection.id.clone();
        crate::cache::forget(app, &old);
    }
    let labels = {
        let mut s = state(app);
        s.client = None;
        s.progress = Progress {
            last: if op == "disconnect" {
                s.connection.id.clone()
            } else {
                String::new()
            },
            ..Default::default()
        };
        s.catalog = Default::default();
        s.notice = None;
        s.listening_model = target
            .as_ref()
            .map(|p| p.listening_model.clone())
            .unwrap_or_default();
        s.prefs.model = target.map(|p| p.model).unwrap_or_default();
        s.connection = session;
        s.profiles = profiles;
        s.cards.drain().map(|(label, _)| label).collect::<Vec<_>>()
    };
    for label in labels {
        if let Some(w) = windows::get(app, &label) {
            let _ = w.destroy();
        }
    }
    if let Some((api, catalog)) = api {
        follow(app);
        state(app).listener = Some(tauri::async_runtime::spawn(crate::network(
            app.clone(),
            api,
            Some(catalog),
        )));
    }
    Ok(true)
}

pub fn offline(app: &AppHandle) {
    {
        let mut s = state(app);
        s.client = None;
        // A live subscription cannot clear the clock once the stream is gone.
        // Reconnecting reloads the durable conversation and its activity.
        for card in s.cards.values_mut().filter(|c| c.started.is_some()) {
            card.activity(false);
            card.interrupted = true;
        }
    }
    windows::notify_cards(app);
}

pub fn disconnected(app: &AppHandle, error: &anyhow::Error) {
    offline(app);
    unfollow(app);
    let profile = {
        let mut s = state(app);
        s.catalog = Default::default();
        s.connection.active = false;
        s.progress.failure = Some(Failure::new(
            s.connection.id.clone(),
            error,
            s.connection.server.clone(),
        ));
        s.progress.retry = None;
        #[cfg(windows)]
        {
            s.connection.token = None;
        }
        s.connection.id.clone()
    };
    crate::cache::forget(app, &profile);
    tray::refresh(app);
    windows::notify_cards(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attempt() -> Progress {
        Progress {
            pending: Some(Attempt {
                id: "primary".into(),
                retry: None,
                cancel: Some(tokio::sync::oneshot::channel().0),
                settings_closed: false,
            }),
            ..Default::default()
        }
    }

    fn mismatch(progress: &mut Progress, compatible: bool) -> Option<Instant> {
        let versions = Versions {
            app: "0.12.3",
            plugin: Some("0.12.2".into()),
            older: "plugin",
            compatible,
        };
        progress.pause(&versions, "server".into(), Zeroizing::new("token".into()))
    }

    fn paused() -> Progress {
        let mut progress = attempt();
        assert!(mismatch(&mut progress, true).is_some());
        // The switch guard releases the in-flight attempt before the user responds.
        progress.pending = None;
        progress
    }

    #[test]
    fn connect_anyway_reuses_the_unlocked_login_once() {
        let mut progress = paused();
        let resume = |p: &mut Progress| p.resume("select", "primary", Some("0.12.2"));
        let (server, token) = resume(&mut progress).unwrap();
        assert_eq!(server, "server");
        assert_eq!(*token, "token");
        assert!(resume(&mut progress).is_none());
    }

    #[test]
    fn only_the_displayed_version_and_profile_can_resume() {
        for (op, id, accepted) in [
            ("select", "primary", None),
            ("select", "primary", Some("0.12.1")),
            ("select", "other", Some("0.12.2")),
            ("pair", "primary", Some("0.12.2")),
            ("disconnect", "", None),
        ] {
            let mut progress = paused();
            assert!(progress.resume(op, id, accepted).is_none());
            assert!(progress.prompt.is_none());
        }
        let mut progress = paused();
        progress.prompt.as_mut().unwrap().expires = Instant::now();
        assert!(progress
            .resume("select", "primary", Some("0.12.2"))
            .is_none());
    }

    #[test]
    fn cancellation_and_close_also_cover_late_version_responses() {
        for stop in [Progress::cancel, Progress::settings_closed] {
            let mut progress = paused();
            stop(&mut progress);
            assert!(progress.prompt.is_none());
            let mut progress = attempt();
            stop(&mut progress);
            assert!(mismatch(&mut progress, true).is_none());
        }
        assert!(mismatch(&mut attempt(), false).is_none());
    }
}
