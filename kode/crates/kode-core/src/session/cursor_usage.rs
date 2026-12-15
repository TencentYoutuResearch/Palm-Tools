use std::collections::{HashMap, HashSet};
use std::fs::{self};
use std::io;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};

use super::backend::{
    event_timestamp_ms, for_each_json_line, parse_cursor_request, UsageBucket, UsageEvent,
};
use crate::model_alias::sanitize_model_name;
use crate::session::usage_scan::{self, LineScan};

pub const HOOK_FILE: &str = "cursor.jsonl";
pub const CLOUD_FILE: &str = "cursor-cloud.jsonl";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CloudUsageEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    #[serde(rename = "timestamp")]
    pub timestamp_ms: i64,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

#[derive(Eq, Hash, PartialEq)]
pub enum CloudEventKey<'a> {
    Id(&'a str),
    Usage(i64, &'a str, Option<&'a str>, u64, u64, u64, u64),
}

impl CloudUsageEvent {
    pub fn key(&self) -> CloudEventKey<'_> {
        match self.event_id.as_deref().filter(|id| !id.is_empty()) {
            Some(id) => CloudEventKey::Id(id),
            None => CloudEventKey::Usage(
                self.timestamp_ms,
                &self.model,
                self.conversation_id.as_deref(),
                self.input_tokens,
                self.output_tokens,
                self.cache_read_tokens,
                self.cache_write_tokens,
            ),
        }
    }

    fn counts(&self) -> [u64; 3] {
        [
            self.input_tokens,
            self.output_tokens,
            self.cache_read_tokens,
        ]
    }

    fn usage_event(&self) -> UsageEvent {
        let input = self
            .input_tokens
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens);
        UsageEvent {
            backend: "cursor".into(),
            model: sanitize_model_name(&self.model),
            timestamp_ms: Some(self.timestamp_ms),
            usage: UsageBucket {
                input,
                output: self.output_tokens,
                cached: self.cache_read_tokens,
                total: input.saturating_add(self.output_tokens),
                requests: 1,
            },
            offset: 0,
            session_id: None,
        }
    }
}

pub fn regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_file())
}

/// The reconciled view of billing rows and hook rows. The usage ledger's
/// line hash covers the billing file; hook rows carry no checkpoint.
pub(crate) fn combined_scan(
    cloud_path: &Path,
    checkpoint: Option<u64>,
    sink: &mut dyn FnMut(UsageEvent),
) -> io::Result<LineScan> {
    let mut rows: Vec<CloudUsageEvent> = Vec::new();
    let scan = usage_scan::feed_lines(usage_scan::open(cloud_path)?, checkpoint, &mut |line, _| {
        if let Ok(row) = serde_json::from_slice::<CloudUsageEvent>(line) {
            rows.push(row);
        }
    })?;
    let mut seen = HashSet::new();
    let cloud: Vec<_> = rows.iter().filter(|row| seen.insert(row.key())).collect();
    let mut events: Vec<_> = cloud.iter().map(|row| row.usage_event()).collect();
    let mut by_conversation = HashMap::<&str, Vec<usize>>::new();
    let mut by_id = HashMap::new();
    for (index, row) in cloud.iter().enumerate() {
        if let Some(id) = row.event_id.as_deref() {
            by_id.insert(id, index);
        }
        if let Some(id) = row.conversation_id.as_deref().filter(|id| !id.is_empty()) {
            by_conversation.entry(id).or_default().push(index);
        }
    }
    for indices in by_conversation.values_mut() {
        indices.sort_by_key(|&index| cloud[index].timestamp_ms);
    }

    let hook_path = cloud_path.with_file_name(HOOK_FILE);
    if !regular_file(&hook_path) {
        for event in events {
            sink(event);
        }
        return Ok(scan);
    }
    let fallback_ms = fs::metadata(&hook_path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .and_then(|time| i64::try_from(time.as_millis()).ok());
    let mut seen_generations = HashSet::new();
    let mut claimed = HashSet::new();
    for_each_json_line(&hook_path, |value| {
        let Some((model, usage, generation)) = parse_cursor_request(value) else {
            return;
        };
        if generation
            .as_ref()
            .is_some_and(|id| !seen_generations.insert(id.clone()))
        {
            return;
        }
        let counts = [usage.input, usage.output, usage.cached];
        let timestamp_ms = event_timestamp_ms(value);
        let exact = generation
            .as_deref()
            .and_then(|id| by_id.get(id))
            .copied()
            .filter(|index| !claimed.contains(index) && cloud[*index].counts() == counts);
        if let Some(index) = exact {
            claimed.insert(index);
            return;
        }
        let candidates = value["conversation_id"]
            .as_str()
            .and_then(|id| by_conversation.get(id));
        if let (Some(at), Some(indices)) = (timestamp_ms, candidates) {
            if let Some(matched) = matching_calls(&cloud, indices, &claimed, at, counts) {
                claimed.extend(matched);
                return;
            }
        }
        events.push(UsageEvent {
            backend: "cursor".into(),
            model,
            timestamp_ms: timestamp_ms.or(fallback_ms),
            usage,
            offset: 0,
            session_id: None,
        });
    });
    for event in events {
        sink(event);
    }
    Ok(scan)
}

fn matching_calls<'a>(
    cloud: &[&CloudUsageEvent],
    indices: &'a [usize],
    claimed: &HashSet<usize>,
    hook_at: i64,
    target: [u64; 3],
) -> Option<&'a [usize]> {
    // The hook can report an entire turn while billing reports its model calls.
    // Only replace a hook when a unique, contiguous group explains all counts.
    let start =
        indices.partition_point(|&ix| cloud[ix].timestamp_ms < hook_at.saturating_sub(120_000));
    let end =
        indices.partition_point(|&ix| cloud[ix].timestamp_ms <= hook_at.saturating_add(15_000));
    let window = &indices[start..end];
    if window.len() > 64 {
        return None;
    }
    let mut found = None;
    for start in 0..window.len() {
        let mut sum = [0u64; 3];
        for (offset, ix) in window[start..].iter().enumerate() {
            if claimed.contains(ix) {
                break;
            }
            for (total, n) in sum.iter_mut().zip(cloud[*ix].counts()) {
                *total = total.saturating_add(n);
            }
            if sum.iter().zip(target).any(|(&sum, target)| sum > target) {
                break;
            }
            if sum == target && found.replace(&window[start..=start + offset]).is_some() {
                return None;
            }
        }
    }
    found
}
