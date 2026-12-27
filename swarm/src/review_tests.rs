//! Drive the scheduler with a deterministic mix of web controls and adapter
//! frames. Only the loopback event sink and temporary journal use real I/O.
use super::*;
use crate::control::{Action, Command};
use std::io::BufRead;

struct JournalDir(std::path::PathBuf);
impl Drop for JournalDir {
    fn drop(&mut self) {
        if self.0.parent() == Some(std::env::temp_dir().as_path())
            && self
                .0
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(control::valid_id)
            && self.0.symlink_metadata().is_ok_and(|m| m.is_dir())
        {
            let _ = fs::remove_dir_all(&self.0);
        }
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
    cohort(prepare, budget, script, bytes, false, false)
}

fn cohort(
    prepare: bool,
    budget: usize,
    script: Vec<Value>,
    bytes: usize,
    solo: bool,
    task_v1: bool,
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
    let mut plan = json!({
        "workers":[{"name":"a","task":"first","files":["a"]},
                   {"name":"b","task":"second","files":["b"]}],
        "constraints":["check both"]
    });
    let mut allocation = json!({"routes":{"a":route,"b":route},"receipts":[]});
    if solo {
        plan["workers"] = json!([{"name":"a","task":"both","files":["a","b"]}]);
        allocation["routes"] = json!({"a":route});
    }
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
        executor_prompts: false,
        task_v1,
        publish_guard: false,
        role_context: Vec::new(),
        compact_agy_writers: false,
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

fn post_wake(text: &str) -> Value {
    json!({"id":2,"post":{"message":text,"to":["a"],"intent":"request","blocked":false}})
}

fn issue_wake(id: usize) -> Value {
    json!({"id":id,"output":json!({"message":"same defect","blocked":false,"to":["a"]}).to_string()})
}

fn send_wake() -> Value {
    json!({"action":Action::Send,"target":"a"})
}

#[test]
fn idle_author_gets_one_snapshot_for_queued_requests_and_receipts() {
    for prepare in [false, true] {
        let id = if prepare { 4 } else { 3 };
        let mut reply = post_wake("clarification");
        reply["post"]["intent"] = json!("reply");
        reply["post"]["replyTo"] = json!(2);
        let mut frames = vec![
            done(1),
            post_wake("first"),
            json!({"id":2,"work":{"kind":"read","detail":"check"}}),
            reply,
            send_wake(),
            send_wake(),
            issue_wake(2),
            done(id),
        ];
        if prepare {
            frames.push(received(3));
        }
        frames.extend([done(if prepare { 3 } else { 4 }), json!({"sealed":true})]);
        let (result, rows) = run(prepare, 5, frames);
        result.unwrap();
        let start = rows
            .iter()
            .position(|r| r["type"] == "call" && r["id"] == id)
            .unwrap();
        let posts = rows[..start]
            .iter()
            .map(|f| &f["row"])
            .filter(|r| r["type"] == "post")
            .collect::<Vec<_>>();
        assert_eq!(rows[start]["name"], "a");
        assert_eq!(rows[start]["boardSize"], posts.len());
        let batch = &posts[posts.len() - 5..];
        assert_eq!(
            batch
                .iter()
                .map(|p| p["message"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "first",
                "clarification",
                "next-model",
                "next-model",
                "same defect"
            ]
        );
        assert_eq!(batch[1]["replyTo"], 2);
        assert_eq!(batch[1]["intent"], "reply");
        assert!(batch
            .windows(2)
            .all(|w| w[0]["seq"].as_u64() < w[1]["seq"].as_u64()));
        assert_eq!(rows.last().unwrap()["row"]["turns"], 5);
    }
}

#[test]
fn late_and_unread_requests_survive_and_a_complete_read_settles_the_wake() {
    // Six posts at launch, seven after the second request.
    for (seen, expected) in [(None, 6), (Some(6), 6), (Some(7), 5), (Some(8), 6)] {
        let mut script = vec![done(1), post_wake("first")];
        // A work frame from the new call fences the prequeued burst.
        script.push(json!({"id":3,"work":{"kind":"read","detail":"started"}}));
        script.push(post_wake("second"));
        if let Some(n) = seen {
            script.push(json!({"id":3,"seen":n}));
        }
        script.extend([done(2), done(3)]);
        if expected == 6 {
            script.push(done(4));
        }
        script.extend([done(expected - 1), json!({"sealed":true})]);
        let (result, rows) = run(false, expected, script);
        result.unwrap();
        assert_eq!(rows.last().unwrap()["row"]["turns"], expected);
        assert_eq!(
            rows.iter()
                .filter(|f| f["type"] == "call" && f["name"] == "a")
                .count(),
            expected - 3
        );
    }
}

#[test]
fn identical_defect_on_a_new_review_still_returns_to_the_author() {
    let (result, rows) = run(
        false,
        8,
        vec![
            done(1),
            done(2),
            issue_wake(3),
            done(4),
            issue_wake(5),
            done(6),
            done(7),
            json!({"sealed":true}),
        ],
    );
    result.unwrap();
    let names = rows
        .iter()
        .filter(|r| r["type"] == "call")
        .map(|r| r["name"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        names,
        [
            "coordinator",
            "a",
            "b",
            "verifier",
            "a",
            "verifier",
            "a",
            "verifier"
        ]
    );
}

#[test]
fn queued_traffic_cannot_starve_an_idle_author_or_bypass_model_changes() {
    for model in [false, true] {
        let mut script = vec![done(1), post_wake("first")];
        if model {
            script.push(json!({"action":Action::Model,"target":"a"}));
        } else {
            for _ in 0..crate::WAKE_BATCH_LIMIT {
                script.push(json!({"id":2,"work":{"kind":"read","detail":"progress"}}));
            }
        }
        script.extend([
            post_wake("second"),
            done(2),
            done(3),
            done(4),
            done(5),
            json!({"sealed":true}),
        ]);
        let (result, rows) = run(false, 6, script);
        result.unwrap();
        let starts = rows
            .iter()
            .filter(|r| r["type"] == "call" && r["name"] == "a")
            .collect::<Vec<_>>();
        assert_eq!(starts.len(), 3);
        assert!(starts[1]["model"].is_null());
        assert_eq!(starts[2]["model"] == "next-model", model);
    }
}

#[test]
fn queued_requests_never_consume_the_review_reservation() {
    let (result, rows) = run(
        false,
        4,
        vec![done(1), post_wake("first"), post_wake("second"), done(2)],
    );
    assert!(result.unwrap_err().contains("调用上限"));
    assert!(!rows.iter().any(|r| r["type"] == "seal"));
    assert_eq!(rows.iter().filter(|r| r["type"] == "call").count(), 3);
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
fn one_writer_can_pause_add_a_reader_and_resume_during_prepared_review() {
    for task_v1 in [true, false] {
        let (result, frames) = cohort(
            true,
            5,
            vec![
                json!({"action":Action::Pause, "target":"a"}),
                json!({"action":Action::Add, "target":"reader"}),
                done(3),
                json!({"action":Action::Send, "target":"a"}),
                done(1),
                json!({"action":Action::Resume, "target":"a"}),
                done(4),
                received(2),
                done(2),
                json!({"sealed":true, "status":"done"}),
            ],
            0,
            true,
            task_v1,
        );
        result.unwrap();
        let calls: Vec<_> = frames.iter().filter(|f| f["type"] == "call").collect();
        let names: Vec<_> = calls.iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["coordinator", "a", "verifier", "reader", "a"]);
        assert_eq!(calls[2]["earlyReview"], true);
        assert_eq!(calls[3]["extra"], true);
        if task_v1 {
            let kinds = ["develop", "author", "review", "reader", "author"];
            for (call, kind) in calls.iter().zip(kinds) {
                assert_eq!(call["task"], json!({"version": 1, "kind": kind}));
                assert!(call.get("prompt").is_none());
                assert!(call["boardSize"].as_u64().unwrap() > 0);
            }
        } else {
            assert!(calls[3]["prompt"].as_str().unwrap().contains("禁止修改"));
            assert!(calls.iter().all(|c| c.get("task").is_none()));
        }
        let ready = frames
            .iter()
            .position(|f| f["type"] == "reviewReady")
            .unwrap();
        assert!(frames[..ready]
            .iter()
            .any(|f| f["row"]["name"] == "reader" && f["row"]["type"] == "idle"));
        assert_eq!(frames.last().unwrap()["row"]["turns"], 5);
    }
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
fn release_without_the_candidate_receipt_never_seals_or_retries() {
    for finish in [done(3), json!({"id":3,"revisit":"probe"})] {
        let (result, frames) = run(
            true,
            5,
            vec![done(1), done(2), finish, json!({"sealed":true})],
        );
        assert!(result.unwrap_err().contains("缺少本轮候选接收记录"));
        assert!(!frames.iter().any(|f| f["type"] == "seal"));
        assert_eq!(frames.iter().filter(|f| f["type"] == "call").count(), 4);
    }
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
            received(3),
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
            received(3),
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
            received(3),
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

// Exercise the actual Hello, dispatcher error path and on-disk Store. A
// half-close at the end of the script simulates an executor disappearing.
fn guarded(develop: bool, script: Vec<Value>) -> (JournalDir, Vec<Value>) {
    let dir = JournalDir(std::env::temp_dir().join(Uuid::new_v4().to_string()));
    fs::create_dir(&dir.0).unwrap();
    let store = Store::open(&dir.0).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let server = listener.accept().unwrap().0;
    client
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let route = json!({"provider":"local","limit":2});
    let hello = json!({
        "token":"local", "id":Uuid::new_v4().to_string(), "publish_guard":true,
        "workspace":"local", "project":"test", "controls":{"verifier":route},
        "config":{"goal":"test","budget":2,"parallel":2,"develop":develop,
            "workers":[{"name":"a","task":"write","files":["a"]}]}
    });
    let allocation = json!({"routes":{"a":route},"receipts":[
        {"type":"receipt","name":"a","provider":"local","files":["a"],"id":"job"}
    ]});
    for frame in [hello, allocation, done(0)].into_iter().chain(script) {
        writeln!(client, "{frame}").unwrap();
    }
    client.shutdown(std::net::Shutdown::Write).unwrap();
    dispatch(server, "local", store).unwrap();
    let frames = BufReader::new(client)
        .lines()
        .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
        .collect();
    (dir, frames)
}

#[test]
fn publication_orders_intent_before_grant_and_ack_before_done() {
    let digest = "0123456789abcdef".repeat(4);
    for (develop, status) in [(true, Some("done")), (true, Some("review")), (false, None)] {
        let mut ack = json!({"sealed":true,"publication":digest});
        if let Some(s) = status {
            ack["status"] = json!(s);
        }
        let (dir, frames) = guarded(develop, vec![done(1), json!({"publication":digest}), ack]);
        let end = &frames[frames.len() - 4..];
        assert_eq!(end[0], json!({"type":"prepareSeal"}));
        assert_eq!(end[1]["row"]["detail"], format!("发布意图 · {digest}"));
        assert_eq!(end[2], json!({"type":"seal","publication":digest}));
        assert_eq!(end[3]["row"]["type"], "done");
        assert_eq!(end[3]["row"]["status"], json!(status));
        let rows = journal(&frames);
        let store = Store::open(&dir.0).unwrap();
        let recorded = store.get(&rows[0].run).unwrap();
        assert_eq!(json!(recorded), json!(rows));
        assert!(control::can_recover(&recorded, Action::Retry));
        assert!(!control::can_recover(&recorded, Action::Restore));
    }
}

#[test]
fn malformed_preparation_and_spoofed_work_never_grant_publication() {
    let digest = "a".repeat(64);
    for script in [
        vec![done(1), json!({"publication":"a".repeat(63)})],
        vec![done(1), json!({"publication":"A".repeat(64)})],
        vec![done(1), json!({"publication":"g".repeat(64)})],
        vec![done(1), json!({"sealed":true,"publication":digest})],
        vec![json!({"id":1,"work":{"kind":"review","detail":format!("发布意图 · {digest}")}})],
    ] {
        let (dir, frames) = guarded(true, script);
        assert!(!frames.iter().any(|v| v["type"] == "seal"));
        assert!(crate::publication::pending(&journal(&frames)).is_none());
        assert_eq!(
            Store::open(&dir.0).unwrap().list()[0].state,
            crate::store::Phase::Failed
        );
    }
}

#[test]
fn unconfirmed_publication_blocks_retry_and_restore_even_after_restart() {
    let digest = "a".repeat(64);
    let intent = json!({"publication":digest});
    for ack in [
        None,
        Some(intent.clone()),
        Some(json!({"sealed":true,"status":"done"})),
        Some(json!({"sealed":true,"publication":digest})),
        Some(json!({"sealed":false,"status":"done","publication":digest})),
        Some(json!({"sealed":true,"status":"done","publication":"b".repeat(64)})),
    ] {
        let mut script = vec![done(1), intent.clone()];
        script.extend(ack);
        let (dir, frames) = guarded(true, script);
        assert_eq!(frames.iter().filter(|v| v["type"] == "seal").count(), 1);
        let rows = journal(&frames);
        assert!(
            matches!(&rows.last().unwrap().activity, Activity::Failed { message }
            if message.contains("发布状态待核实") && message.contains(&digest))
        );
        assert!(control::review_started(&rows));
        assert!(!control::can_recover(&rows, Action::Retry));
        assert!(!control::can_recover(&rows, Action::Restore));

        // Replay a crash after the intent, before a complete terminal row.
        let mut log = fs::File::create(
            dir.0
                .join("runs")
                .join(format!("run-{}.jsonl", rows[0].run)),
        )
        .unwrap();
        for row in &rows[..rows.len() - 1] {
            writeln!(log, "{}", json!(row)).unwrap();
        }
        log.write_all(b"{").unwrap();
        drop(log);
        for _ in 0..2 {
            let store = Store::open(&dir.0).unwrap();
            assert_eq!(store.list()[0].state, crate::store::Phase::Review);
            let recovered = store.get(&rows[0].run).unwrap();
            assert_eq!(recovered.len(), rows.len());
            assert!(
                matches!(&recovered.last().unwrap().activity, Activity::Failed { message }
                if message.contains("发布状态待核实") && message.contains("daemon 重启"))
            );
            assert!(!control::can_recover(&recovered, Action::Retry));
            assert!(!control::can_recover(&recovered, Action::Restore));
        }
    }
}
