use super::{
    version::{Mismatch, Versions},
    Catalog, Client,
};
use crate::conversation::reconnect_delay;
use serde::Serialize;
use std::time::Duration;
use tokio::time::{sleep, timeout_at, Instant};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelFailure {
    pub status: Option<u16>,
    pub network: bool,
    // The plugin is not installed on this server.
    pub missing: bool,
    pub versions: Option<Versions>,
    pub detail: String,
    attempts: u32,
    elapsed_ms: u128,
}

impl std::fmt::Display for ModelFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}
impl std::error::Error for ModelFailure {}

impl Client {
    // The vault has already authenticated the user. Only repeat the read-only
    // RPCs, never the unlock, the one-time pairing request or a voice prompt.
    #[cfg(target_os = "android")]
    pub async fn startup_models(&self, accepted: &str) -> Result<Catalog, ModelFailure> {
        self.load_models(accepted, |_| {}).await
    }

    pub async fn load_models(
        &self,
        accepted: &str,
        waiting: impl Fn(Option<Duration>),
    ) -> Result<Catalog, ModelFailure> {
        let start = Instant::now();
        let deadline = start + Duration::from_secs(10);
        let mut attempts = 0;
        loop {
            attempts += 1;
            let request = async {
                self.check_version(accepted).await?;
                self.models().await
            };
            let mut mismatch = None;
            let (status, detail, retry) = match timeout_at(deadline, request).await {
                Ok(Ok(catalog)) => return Ok(catalog),
                Err(_) => (None, "Request timed out".into(), true),
                Ok(Err(error)) => match error.downcast_ref::<reqwest::Error>() {
                    Some(e) if e.is_status() => {
                        let code = e.status().expect("HTTP status error");
                        let retry = code.is_server_error() || matches!(code.as_u16(), 404 | 408);
                        (Some(code.as_u16()), code.to_string(), retry)
                    }
                    Some(e) if e.is_timeout() => (None, "Request timed out".into(), true),
                    Some(e) if e.is_connect() || e.is_request() || e.is_body() => {
                        (None, "Network connection failed".into(), true)
                    }
                    Some(_) => (None, "Invalid server response".into(), false),
                    None => {
                        mismatch = error.downcast_ref::<Mismatch>().cloned();
                        // During a cold start the plugin may only not be loaded yet.
                        let missing = matches!(mismatch, Some(Mismatch::Missing));
                        (None, error.to_string(), missing && attempts < 3)
                    }
                },
            };
            let delay = reconnect_delay(attempts - 1);
            if !retry || attempts == 4 || Instant::now() + delay >= deadline {
                let missing = matches!(mismatch, Some(Mismatch::Missing));
                return Err(ModelFailure {
                    status,
                    network: retry && !missing && status != Some(404),
                    missing,
                    versions: match mismatch {
                        Some(Mismatch::Versions(versions)) => Some(versions),
                        _ => None,
                    },
                    detail,
                    attempts,
                    elapsed_ms: start.elapsed().as_millis(),
                });
            }
            waiting(Some(delay));
            sleep(delay).await;
            waiting(None);
        }
    }
}
