//! Disposable artifact bytes. Only server-authorized snapshot paths can reach this cache.
use ring::digest::{self, SHA256};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Seek, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, SystemTime},
};
use tauri::{AppHandle, Manager};
use tempfile::NamedTempFile;

const LIMIT: u64 = 128 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(4 * 3600);

pub fn hex(hash: digest::Digest) -> String {
    hash.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn prefix(profile: &str) -> String {
    format!("{}-", hex(digest::digest(&SHA256, profile.as_bytes())))
}

#[derive(Default)]
struct State {
    profile: Arc<str>,
    // Conservative upper bound, refreshed when space is tight or an entry may expire.
    used: u64,
    next_expiry: Option<SystemTime>,
    // Reserve the entire length before streaming, even for simultaneous downloads.
    pending: HashMap<PathBuf, u64>,
}

struct Store {
    root: PathBuf,
    limit: u64,
    active: AtomicBool,
    state: Mutex<State>,
    transfers: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
}

pub fn setup(app: &AppHandle) {
    if let Ok(dir) = app.path().app_cache_dir() {
        let store = Arc::new(Store::new(dir.join("artifacts"), LIMIT));
        app.manage(store.clone());
        store.clean();
    }
}

pub fn foreground(app: &AppHandle, active: bool) {
    if let Some(store) = app.try_state::<Arc<Store>>() {
        store.active.store(active, Ordering::Relaxed);
        if active {
            store.clean();
        }
    }
}

pub fn connect(app: &AppHandle, profile: &str) -> Option<Cache> {
    Some(app.try_state::<Arc<Store>>()?.scope(profile))
}

pub fn forget(app: &AppHandle, profile: &str) {
    if let Some(store) = app.try_state::<Arc<Store>>() {
        store.forget(profile);
    }
}

impl Store {
    fn new(root: PathBuf, limit: u64) -> Self {
        Self {
            root,
            limit,
            active: AtomicBool::new(true),
            state: Mutex::default(),
            transfers: Mutex::default(),
        }
    }

    fn scope(self: &Arc<Self>, profile: &str) -> Cache {
        // A new connection gets a fresh identity, even when re-opening the same profile.
        let prefix: Arc<str> = prefix(profile).into();
        self.state.lock().unwrap().profile = prefix.clone();
        Cache {
            store: self.clone(),
            prefix,
        }
    }

    fn forget(&self, profile: &str) {
        let prefix = prefix(profile);
        let mut state = self.state.lock().unwrap();
        if *state.profile == prefix {
            state.profile = Arc::default();
        }
        if let Ok(entries) = fs::read_dir(&self.root) {
            for entry in entries.flatten() {
                if entry.file_name().to_string_lossy().starts_with(&prefix) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }

    fn clean(self: &Arc<Self>) {
        if self.state.try_lock().is_ok_and(|state| {
            state
                .next_expiry
                .is_some_and(|expiry| SystemTime::now() < expiry)
        }) {
            return;
        }
        let store = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut state = store.state.lock().unwrap();
            let _ = store.make_room(&mut state, 0);
        });
    }

    // A single budget across all profiles. No timer, database or resident worker.
    fn make_room(&self, state: &mut State, incoming: u64) -> io::Result<bool> {
        let mut total = incoming + state.pending.values().sum::<u64>();
        if total > self.limit || !self.active.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let now = SystemTime::now();
        if state.next_expiry.is_some_and(|expiry| now < expiry)
            && state.used + incoming <= self.limit
        {
            return Ok(true);
        }
        let mut oldest = now;
        let mut files = Vec::new();
        for item in fs::read_dir(&self.root)? {
            if !self.active.load(Ordering::Relaxed) {
                return Ok(false);
            }
            let item = item?;
            let path = item.path();
            if state.pending.contains_key(&path) || !item.file_type()?.is_file() {
                continue;
            }
            let meta = item.metadata()?;
            let modified = meta.modified()?;
            if item.file_name().to_string_lossy().starts_with(".tmp") || !fresh(now, modified) {
                fs::remove_file(path)?;
                continue;
            }
            total = total.saturating_add(meta.len());
            oldest = oldest.min(modified);
            files.push((modified, meta.len(), path));
        }
        if total > self.limit {
            files.sort_unstable();
            for (_, size, path) in files {
                if !self.active.load(Ordering::Relaxed) {
                    return Ok(false);
                }
                fs::remove_file(path)?;
                total -= size;
                if total <= self.limit {
                    break;
                }
            }
        }
        state.used = total - incoming;
        state.next_expiry = oldest.checked_add(TTL);
        Ok(true)
    }
}

fn fresh(now: SystemTime, modified: SystemTime) -> bool {
    now.duration_since(modified).is_ok_and(|age| age < TTL)
}

#[derive(Clone)]
pub struct Cache {
    store: Arc<Store>,
    prefix: Arc<str>,
}

pub enum Entry {
    Hit(File),
    Miss(Pending),
}

impl Cache {
    // Concurrent resources may refer to the same bytes via different snapshot paths.
    pub async fn download(self, hash: String, size: u64) -> Option<Entry> {
        if size > self.store.limit || !self.store.active.load(Ordering::Relaxed) {
            return None;
        }
        let transfer = {
            let mut transfers = self.store.transfers.lock().ok()?;
            transfers.retain(|_, v| v.strong_count() > 0);
            let key = format!("{}{hash}", self.prefix);
            let slot = transfers.entry(key).or_default();
            let lock = slot.upgrade().unwrap_or_default();
            *slot = Arc::downgrade(&lock);
            lock
        };
        let guard = transfer.lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let mut entry = self.entry(&hash, size)?;
            if let Entry::Miss(pending) = &mut entry {
                pending.transfer = Some(guard);
            }
            Some(entry)
        })
        .await
        .ok()
        .flatten()
    }

    fn entry(&self, hash: &str, size: u64) -> Option<Entry> {
        let store = &self.store;
        if size > store.limit
            || !store.active.load(Ordering::Relaxed)
            || hash.len() != 64
            || !hash.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        let dest = store.root.join(format!("{}{hash}", self.prefix));
        let mut state = store.state.lock().ok()?;
        if !Arc::ptr_eq(&self.prefix, &state.profile) || !store.active.load(Ordering::Relaxed) {
            return None;
        }
        if fs::symlink_metadata(&dest).is_ok_and(|m| !m.is_file()) {
            return None;
        }
        if let Ok(mut file) = File::options().read(true).write(true).open(&dest) {
            let meta = file.metadata().ok()?;
            let now = SystemTime::now();
            if meta.len() == size && fresh(now, meta.modified().ok()?) {
                // Verify before writing anything to a possibly non-seekable Android destination.
                drop(state);
                let verified = verify(&mut file, hash).is_ok();
                state = store.state.lock().ok()?;
                if !Arc::ptr_eq(&self.prefix, &state.profile)
                    || !store.active.load(Ordering::Relaxed)
                {
                    return None;
                }
                if verified {
                    file.set_modified(now).ok()?;
                    return Some(Entry::Hit(file));
                }
            }
            drop(file);
            fs::remove_file(&dest).ok()?;
        }
        fs::create_dir_all(&store.root).ok()?;
        if !store.make_room(&mut state, size).ok()? {
            return None;
        }
        let temp = NamedTempFile::new_in(&store.root).ok()?;
        state.pending.insert(temp.path().to_owned(), size);
        state.used += size;
        Some(Entry::Miss(Pending {
            cache: self.clone(),
            dest,
            temp: Some(temp),
            transfer: None,
        }))
    }

    pub fn upload(&self, hash: &str, data: &[u8]) -> io::Result<()> {
        if hex(digest::digest(&SHA256, data)) != hash {
            return Ok(());
        }
        if let Some(Entry::Miss(mut pending)) = self.entry(hash, data.len() as u64) {
            pending.write(data)?;
            pending.commit();
        }
        Ok(())
    }
}

fn verify(file: &mut File, hash: &str) -> io::Result<()> {
    let mut digest = digest::Context::new(&SHA256);
    let mut buf = [0; 32768];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    if hex(digest.finish()) != hash {
        return Err(io::ErrorKind::InvalidData.into());
    }
    file.rewind()
}

// Only commit after length and checksum verification. Cancellation releases the reservation.
pub struct Pending {
    cache: Cache,
    dest: PathBuf,
    temp: Option<NamedTempFile>,
    transfer: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Pending {
    pub fn write(&mut self, data: &[u8]) -> io::Result<()> {
        if !self.cache.store.active.load(Ordering::Relaxed) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        self.temp.as_mut().unwrap().write_all(data)
    }

    pub fn commit(mut self) {
        let mut state = self.cache.store.state.lock().unwrap();
        let temp = self.temp.take().unwrap();
        state.pending.remove(temp.path());
        if Arc::ptr_eq(&self.cache.prefix, &state.profile)
            && self.cache.store.active.load(Ordering::Relaxed)
        {
            let _ = temp.persist(&self.dest);
        }
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(temp) = self.temp.take() {
            let mut state = self.cache.store.state.lock().unwrap();
            if let Some(size) = state.pending.remove(temp.path()) {
                state.used -= size;
            }
            drop(temp);
        }
    }
}
