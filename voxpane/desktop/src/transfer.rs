//! Resumable uploads. Content travels in parts named after their hash, so a lost connection
//! costs at most the part on its way. OpenCode's file API stores them, the plugin joins them.
use crate::cache::hex;
use ring::digest::{digest, SHA256};
use std::{
    ops::Range,
    sync::{Mutex, MutexGuard},
    time::Duration,
};

pub const SMALLEST: usize = 16 * 1024;
const LARGEST: usize = 8 * 1024 * 1024;
// How long the next part should take at the speed of the previous one.
const TARGET: Duration = Duration::from_secs(4);

pub struct Content {
    pub bytes: Vec<u8>,
    // Everything that was cut so far, from the start and without gaps.
    parts: Mutex<Vec<Part>>,
}

#[derive(Clone)]
pub struct Part {
    pub range: Range<usize>,
    pub hash: String,
    arrived: bool,
}

impl From<Vec<u8>> for Content {
    fn from(bytes: Vec<u8>) -> Self {
        Self {
            bytes,
            parts: Default::default(),
        }
    }
}

impl Content {
    fn parts(&self) -> MutexGuard<'_, Vec<Part>> {
        self.parts.lock().unwrap()
    }

    // A part is only cut for good once it has arrived. After a failure, a smaller one can follow.
    pub fn next(&self, size: usize) -> Option<Part> {
        let parts = self.parts();
        if let Some(part) = parts.iter().find(|part| !part.arrived) {
            return Some(part.clone());
        }
        let start = parts.last().map_or(0, |part| part.range.end);
        let rest = self.bytes.len() - start;
        // A tiny last part would cost more than it saves.
        let size = if rest <= size + size / 2 { rest } else { size };
        let range = start..start + size;
        (rest > 0).then(|| Part {
            hash: hex(digest(&SHA256, &self.bytes[range.clone()])),
            range,
            arrived: false,
        })
    }

    pub fn arrived(&self, part: &Part) {
        let mut parts = self.parts();
        match parts.iter_mut().find(|p| p.range == part.range) {
            Some(part) => part.arrived = true,
            None => parts.push(Part {
                arrived: true,
                ..part.clone()
            }),
        }
    }

    pub fn missing(&self, hashes: &[String]) {
        for part in self.parts().iter_mut() {
            part.arrived &= !hashes.contains(&part.hash);
        }
    }

    pub fn uploaded(&self) -> usize {
        let parts = self.parts();
        let arrived = parts.iter().filter(|part| part.arrived);
        arrived.map(|part| part.range.len()).sum()
    }

    pub fn hashes(&self) -> Vec<String> {
        self.parts().iter().map(|part| part.hash.clone()).collect()
    }
}

// Starts small, because the connection may have changed since the previous upload.
pub struct Size(usize);

impl Default for Size {
    fn default() -> Self {
        Self(SMALLEST)
    }
}

impl Size {
    pub fn get(&self) -> usize {
        self.0
    }

    pub fn measured(&mut self, bytes: usize, time: Duration) {
        // The delay of the connection hides the speed of a small part.
        if bytes >= SMALLEST {
            let size = bytes as f64 * TARGET.as_secs_f64() / time.as_secs_f64().max(0.001);
            self.0 = (size as usize).clamp(SMALLEST, LARGEST);
        }
    }
}
