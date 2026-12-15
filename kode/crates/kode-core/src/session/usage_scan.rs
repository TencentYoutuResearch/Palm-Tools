//! Streaming usage reads for the token ledger.
//!
//! Line-delimited usage logs are read through [`feed_lines`]: it splits lines
//! over any `Read` (a plain file or a zstd-decoded Codex rollout), reports each
//! line's end offset and chains a stable hash over whole lines. The ledger in
//! `kode-bridge` stores that hash with the offset, so a later read can tell an
//! appended tail from a rewritten prefix without keeping the old content.

use std::io::{self, Read};

use serde_json::Value;

/// Where a scan stopped and what it read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LineScan {
    /// Bytes consumed.
    pub bytes: u64,
    /// Hash of every complete line, in order.
    pub hash: u64,
    /// Hash of the lines that end exactly at the requested offset, when read.
    pub checkpoint_hash: Option<u64>,
}

pub const READ_CHUNK: usize = 256 * 1024;
const LINE_LENGTH_TAG: u64 = 0x4C49_4E45; // "LINE"

#[inline]
fn mix(hash: u64, word: u64) -> u64 {
    let mut hash = hash ^ word;
    hash ^= hash >> 32;
    hash = hash.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    hash ^= hash >> 29;
    hash = hash.wrapping_mul(0xC2B2_AE3D_27D4_EB4F);
    hash ^ (hash >> 32)
}

/// Line boundaries are part of the hash, so a split change is still a change.
pub(crate) fn line_step(hash: u64, line: &[u8]) -> u64 {
    let mut hash = mix(hash, ((line.len() as u64) << 32) | LINE_LENGTH_TAG);
    for word in line.chunks_exact(8) {
        hash = mix(
            hash,
            u64::from_le_bytes(word.try_into().expect("eight bytes")),
        );
    }
    let tail = &line[line.len() / 8 * 8..];
    let mut last = [0u8; 8];
    last[..tail.len()].copy_from_slice(tail);
    mix(hash, u64::from_le_bytes(last))
}

pub struct LineReader<R: Read> {
    inner: R,
    buf: Vec<u8>,
    start: usize,
    end: usize,
    line: Vec<u8>,
    position: u64,
    hash: u64,
    checkpoint: Option<u64>,
    checkpoint_hash: Option<u64>,
}

impl<R: Read> LineReader<R> {
    pub fn new(inner: R, checkpoint: Option<u64>) -> Self {
        Self {
            inner,
            buf: vec![0; READ_CHUNK],
            start: 0,
            end: 0,
            line: Vec::new(),
            position: 0,
            hash: 0,
            checkpoint: checkpoint.filter(|at| *at > 0),
            checkpoint_hash: None,
        }
    }

    /// Next line including its newline; the final line may lack one.
    pub fn next_line(&mut self) -> io::Result<Option<Vec<u8>>> {
        self.line.clear();
        loop {
            if self.start < self.end {
                let window = &self.buf[self.start..self.end];
                if let Some(newline) = window.iter().position(|byte| *byte == b'\n') {
                    let cut = self.start + newline + 1;
                    self.line.extend_from_slice(&self.buf[self.start..cut]);
                    self.start = cut;
                    return Ok(Some(self.finish_line()));
                }
                self.line.extend_from_slice(window);
                self.start = self.end;
            }
            self.start = 0;
            self.end = 0;
            match self.inner.read(&mut self.buf) {
                Ok(0) => {
                    return Ok(if self.line.is_empty() {
                        None
                    } else {
                        Some(self.finish_line())
                    })
                }
                Ok(read) => self.end = read,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
    }

    pub fn position(&self) -> u64 {
        self.position
    }

    pub fn hash(&self) -> u64 {
        self.hash
    }

    pub fn checkpoint_hash(&self) -> Option<u64> {
        self.checkpoint_hash
    }

    fn finish_line(&mut self) -> Vec<u8> {
        self.position += self.line.len() as u64;
        self.hash = line_step(self.hash, &self.line);
        if self.checkpoint == Some(self.position) {
            self.checkpoint_hash = Some(self.hash);
        }
        std::mem::take(&mut self.line)
    }
}

/// Feed every line (with its newline) to `visit` until EOF. Events already
/// delivered stay valid when an I/O error ends the read early.
pub fn feed_lines(
    reader: impl Read,
    checkpoint: Option<u64>,
    visit: &mut dyn FnMut(&[u8], u64),
) -> io::Result<LineScan> {
    let mut reader = LineReader::new(reader, checkpoint);
    while let Some(line) = reader.next_line()? {
        let offset = reader.position();
        visit(&line, offset);
    }
    Ok(LineScan {
        bytes: reader.position(),
        hash: reader.hash(),
        checkpoint_hash: reader.checkpoint_hash(),
    })
}

/// [`feed_lines`] over JSON lines; oversized or malformed lines are skipped.
pub fn feed_json_lines(
    reader: impl Read,
    checkpoint: Option<u64>,
    visit: &mut dyn FnMut(&Value, u64),
) -> io::Result<LineScan> {
    feed_lines(reader, checkpoint, &mut |line, offset| {
        if line.len() > super::backend::MAX_JSONL_LINE_BYTES {
            return;
        }
        if let Ok(value) = serde_json::from_slice::<Value>(line) {
            visit(&value, offset);
        }
    })
}

/// Decode a zstd stream (a Codex rollout archived as `.jsonl.zst`) in memory
/// bounded by the decoder window, never loading the whole rollout.
pub fn zstd_reader(reader: impl Read) -> io::Result<impl Read> {
    ruzstd::decoding::StreamingDecoder::new(io::BufReader::with_capacity(READ_CHUNK, reader))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error.to_string()))
}

/// Open a usage file for scanning; a `.zst` file decodes as a stream.
pub fn open(path: &std::path::Path) -> io::Result<Box<dyn Read>> {
    let file = std::fs::File::open(path).map(io::BufReader::new)?;
    if path.extension().and_then(|s| s.to_str()) == Some("zst") {
        Ok(Box::new(zstd_reader(file)?))
    } else {
        Ok(Box::new(file))
    }
}
