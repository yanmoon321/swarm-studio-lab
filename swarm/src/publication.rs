//! The executor owns the filesystem transaction. The daemon grants one
//! publication only after its identity is durable in the run's journal.
use crate::{control::WorkKind, store::Entry, Activity, Assignment, Result, Swarm};
use serde::Deserialize;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

pub(super) const INTENT: &str = "发布意图 · ";

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub(super) fn check_receipts(workers: &[Assignment], receipts: &[Activity]) -> Result<()> {
    let mut writers: BTreeMap<_, _> = workers
        .iter()
        .filter(|w| !w.files.is_empty())
        .map(|w| (w.name.as_str(), &w.files))
        .collect();
    let mut jobs = BTreeSet::new();
    if writers.is_empty() || writers.len() != receipts.len() {
        return Err("发布缺少对应的写入分配或派发回执".into());
    }
    for receipt in receipts {
        match receipt {
            Activity::Receipt {
                id, name, files, ..
            } if !id.trim().is_empty()
                && jobs.insert(id)
                && writers.remove(name.as_str()) == Some(files) => {}
            _ => return Err("发布派发回执重复或与写入分配不符".into()),
        }
    }
    Ok(())
}

// Store::push allows only a terminal event after the intent. A failure
// following it cannot tell us which filesystem writes have already landed.
pub(super) fn pending(rows: &[Entry]) -> Option<&str> {
    let (last, prior) = rows.split_last()?;
    let marker = match &last.activity {
        Activity::Done { .. } => return None,
        Activity::Failed { .. } => &prior.last()?.activity,
        other => other,
    };
    match marker {
        Activity::Work {
            name,
            kind: WorkKind::Review,
            detail,
            file: None,
        } if name == "verifier" => detail.strip_prefix(INTENT).filter(|s| valid_digest(s)),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prepared {
    publication: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Published {
    sealed: bool,
    publication: String,
    status: Option<String>,
}

#[derive(Deserialize)]
struct LegacySeal {
    sealed: bool,
    status: Option<String>,
}

impl Swarm {
    pub(super) fn seal(&mut self) -> Result<()> {
        let (sealed, status) = if self.publish_guard {
            if self.writers.is_empty() || self.recovery.is_some() {
                return Err("只读运行不能申请发布".into());
            }
            self.session.send(&json!({"type":"prepareSeal"}))?;
            let Prepared { publication } = self.read_frame()?;
            if !valid_digest(&publication) {
                return Err("发布摘要无效".into());
            }
            self.review_marker(&format!("{INTENT}{publication}"))?;
            self.session
                .send(&json!({"type":"seal","publication":publication}))?;
            let ack: Published = self.read_frame()?;
            if ack.publication != publication {
                return Err("发布确认与已记录的意图不匹配".into());
            }
            // Manual assignments still need the project's separate review.
            if (self.develop && ack.status.is_none())
                || (!self.develop && ack.status.as_deref() == Some("done"))
            {
                return Err("发布确认状态无效".into());
            }
            (ack.sealed, ack.status)
        } else {
            self.session.send(&json!({"type":"seal"}))?;
            let ack: LegacySeal = self.read_frame()?;
            (ack.sealed, ack.status)
        };
        if !sealed || !matches!(status.as_deref(), None | Some("done" | "review")) {
            return Err("工作区复核未通过".into());
        }
        self.session.record(Activity::Done {
            turns: self.calls.len(),
            status,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_exactly_one_matching_receipt_per_writer() {
        let writers = ["a", "b"].map(|name| Assignment {
            name: name.into(),
            task: "write".into(),
            files: vec![name.into()],
        });
        let receipt = |id: &str, name: &str, file: &str| Activity::Receipt {
            id: id.into(),
            name: name.into(),
            files: vec![file.into()],
            provider: "local".into(),
        };
        let first = receipt("one", "a", "a");
        assert!(check_receipts(&writers, std::slice::from_ref(&first)).is_err());
        for wrong in [
            receipt("two", "a", "a"),
            receipt("one", "b", "b"),
            receipt("two", "b", "b/extra"),
            receipt("two", "reader", "b"),
        ] {
            assert!(check_receipts(&writers, &[first.clone(), wrong]).is_err());
        }
        check_receipts(&writers, &[receipt("two", "b", "b"), first]).unwrap();
    }
}
