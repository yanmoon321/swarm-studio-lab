//! Web requests and executor frames are consumed on one scheduler thread per run.
use crate::{
    publication,
    store::{Activity, Entry, Store},
    Result,
};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path as FilePath, PathBuf},
    sync::{
        mpsc::{sync_channel, Receiver, SyncSender},
        Arc, Mutex,
    },
};
use tokio::sync::oneshot;
use ts_rs::TS;
use uuid::Uuid;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Send,
    Pause,
    Resume,
    Remove,
    Add,
    Model,
    Retry,
    Restore,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
pub enum Intent {
    Assign,
    Info,
    Question,
    Handoff,
    Reply,
    Request,
    Return,
    Review,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorkKind {
    Read,
    Write,
    Run,
    Test,
    Review,
    Waiting,
    Approval,
    Blocked,
    Result,
    Diff,
    Error,
}

#[derive(Deserialize)]
pub struct Work {
    pub kind: WorkKind,
    pub detail: String,
    pub file: Option<String>,
}

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq, Eq, TS)]
#[serde(deny_unknown_fields)]
pub struct Command {
    pub id: String,
    pub action: Action,
    pub target: String,
    pub value: String,
    #[serde(default, rename = "replyTo", skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply_to: Option<usize>,
}

#[derive(Deserialize)]
pub struct Recovery {
    pub previous: String,
    pub mode: Action,
    pub board: String,
}

pub enum Input {
    Frame(Result<Value>),
    Control(Command, oneshot::Sender<Result<()>>),
}

#[derive(Clone)]
pub struct Hub {
    live: Arc<Mutex<BTreeMap<String, SyncSender<Input>>>>,
    token: String,
    dir: PathBuf,
}

pub struct Registration(Hub, String);
impl Drop for Registration {
    fn drop(&mut self) {
        self.0.live.lock().unwrap().remove(&self.1);
    }
}
impl Hub {
    pub fn new(dir: &FilePath) -> Self {
        Self {
            live: Default::default(),
            token: Uuid::new_v4().to_string(),
            dir: dir.to_owned(),
        }
    }
    pub fn register(
        &self,
        id: &str,
        root: Option<&str>,
    ) -> Result<(Registration, SyncSender<Input>, Receiver<Input>)> {
        let (tx, rx) = sync_channel(256);
        let mut active = self.live.lock().unwrap();
        if active.contains_key(id) {
            return Err("会话已经连接".into());
        }
        if let Some(root) = root.filter(|p| FilePath::new(p).is_absolute()) {
            let dest = self.dir.join("roots");
            fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
            fs::write(dest.join(id), root).map_err(|e| e.to_string())?;
        }
        active.insert(id.into(), tx.clone());
        Ok((Registration(self.clone(), id.into()), tx, rx))
    }
    fn root(&self, id: &str) -> Option<PathBuf> {
        if !valid_id(id) {
            return None;
        }
        let p = PathBuf::from(fs::read_to_string(self.dir.join("roots").join(id)).ok()?);
        (p.is_absolute() && p.join(".git").exists()).then_some(p)
    }
}
pub fn valid_id(s: &str) -> bool {
    Uuid::parse_str(s).is_ok_and(|u| u.to_string() == s)
}
pub fn member_name(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.len() <= 32
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_-".contains(&c))
        && !["coordinator", "verifier", "monitor", "user", "all"].contains(&s)
}

// A verifier started alongside workers cannot retry an interrupted preparation,
// even if the daemon stopped between its Active and the preparation marker.
// Legacy reviews always start after all workers have closed their turns.
pub(super) fn review_started(rows: &[crate::store::Entry]) -> bool {
    let mut workers = 0usize;
    let mut merging = false;
    for row in rows {
        match &row.activity {
            Activity::Active { name, .. } if name != "verifier" => workers += 1,
            Activity::Idle { name, .. } if name != "verifier" => {
                workers = workers.saturating_sub(1)
            }
            Activity::Active { .. } if workers == 0 => return true,
            Activity::Work {
                name,
                kind: WorkKind::Review,
                detail,
                ..
            } if name == "verifier" && detail == crate::REVIEW_READY => merging = true,
            Activity::Work {
                name,
                kind: WorkKind::Review,
                detail,
                ..
            } if merging && name == "verifier" && detail == crate::REVIEW_RECEIVED => return true,
            _ => {}
        }
    }
    false
}

pub(super) fn can_recover(rows: &[Entry], action: Action) -> bool {
    if publication::pending(rows).is_some() {
        return false;
    }
    match (action, rows.last().map(|e| &e.activity)) {
        (Action::Restore, Some(Activity::Failed { .. })) => true,
        (Action::Retry, Some(Activity::Failed { .. } | Activity::Done { .. })) => {
            review_started(rows)
        }
        _ => false,
    }
}

async fn terminal(db: &Store, key: &str) -> (bool, bool) {
    let (store, id) = (db.clone(), key.to_string());
    tokio::task::spawn_blocking(move || {
        let id = id.as_str();
        if !store.closed(id) {
            return (false, false);
        }
        let Some(rows) = store.get(id) else {
            return (false, false);
        };
        let available = store.hub.root(id).is_some() && std::env::var_os("SWARM_NODE").is_some();
        (
            available && can_recover(&rows, Action::Restore),
            available && can_recover(&rows, Action::Retry),
        )
    })
    .await
    .unwrap_or((false, false))
}
pub async fn session(State(db): State<Store>) -> Json<Value> {
    Json(json!({"token":db.hub.token}))
}
pub async fn capabilities(State(db): State<Store>, Path(id): Path<String>) -> Json<Value> {
    let (restore, retry) = terminal(&db, &id).await;
    let live = db.hub.live.lock().unwrap().contains_key(&id);
    Json(json!({"live":live,"restore":restore,"retry":retry}))
}

type WebResult = std::result::Result<Json<Value>, (StatusCode, Json<Value>)>;
fn deny(s: impl AsRef<str>) -> (StatusCode, Json<Value>) {
    (StatusCode::CONFLICT, Json(json!({"error":s.as_ref()})))
}
pub async fn command(
    State(db): State<Store>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(cmd): Json<Command>,
) -> WebResult {
    if headers.get("x-swarm-token").and_then(|h| h.to_str().ok()) != Some(&db.hub.token) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({"error":"面板连接已过期"})),
        ));
    }
    if !valid_id(&cmd.id)
        || !valid_id(&id)
        || cmd.value.chars().count() > 2000
        || cmd.value.contains('\0')
        || cmd.target.len() > 32
    {
        return Err(deny("无效的请求编号、成员或内容"));
    }
    if matches!(cmd.action, Action::Restore | Action::Retry) {
        return recover(db, id, cmd).await;
    }
    let tx = db
        .hub
        .live
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| deny("当前会话已关闭"))?;
    let (done, rx) = oneshot::channel();
    tx.try_send(Input::Control(cmd, done))
        .map_err(|_| deny("会话忙或已结束"))?;
    tokio::time::timeout(std::time::Duration::from_secs(10), rx)
        .await
        .map_err(|_| deny("尚未收到回执，请检查会话"))?
        .map_err(|_| deny("会话已关闭"))?
        .map_err(deny)?;
    Ok(Json(json!({"ok":true,"run":id})))
}
// Only the packaged read-only recovery entry can be started. Neither a working
// directory, a program nor command line flags can be supplied by the page.
async fn recover(db: Store, id: String, cmd: Command) -> WebResult {
    let (restore, retry) = terminal(&db, &id).await;
    if !(if cmd.action == Action::Restore {
        restore
    } else {
        retry
    }) || cmd.target != "coordinator"
    {
        return Err(deny("原会话不可恢复"));
    }
    let root = db.hub.root(&id).ok_or_else(|| deny("原工作区已移走"))?;
    let node = std::env::var_os("SWARM_NODE").ok_or_else(|| deny("未连接执行器"))?;
    let exe = std::env::current_exe()
        .map_err(|_| deny("找不到执行器"))?
        .with_file_name("recover.js");
    let run = cmd.id.clone();
    let (check, key) = (db.clone(), run.clone());
    let previous = tokio::task::spawn_blocking(move || check.history(&key))
        .await
        .map_err(|_| deny("会话查询失败"))?
        .map_err(|_| deny("会话历史不可用"))?;
    if let Some(rows) = previous {
        if rows.iter().any(|e|matches!(&e.activity,Activity::Control{value,action,..} if value==&id && *action==cmd.action)){
       return Ok(Json(json!({"ok":true,"run":run})));
   }
        return Err(deny("编号已被使用"));
    }
    let marker = db.hub.dir.join(format!("starting-{id}"));
    let guard = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&marker)
        .map_err(|_| deny("已有恢复请求"))?;
    let result = {
        use std::process::{Command as Process, Stdio};
        let mut p = Process::new(node);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            p.creation_flags(0x08000000);
        }
        p.arg(exe)
            .arg(&id)
            .arg(&run)
            .arg(if cmd.action == Action::Retry {
                "retry"
            } else {
                "restore"
            })
            .env("SWARM_STUDIO_HOME", db.hub.dir.parent().unwrap())
            .current_dir(root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if !cmd.value.is_empty() {
            p.env("SWARM_RECOVERY_NOTE", &cmd.value);
        }
        p.spawn().map_err(|e| e.to_string())
    };
    drop(guard);
    let mut child = match result {
        Ok(p) => p,
        Err(e) => {
            let _ = fs::remove_file(marker);
            return Err(deny(e));
        }
    };
    let child_status = tokio::task::spawn_blocking(move || {
        let _ = child.wait();
        let _ = fs::remove_file(marker);
    });
    for _ in 0..160 {
        if db.get(&run).is_some() {
            return Ok(Json(json!({"ok":true,"run":run})));
        }
        if child_status.is_finished() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(75)).await;
    }
    Err(deny("未能启动只读恢复，请检查工作区与执行平台"))
}
