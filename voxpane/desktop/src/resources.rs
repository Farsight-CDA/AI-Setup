use crate::{
    client::{Client, Snapshot},
    response,
};
use anyhow::{ensure, Context, Result};
use tauri::{http::Response, AppHandle, Url, Wry};
#[cfg(target_os = "android")]
use uuid::Uuid;

pub fn pdf(file: &str) -> bool {
    file.rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("pdf"))
}

#[cfg(target_os = "android")]
pub fn answer_id(scope: Uuid, session: &str, message: &str) -> Result<String> {
    ensure!(
        response::id(session, "ses_") && response::id(message, "msg_"),
        "Invalid answer ID"
    );
    // One URL segment so the Android document can restrict its CSP to this answer.
    Ok(format!("{scope}.{session}.{message}"))
}

pub fn document_url(id: &str, file: &str) -> Result<Url> {
    ensure!(
        response::path(file) && (file.ends_with(".html") || pdf(file)),
        "Invalid page path"
    );
    let file = if pdf(file) { "viewer.html" } else { file };
    let origin = if cfg!(target_os = "android") {
        "https://answer.localhost"
    } else if cfg!(windows) {
        "http://answer.localhost"
    } else {
        "answer://localhost"
    };
    Ok(Url::parse(&format!("{origin}/{id}/{file}"))?)
}

// A PDF gets an exclusive namespace. Never answer requests for scripts, styles
// or fonts from the artifact snapshot, even if a filename matches a viewer asset.
fn pdf_asset<'a>(id: &str, path: &'a str) -> Result<&'a str> {
    let name = path.strip_prefix(&format!("/{id}/")).context("Wrong PDF")?;
    ensure!(response::path(name), "Invalid PDF resource");
    ensure!(
        matches!(
            name,
            "viewer.html"
                | "document.pdf"
                | "viewer.js"
                | "viewer.css"
                | "worker.js"
                | "renderer.js"
        ) || matches!(
            name.split_once('/'),
            Some(("cmaps" | "standard_fonts" | "wasm" | "iccs", _))
        ),
        "Unknown PDF resource"
    );
    Ok(name)
}

pub async fn serve_pdf(
    app: &AppHandle,
    api: &Client,
    snapshot: &Snapshot,
    id: &str,
    file: &str,
    path: &str,
) -> Result<Response<Vec<u8>>> {
    let name = pdf_asset(id, path)?;
    let (kind, bytes) = match name {
        "viewer.html" => (
            "text/html; charset=utf-8",
            include_bytes!("../frontend/pdf.html").to_vec(),
        ),
        "document.pdf" => ("application/pdf", api.file(snapshot, file).await?),
        _ => {
            let asset = app
                .asset_resolver()
                .get(format!("dist/pdf/{name}"))
                // Tauri falls back to the shell's index.html for missing files.
                .filter(|asset| asset.csp_header.is_none())
                .context("Missing PDF asset")?;
            let kind = match name {
                "viewer.js" => "application/javascript",
                "viewer.css" => "text/css",
                _ => "application/octet-stream",
            };
            (kind, asset.bytes)
        }
    };
    let origin = if cfg!(target_os = "android") {
        "https://answer.localhost"
    } else {
        "'self'"
    };
    let policy = format!(
        "default-src 'none'; script-src {origin} 'wasm-unsafe-eval'; worker-src blob:; \
         connect-src {origin}; style-src {origin} 'unsafe-inline'; img-src data: blob:; \
          font-src {origin} data: blob:; base-uri 'none'; form-action 'none'"
    );
    let builder = Response::builder()
        .header("Content-Type", kind)
        .header("Content-Security-Policy", policy)
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff");
    // The sandboxed Android frame has an opaque origin.
    #[cfg(target_os = "android")]
    let builder = builder.header("Access-Control-Allow-Origin", "null");
    Ok(builder.body(bytes)?)
}

fn resolve<'a>(id: &str, path: &'a str) -> Result<(&'a str, &'static str)> {
    let file = path
        .strip_prefix(&format!("/{id}/"))
        .context("Wrong document")?;
    ensure!(response::path(file), "Invalid resource path");
    let kind = match file
        .rsplit_once('.')
        .context("Missing extension")?
        .1
        .to_ascii_lowercase()
        .as_str()
    {
        "css" => "text/css",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "weba" => "audio/webm",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => anyhow::bail!("Unsupported resource"),
    };
    Ok((file, kind))
}

pub async fn serve(
    api: &Client,
    snapshot: &Snapshot,
    id: &str,
    path: &str,
) -> Result<Response<Vec<u8>>> {
    let (file, kind) = resolve(id, path)?;
    let data = api.file(snapshot, file).await?;
    let policy = if cfg!(target_os = "android") && kind.starts_with("image/") {
        "private, max-age=300, immutable"
    } else {
        "no-store"
    };
    let builder = Response::builder()
        .header("Content-Type", kind)
        .header("Cache-Control", policy)
        .header("X-Content-Type-Options", "nosniff")
        .header(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'",
        );
    // Android srcdoc inherits the app origin. Fonts and media fetches require CORS.
    #[cfg(target_os = "android")]
    let builder = builder.header("Access-Control-Allow-Origin", "https://tauri.localhost");
    Ok(builder.body(data)?)
}

pub fn register(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    #[cfg(not(target_os = "android"))]
    use crate::content::resource;
    #[cfg(target_os = "android")]
    use crate::resource;
    builder.register_asynchronous_uri_scheme_protocol("answer", |ctx, req, responder| {
        let request = resource(
            ctx.app_handle().clone(),
            ctx.webview_label().to_owned(),
            req.uri().path().to_owned(),
        );
        tauri::async_runtime::spawn(async move {
            responder.respond(
                request
                    .await
                    .unwrap_or_else(|_| Response::builder().status(404).body(vec![]).unwrap()),
            );
        });
    })
}
