//! Drive the scheduler with a deterministic mix of web controls and adapter
//! frames. Only the loopback event sink and temporary journal use real I/O.
use super::*;
use crate::control::{Action, Command};
use std::io::BufRead;

struct JournalDir(std::path::PathBuf);
impl Drop for JournalDir {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("events.jsonl"));
        let _ = fs::remove_dir(&self.0);
    }
}

fn run(prepare: bool, budget: usize, script: Vec<Value>) -> (Result<()>, Vec<Value>) {
    run_with_work_bytes(prepare, budget, script, 0)
}

fn run_with_work_bytes(
    prepare: bool,
    budget: usize,
    script: Vec<Value>,
    bytes: usize,
) -> (Result<()>, Vec<Value>) {
    let dir = JournalDir(std::env::temp_dir().join(Uuid::new_v4().to_string()));
    fs::create_dir(&dir.0).unwrap();
    let store = Store::open(&dir.0).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let socket = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let reader = BufReader::new(listener.accept().unwrap().0);
    socket
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let id = Uuid::new_v4().to_string();
    let (tx, input) = std::sync::mpsc::channel();
    let route = json!({"provider":"local","limit":3});
    let plan = json!({
        "workers":[{"name":"a","task":"first","files":["a"]},
                   {"name":"b","task":"second","files":["b"]}],
        "constraints":["check both"]
    });
    let mut allocation = json!({"routes":{"a":route,"b":route},"receipts":[]});
    if prepare {
        allocation["prepareReview"] = json!(true);
    }
    let mut answers = Vec::new();
    for frame in [json!({"id":0,"output":plan.to_string()}), allocation]
        .into_iter()
        .chain(script)
    {
        let input = if frame.get("action").is_some() {
            let (send, recv) = tokio::sync::oneshot::channel();
            answers.push(recv);
            Input::Control(
                Command {
                    id: Uuid::new_v4().to_string(),
                    action: serde_json::from_value(frame["action"].clone()).unwrap(),
                    target: frame["target"].as_str().unwrap().into(),
                    value: "next-model".into(),
                    reply_to: None,
                },
                send,
            )
        } else {
            Input::Frame(Ok(frame))
        };
        tx.send(input).unwrap();
    }
    drop(tx);
    let mut swarm = Swarm {
        session: Session {
            seq: 0,
            socket,
            id: id.clone(),
            store,
        },
        input,
        routes: serde_json::from_value(json!({"coordinator":route,"verifier":route})).unwrap(),
        budget,
        parallel: 3,
        develop: true,
        planning_writes: false,
        board_cursor: true,
        preparing_review: None,
        recovery: None,
        applied: Default::default(),
        recent: Default::default(),
        extra: Default::default(),
        work_budget: crate::WorkBudget {
            bytes,
            ..Default::default()
        },
        writers: Default::default(),
        board: vec![],
        calls: vec![],
    };
    swarm
        .session
        .record(Activity::Start {
            id,
            project: "test".into(),
            workspace: "local".into(),
            model: None,
            effort: None,
        })
        .unwrap();
    let result = swarm.run(
        serde_json::from_value(json!({
            "goal":"test", "parallel":3, "budget":budget, "develop":true, "workers":[]
        }))
        .unwrap(),
    );
    drop(swarm);
    for mut answer in answers {
        answer.try_recv().unwrap().unwrap();
    }
    let frames = reader
        .lines()
        .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
        .collect();
    (result, frames)
}

fn done(id: usize) -> Value {
    let reply = json!({"message":"verified", "blocked":false, "to":[]});
    json!({"id":id,"output":reply.to_string()})
}

fn received(id: usize) -> Value {
    json!({"id":id,"work":{"kind":"review","detail":crate::REVIEW_RECEIVED}})
}

fn journal(frames: &[Value]) -> Vec<Entry> {
    frames
        .iter()
        .filter_map(|f| f.get("row"))
        .map(|r| serde_json::from_value(r.clone()).unwrap())
        .collect()
}

#[test]
fn preparation_waits_for_rechecks_controls_and_fresh_board_without_an_extra_turn() {
    let (result, frames) = run(
        true,
        6,
        vec![
            json!({"id":3, "work":{"kind":"read", "detail":"inspect"}}),
            json!({"action":Action::Pause, "target":"a"}),
            json!({"action":Action::Add, "target":"reader"}),
            json!({"id":1, "revisit":"recheck"}),
            done(2),
            done(4),
            json!({"action":Action::Send, "target":"verifier"}),
            json!({"action":Action::Resume, "target":"a"}),
            done(5),
            received(3),
            done(3),
            json!({"sealed":true, "status":"done"}),
        ],
    );
    result.unwrap();
    let calls: Vec<_> = frames.iter().filter(|f| f["type"] == "call").collect();
    let names: Vec<_> = calls.iter().map(|c| c["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["coordinator", "a", "b", "verifier", "reader", "a"]);
    assert_eq!(calls[3]["earlyReview"], true);
    let prompt = calls[3]["prompt"].as_str().unwrap();
    assert!(prompt.contains("仍在开发"));
    assert!(!prompt.contains("当前工作区已汇总全部交付"));
    assert!(prompt.contains("逐条验证共同约束"));
    let ready: Vec<_> = frames
        .iter()
        .filter(|f| f["type"] == "reviewReady")
        .collect();
    assert_eq!(ready.len(), 1);
    let posts = frames.iter().filter(|f| f["row"]["type"] == "post").count();
    assert_eq!(ready[0]["boardSize"], posts - 1); // exclude the final verifier reply
    assert_eq!(ready[0]["id"], calls[3]["id"]);
    assert_eq!(frames.last().unwrap()["row"]["turns"], 6);
    let rows = journal(&frames);
    let index = rows
        .iter()
        .position(|r| {
            matches!(&r.activity,
        Activity::Work { detail, .. } if detail == crate::REVIEW_READY)
        })
        .unwrap();
    assert!(!control::review_started(&rows[..index]));
    assert!(!control::review_started(&rows[..=index]));
    assert!(control::review_started(&rows[..=index + 1]));
}

#[test]
fn exhausted_log_preserves_one_release_receipt_and_replay_evidence() {
    let replay = format!("独立断言 · 复验#{}", "a".repeat(64));
    let (result, frames) = run_with_work_bytes(
        true,
        4,
        vec![
            done(1),
            done(2),
            json!({"id":3,"work":{"kind":"review","detail":"ordinary"}}),
            received(3),
            json!({"id":3,"work":{"kind":"error","detail":replay}}),
            json!({"id":3,"work":{"kind":"read","detail":"ordinary"}}),
        ],
        2_000_000,
    );
    // Disconnect after the receipt, before the verifier finishes.
    assert_eq!(result.unwrap_err(), "执行器断开");
    let rows = journal(&frames);
    let work: Vec<_> = rows
        .iter()
        .filter_map(|row| match &row.activity {
            Activity::Work { detail, .. } => Some(detail.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        work,
        [
            crate::REVIEW_PREPARING,
            crate::REVIEW_READY,
            crate::REVIEW_RECEIVED,
            replay.as_str()
        ]
    );
    assert!(control::review_started(&rows));
}

#[test]
fn only_the_released_call_can_record_a_single_unambiguous_receipt() {
    let mut with_file = received(3);
    with_file["work"]["file"] = json!("not-a-receipt");
    let mut with_seen = received(3);
    with_seen["seen"] = json!(1);
    for script in [
        vec![received(3)],
        vec![received(1)],
        vec![done(1), done(2), with_file],
        vec![done(1), done(2), with_seen],
    ] {
        let (result, frames) = run(true, 4, script);
        assert!(result.unwrap_err().contains("候选接收记录"));
        assert!(!control::review_started(&journal(&frames)));
    }
    let (result, frames) = run(true, 4, vec![done(1), done(2), received(3), received(3)]);
    assert!(result.unwrap_err().contains("候选接收记录"));
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["row"]["detail"] == crate::REVIEW_RECEIVED)
            .count(),
        1
    );
    let (result, _) = run(false, 4, vec![done(1), done(2), received(3)]);
    assert!(result.unwrap_err().contains("候选接收记录"));
}

#[test]
fn premature_output_fails_closed_and_legacy_allocation_stays_serial() {
    let (result, frames) = run(true, 4, vec![done(3)]);
    assert!(result.unwrap_err().contains("验收准备期间"));
    assert!(!frames
        .iter()
        .any(|f| f["type"] == "reviewReady" || f["type"] == "seal"));
    let rows = journal(&frames);
    assert!(!control::review_started(&rows));
    assert!(!control::review_started(&rows[..rows.len() - 1]));
    let (result, frames) = run(
        false,
        4,
        vec![done(1), done(2), done(3), json!({"sealed":true})],
    );
    result.unwrap();
    assert!(!frames
        .iter()
        .any(|f| f["type"] == "reviewReady" || f.get("earlyReview").is_some()));
    assert_eq!(frames.last().unwrap()["row"]["turns"], 4);
    assert!(control::review_started(&journal(&frames)));
}

#[test]
fn failed_review_wakes_only_the_author_and_uses_a_fresh_review() {
    let issue = json!({"message":"reproduce missing behavior", "blocked":false, "to":["b"]});
    let (result, frames) = run(
        true,
        6,
        vec![
            done(1),
            done(2),
            json!({"id":3,"output":issue.to_string()}),
            done(4),
            done(5),
            json!({"sealed":true}),
        ],
    );
    result.unwrap();
    let calls: Vec<_> = frames.iter().filter(|f| f["type"] == "call").collect();
    assert_eq!(calls[4]["name"], "b");
    assert_eq!(calls[5]["name"], "verifier");
    assert!(calls[5].get("earlyReview").is_none());
    assert_eq!(
        frames.iter().filter(|f| f["type"] == "reviewReady").count(),
        1
    );
}

#[test]
fn changing_the_review_model_requires_a_fresh_call_after_preparation() {
    let (result, frames) = run(
        true,
        5,
        vec![
            json!({"action":Action::Model, "target":"verifier"}),
            json!({"action":Action::Send, "target":"verifier"}),
            done(1),
            done(2),
            done(3),
            done(4),
            json!({"sealed":true}),
        ],
    );
    result.unwrap();
    let calls: Vec<_> = frames.iter().filter(|f| f["type"] == "call").collect();
    assert_eq!(calls[4]["name"], "verifier");
    assert_eq!(calls[4]["model"], "next-model");
    assert!(calls[4].get("earlyReview").is_none());
}

#[test]
fn blocked_delivery_is_published_before_release_and_cannot_be_sealed() {
    let blocked = json!({"message":"missing evidence", "blocked":true, "to":[]});
    let (result, frames) = run(
        true,
        4,
        vec![
            done(1),
            json!({"id":2,"output":blocked.to_string()}),
            done(3),
        ],
    );
    assert!(result.unwrap_err().contains("未解决的成员阻塞"));
    let ready = frames
        .iter()
        .position(|f| f["type"] == "reviewReady")
        .unwrap();
    assert!(frames[..ready]
        .iter()
        .any(|f| f["row"]["from"] == "monitor"));
    assert!(!frames.iter().any(|f| f["type"] == "seal"));
}
