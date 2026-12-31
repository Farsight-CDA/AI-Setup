//! The app and the plugin share one version number. Compare them before anything else.
use super::{Client, Request};
use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::{json, Value};

pub const APP: &str = env!("VOXPANE_VERSION");
// Not only the latest one, because the devbox can have a beta.
pub const RELEASES: &str = "https://github.com/Farsight-CDA/AI-Setup/releases";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Versions {
    pub app: &'static str,
    // Early plugins can't tell their version.
    pub plugin: Option<String>,
    pub older: &'static str,
    // Only the patch version or the beta differs. The user may connect anyway.
    pub compatible: bool,
}

#[derive(Clone, Debug)]
pub enum Mismatch {
    Missing,
    Versions(Versions),
}

impl std::fmt::Display for Mismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Missing => "Not a devbox",
            Self::Versions(v) if v.older == "app" => "Update Voxpane",
            Self::Versions(_) => "Update the devbox",
        })
    }
}
impl std::error::Error for Mismatch {}

/// Like `0.12.3`, or `0.12.3-beta.1`, which comes before it.
fn parse(version: &str) -> Option<[u64; 4]> {
    let (version, beta) = match version.split_once("-beta.") {
        Some((version, beta)) => (version, beta.parse().ok()?),
        None => (version, u64::MAX),
    };
    let mut parts = version.split('.').map(|p| p.parse().ok());
    let parsed = [parts.next()??, parts.next()??, parts.next()??, beta];
    parts.next().is_none().then_some(parsed)
}

// Before 1.0 a minor version can break the interface, so it counts like a major one.
fn compare(app: &'static str, plugin: Option<String>) -> Option<Versions> {
    let (ours, theirs) = (parse(app), plugin.as_deref().and_then(parse));
    if theirs.is_some() && ours == theirs {
        return None;
    }
    Some(Versions {
        app,
        older: if theirs > ours { "app" } else { "plugin" },
        compatible: matches!((ours, theirs), (Some(a), Some(b)) if a[..2] == b[..2]),
        plugin,
    })
}

impl Client {
    /// `accepted` is the plugin version that the user connected to anyway.
    pub(super) async fn check_version(&self, accepted: &str) -> Result<()> {
        let response = self
            .post("/api/rpc/voxpane/version")
            .json(&Request { input: json!({}) })
            .send()
            .await?;
        let plugin = if response.status() == reqwest::StatusCode::BAD_REQUEST {
            let status = response.error_for_status_ref().unwrap_err();
            let error = response.json::<Value>().await.unwrap_or_default();
            match error["type"].as_str() {
                Some("rpc.unavailable") => return Err(Mismatch::Missing.into()),
                Some("rpc.method_not_found") => None,
                _ => return Err(status.into()),
            }
        } else {
            let result = response.error_for_status()?.json::<Value>().await?;
            let version = result["output"]["version"].as_str();
            Some(version.context("Invalid server response")?.to_owned())
        };
        match compare(APP, plugin) {
            Some(v) if !(v.compatible && v.plugin.as_deref() == Some(accepted)) => {
                Err(Mismatch::Versions(v).into())
            }
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_patch_difference_can_be_accepted() {
        let check =
            |plugin: &str| compare("0.12.3", Some(plugin.into())).map(|v| (v.older, v.compatible));
        assert_eq!(check("0.12.3"), None);
        assert_eq!(check("0.12.10"), Some(("app", true)));
        assert_eq!(check("0.12.0"), Some(("plugin", true)));
        assert_eq!(check("0.13.0"), Some(("app", false)));
        assert_eq!(check("0.9.9"), Some(("plugin", false)));
        assert_eq!(check("1.12.3"), Some(("app", false)));
        assert_eq!(check("next"), Some(("plugin", false)));
        assert_eq!(check("0.12.3-beta.2"), Some(("plugin", true)));
        assert_eq!(check("0.12.4-beta.1"), Some(("app", true)));
        assert_eq!(check("0.13.0-beta.1"), Some(("app", false)));
        let beta = |plugin: &str| compare("0.12.3-beta.2", Some(plugin.into())).map(|v| v.older);
        assert_eq!(beta("0.12.3-beta.2"), None);
        assert_eq!(beta("0.12.3-beta.10"), Some("app"));
        assert_eq!(beta("0.12.3"), Some("app"));
        assert_eq!(beta("0.12.2"), Some("plugin"));
        let unknown = compare("0.12.3", None).unwrap();
        assert_eq!((unknown.older, unknown.compatible), ("plugin", false));
    }
}
