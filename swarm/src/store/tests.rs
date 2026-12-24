use super::*;
#[test]
fn journal_recovers_tail_and_seals_interrupted_runs() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&dir).unwrap();
    let s = Store::open(&dir).unwrap();
    s.push(
        "x",
        Activity::Start {
            id: "x".into(),
            project: "test".into(),
            workspace: "w".into(),
            model: None,
            effort: None,
        },
    )
    .unwrap();
    drop(s);
    OpenOptions::new()
        .append(true)
        .open(dir.join("runs/run-x.jsonl"))
        .unwrap()
        .write_all(b"{bad")
        .unwrap();
    let s = Store::open(&dir).unwrap();
    assert_eq!(s.list()[0].state, Phase::Failed);
    assert!(s
        .push(
            "x",
            Activity::Done {
                turns: 1,
                status: None
            }
        )
        .is_err());
    drop(s);
    assert_eq!(Store::open(&dir).unwrap().get("x").unwrap().len(), 2);
    clean(&dir);
}

fn clean(path: &Path) {
    assert_eq!(path.parent(), Some(std::env::temp_dir().as_path()));
    assert!(crate::control::valid_id(
        path.file_name().unwrap().to_str().unwrap()
    ));
    assert!(path.symlink_metadata().unwrap().is_dir());
    fs::remove_dir_all(path).unwrap();
}
fn start(id: &str) -> Activity {
    Activity::Start {
        id: id.into(),
        project: "demo".into(),
        workspace: "w".into(),
        model: None,
        effort: None,
    }
}
fn note(detail: &str) -> Activity {
    Activity::Work {
        name: "author".into(),
        kind: WorkKind::Run,
        detail: detail.into(),
        file: None,
    }
}
fn end() -> Activity {
    Activity::Done {
        turns: 1,
        status: None,
    }
}

#[test]
fn flushes_transitions_intent_and_terminal_not_each_observation() {
    assert!(barrier(&start("x")) && barrier(&end()));
    assert!(barrier(&Activity::Failed {
        message: "timeout".into()
    }));
    assert!(barrier(&Activity::Idle {
        name: "author".into(),
        blocked: false
    }));
    assert!(barrier(&Activity::Active {
        id: 7,
        name: "author".into(),
        provider: "fake".into(),
        model: None,
        effort: None
    }));
    assert!(!barrier(&note("result")));
    assert!(!barrier(&Activity::Seen {
        name: "a".into(),
        through: 1
    }));
    assert!(barrier(&Activity::Work {
        name: "verifier".into(),
        kind: WorkKind::Review,
        detail: format!("{}{}", publication::INTENT, "b".repeat(64)),
        file: None
    }));
}

fn scratch() -> PathBuf {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    dir
}
#[test]
fn old_interleaved_history_is_imported_once_without_rewriting_it() {
    let dir = scratch();
    let legacy = dir.join("events.jsonl");
    let mut log = File::create(&legacy).unwrap();
    for (run, seq, activity) in [
        ("a", 1, start("a")),
        ("b", 1, start("b")),
        ("a", 2, end()),
        ("b", 2, note("in progress")),
    ] {
        let row = Entry {
            run: run.into(),
            time: "now".into(),
            seq,
            activity,
        };
        log.write_all(&row_bytes(&row).unwrap()).unwrap();
    }
    log.write_all(b"{unfinished").unwrap();
    drop(log);
    let backup = fs::read(&legacy).unwrap();
    for _ in 0..2 {
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.list().len(), 2);
        assert_eq!(store.get("a").unwrap().len(), 2);
        assert_eq!(store.get("b").unwrap().len(), 3);
        assert!(matches!(
            store.get("b").unwrap()[2].activity,
            Activity::Failed { .. }
        ));
        assert!(store.push("../other", start("../other")).is_err());
        assert!(store.push("c", start("d")).is_err());
    }
    assert_eq!(fs::read(&legacy).unwrap(), backup);
    OpenOptions::new()
        .append(true)
        .open(&legacy)
        .unwrap()
        .write_all(b"}\n")
        .unwrap();
    assert!(Store::open(&dir).is_err());
    clean(&dir);
}

#[test]
fn sealed_runs_are_lazy_index_is_advisory_and_invalid_journals_cannot_resume() {
    let dir = scratch();
    let store = Store::open(&dir).unwrap();
    store.push("a", start("a")).unwrap();
    store.push("a", note("data")).unwrap();
    store.push("a", end()).unwrap();
    let handle = store.inner.slot("a").unwrap();
    assert!(handle.lock().unwrap().live.is_none());
    assert!(store.push("a", start("a")).is_err());
    drop(store);
    fs::write(dir.join("runs/closed.idx"), b"{partial").unwrap();
    let store = Store::open(&dir).unwrap();
    assert_eq!(store.list()[0].state, Phase::Done);
    assert_eq!(store.get("a").unwrap().len(), 3);
    assert!(store
        .inner
        .slot("a")
        .unwrap()
        .lock()
        .unwrap()
        .live
        .is_none());
    let shard = dir.join("runs/run-a.jsonl");
    let broken = Entry {
        run: "other".into(),
        seq: 4,
        time: "now".into(),
        activity: end(),
    };
    OpenOptions::new()
        .append(true)
        .open(shard)
        .unwrap()
        .write_all(&row_bytes(&broken).unwrap())
        .unwrap();
    assert!(store.history("a").is_err());
    assert!(store.get("a").is_none());
    assert!(store.contains("a"));
    drop(store);
    assert!(Store::open(&dir).is_err());
    clean(&dir);
}

#[test]
fn one_run_cannot_block_another_during_disk_io() {
    let dir = scratch();
    let s = Store::open(&dir).unwrap();
    for id in ["a", "b"] {
        s.push(id, start(id)).unwrap();
    }
    let a = s.inner.slot("a").unwrap();
    let lock = a.lock().unwrap();
    let other = s.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        for i in 0..100 {
            assert_eq!(other.push("b", note("b")).unwrap().seq, i + 2)
        }
        other.push("b", end()).unwrap();
        tx.send(()).unwrap();
    });
    let result = rx.recv_timeout(std::time::Duration::from_secs(5));
    drop(lock);
    result.unwrap();
    worker.join().unwrap();
    s.push("a", end()).unwrap();
    assert_eq!(s.get("a").unwrap().len(), 2);
    assert_eq!(s.get("b").unwrap().len(), 102);
    drop(s);
    clean(&dir)
}

fn review(detail: &str) -> Activity {
    Activity::Work {
        name: "verifier".into(),
        kind: WorkKind::Review,
        detail: detail.into(),
        file: None,
    }
}
#[test]
fn old_interleaved_intent_and_incomplete_terminal_must_never_grant_recovery() {
    let dir = scratch();
    let path = dir.join("events.jsonl");
    let mut f = File::create(&path).unwrap();
    let intent = format!("{}{}", publication::INTENT, "b".repeat(64));
    for seq in 1..=2 {
        for i in 0..23 {
            let run = format!("v{i}");
            let activity = if seq == 1 {
                start(&run)
            } else if i == 0 {
                review(&intent)
            } else {
                end()
            };
            f.write_all(
                &row_bytes(&Entry {
                    run,
                    seq,
                    activity,
                    time: "now".into(),
                })
                .unwrap(),
            )
            .unwrap();
        }
    }
    f.write_all(b"{\"type\":\"done\"").unwrap();
    drop(f);
    for _ in 0..2 {
        let s = Store::open(&dir).unwrap();
        assert_eq!(s.list().len(), 23);
        let rows = s.get("v0").unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(
            s.list().iter().find(|r| r.id == "v0").unwrap().state,
            Phase::Review
        );
        for action in [Action::Retry, Action::Restore] {
            assert!(!crate::control::can_recover(&rows, action))
        }
    }
    clean(&dir)
}

#[test]
fn failed_import_is_atomic_missing_starts_rejected_and_empty_shards_retryable() {
    let dir = scratch();
    let file = dir.join("events.jsonl");
    let raw = row_bytes(&Entry {
        run: "broken".into(),
        seq: 2,
        activity: end(),
        time: "now".into(),
    })
    .unwrap();
    fs::write(&file, &raw).unwrap();
    assert!(Store::open(&dir).is_err());
    assert_eq!(fs::read(&file).unwrap(), raw);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_file(file).unwrap();
    drop(Store::open(&dir).unwrap());
    fs::write(dir.join("runs/run-new.jsonl"), b"{").unwrap();
    let s = Store::open(&dir).unwrap();
    s.push("new", start("new")).unwrap();
    assert_eq!(s.list().len(), 1);
    drop(s);
    clean(&dir)
}

#[test]
fn failed_sync_does_not_grant_or_broadcast_intent() {
    let dir = scratch();
    let s = Store::open(&dir).unwrap();
    s.push("sync", start("sync")).unwrap();
    let mut rx = s.tx.subscribe();
    FAIL_SYNC.set(true);
    let intent = review(&format!("{}{}", publication::INTENT, "a".repeat(64)));
    assert!(s.push("sync", intent.clone()).is_err());
    assert!(rx.try_recv().is_err());
    assert_eq!(s.get("sync").unwrap().len(), 1);
    assert_eq!(s.push("sync", intent).unwrap().seq, 2);
    assert!(s.push("sync", note("illegal")).is_err());
    assert_eq!(rx.try_recv().unwrap().seq, 2);
    drop(s);
    let s = Store::open(&dir).unwrap();
    assert_eq!(s.list()[0].state, Phase::Review);
    assert_eq!(s.get("sync").unwrap().len(), 3);
    drop(s);
    clean(&dir)
}

#[test]
fn journal_flush_and_lazy_history_probe() {
    use std::time::Instant;
    const SESSIONS: usize = 48;
    const N: usize = 100;
    let dir = scratch();
    let s = Store::open(&dir).unwrap();
    let payload = "s".repeat(1024);
    let start_clock = Instant::now();
    SYNCS.set(0);
    for i in 0..SESSIONS {
        let key = format!("bench-{i}");
        s.push(&key, start(&key)).unwrap();
        s.push(
            &key,
            Activity::Active {
                id: 1,
                name: "author".into(),
                provider: "local".into(),
                model: None,
                effort: None,
            },
        )
        .unwrap();
        for _ in 0..N {
            s.push(&key, note(&payload)).unwrap();
        }
        s.push(
            &key,
            Activity::Idle {
                name: "author".into(),
                blocked: false,
            },
        )
        .unwrap();
        s.push(&key, review(crate::REVIEW_READY)).unwrap();
        s.push(&key, review(crate::REVIEW_RECEIVED)).unwrap();
        s.push(
            &key,
            review(&format!("{}{}", publication::INTENT, "c".repeat(64))),
        )
        .unwrap();
        s.push(&key, end()).unwrap();
    }
    let append = start_clock.elapsed().as_micros();
    let flushes = SYNCS.get();
    let rows = s.list().iter().map(|r| r.seq).sum::<usize>();
    assert_eq!(rows, SESSIONS * (N + 7));
    assert_eq!(flushes, SESSIONS * 7);
    drop(s);
    let mut opens = Vec::new();
    let mut reads = Vec::new();
    for warm in [true, false, false, true] {
        if !warm {
            fs::remove_file(dir.join("runs/closed.idx")).unwrap();
        }
        REPLAYS.set(0);
        let now = Instant::now();
        let s = Store::open(&dir).unwrap();
        let micros = now.elapsed().as_micros();
        assert_eq!(s.list().len(), SESSIONS);
        assert_eq!(REPLAYS.get(), if warm { 0 } else { SESSIONS });
        assert!(s
            .inner
            .runs
            .lock()
            .unwrap()
            .values()
            .all(|r| r.lock().unwrap().live.is_none()));
        opens.push(serde_json::json!({"indexed":warm,"us":micros,"replayed":REPLAYS.get()}));
        let before = Instant::now();
        assert_eq!(s.history("bench-22").unwrap().unwrap().len(), N + 7);
        reads.push(before.elapsed().as_micros());
        assert_eq!(REPLAYS.get(), if warm { 1 } else { SESSIONS + 1 });
    }
    let index = fs::metadata(dir.join("runs/closed.idx")).unwrap().len();
    let bytes = fs::read_dir(dir.join("runs"))
        .unwrap()
        .flatten()
        .filter(|p| p.path().extension().is_some_and(|e| e == "jsonl"))
        .map(|p| p.metadata().unwrap().len())
        .sum::<u64>();
    println!(
        "journal_measurement {}",
        serde_json::json!({"sessions":SESSIONS,"rows":rows,"syncData":flushes,"appendUs":append,"journalBytes":bytes,"indexBytes":index,"opens":opens,"singleHistoryUs":reads})
    );
    clean(&dir)
}
