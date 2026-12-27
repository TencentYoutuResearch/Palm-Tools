//! Deterministic activity summaries. Transcript text only selects predefined
//! labels, so credentials and source fragments cannot enter the episode.

use kode_relay_protocol::{PaEpisode, PaEpisodePointer, PaEpisodeSource};

pub struct MicroDistiller;

impl MicroDistiller {
    pub fn archive(
        timestamp_ms: i64,
        workspace: String,
        pointer: PaEpisodePointer,
        transcript: &str,
    ) -> Option<PaEpisode> {
        if transcript.trim().is_empty() {
            return None;
        }
        if let Some(episode) = Self::distill(
            timestamp_ms, workspace.clone(), PaEpisodeSource::Session, pointer.clone(), transcript,
        ) {
            return Some(episode);
        }
        Some(PaEpisode {
            id: serde_json::to_string(&(
                &pointer.device_id, &pointer.session_id, pointer.seq_range,
            )).ok()?,
            timestamp_ms,
            workspace,
            source: PaEpisodeSource::Session,
            summary: "PA conversation archived".into(),
            decisions: Vec::new(),
            signals: Vec::new(),
            open_loops: Vec::new(),
            pointer,
        })
    }

    pub fn distill(
        timestamp_ms: i64,
        workspace: String,
        source: PaEpisodeSource,
        pointer: PaEpisodePointer,
        transcript: &str,
    ) -> Option<PaEpisode> {
        let mut finished = false;
        let mut verified = false;
        let mut corrected = false;
        let mut pending = false;
        let mut fenced_code = false;

        for line in transcript.lines() {
            let line = line.trim();
            if line.starts_with("```") || line.starts_with("~~~") {
                fenced_code = !fenced_code;
                continue;
            }
            if fenced_code || line.len() > 512 || line.is_empty() {
                continue;
            }
            let line = line.to_lowercase();
            finished |= line.contains("implemented") || line.contains("已完成");
            verified |= line.contains("tests passed") || line.contains("测试通过");
            corrected |= line.contains("please fix") || line.contains("请修正");
            pending |= line.contains("still pending") || line.contains("待处理");
        }

        if !(finished || verified || corrected || pending) {
            return None;
        }

        Some(PaEpisode {
            id: serde_json::to_string(&(
                &pointer.device_id,
                &pointer.session_id,
                pointer.seq_range,
            ))
            .ok()?,
            timestamp_ms,
            workspace,
            source,
            summary: "Session activity recorded".into(),
            decisions: [
                (finished, "Reported completing implementation"),
                (verified, "Reported passing tests"),
            ]
            .into_iter()
            .filter(|(present, _)| *present)
            .map(|(_, label)| label.into())
            .collect(),
            signals: corrected
                .then(|| "Correction requested".into())
                .into_iter()
                .collect(),
            open_loops: pending
                .then(|| "Follow-up pending".into())
                .into_iter()
                .collect(),
            pointer,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn distill(text: &str) -> Option<PaEpisode> {
        MicroDistiller::distill(
            42,
            "demo".into(),
            PaEpisodeSource::Session,
            PaEpisodePointer {
                device_id: "device".into(),
                session_id: "session".into(),
                seq_range: [10, 12],
            },
            text,
        )
    }

    #[test]
    fn emits_only_labels_and_keeps_deterministic_pointer() {
        let text =
            "Implemented with token=sk-example-secret. Tests passed. Please fix. Still pending.";
        let episode = distill(text).unwrap();
        let json = serde_json::to_string(&episode).unwrap();
        assert!(!json.contains("sk-example-secret"));
        assert_eq!(episode.decisions.len(), 2);
        assert_eq!(episode.signals.len(), 1);
        assert_eq!(episode.open_loops.len(), 1);
        assert_eq!(episode.pointer.seq_range, [10, 12]);
        assert_eq!(Some(episode), distill(text));
    }

    #[test]
    fn ignores_markers_inside_fenced_code() {
        assert!(distill("```rust\n// tests passed\n```").is_none());
    }
}
