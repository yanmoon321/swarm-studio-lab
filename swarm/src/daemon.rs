use super::{read, Config, Result, Route, Swarm};
use crate::control::{self, Input, Recovery};
use crate::store::{Activity, Entry, Store, Summary};
use axum::{
    extract::{Path, State},
    http::{HeaderValue, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse,
    },
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    convert::Infallible,
    fs,
    io::{self, BufReader, Write},
    net::{TcpListener, TcpStream},
    time::Duration,
};
use uuid::Uuid;

#[cfg(test)]
#[path = "review_tests.rs"]
mod review_tests;

pub struct Session {
    seq: usize,
    socket: TcpStream,
    id: String,
    store: Store,
}
impl Session {
    pub fn run_id(&self) -> String {
        self.id.clone()
    }
    pub fn next_seq(&self) -> usize {
        self.seq + 1
    }
    pub fn send(&mut self, msg: &Value) -> Result<()> {
        writeln!(self.socket, "{msg}").map_err(|e| e.to_string())
    }
    pub fn record(&mut self, activity: Activity) -> Result<()> {
        let row = self.store.push(&self.id, activity)?;
        self.seq = row.seq;
        self.send(&json!({"type":"event","row":row}))
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }
}

#[derive(Deserialize)]
struct Hello {
    #[serde(default)]
    board_cursor: bool,
    #[serde(default)]
    executor_prompts: bool,
    #[serde(default)]
    task_v1: bool,
    #[serde(default)]
    publish_guard: bool,
    #[serde(default)]
    role_context: Vec<String>,
    #[serde(default)]
    compact_agy_writers: bool,
    root: Option<String>,
    recovery: Option<Recovery>,
    token: String,
    id: String,
    project: String,
    workspace: String,
    model: Option<String>,
    effort: Option<String>,
    controls: BTreeMap<String, Route>,
    config: Config,
}
fn dispatch(socket: TcpStream, token: &str, store: Store) -> Result<()> {
    socket
        .set_write_timeout(Some(Duration::from_secs(20)))
        .map_err(|e| e.to_string())?;
    let mut input = BufReader::new(socket.try_clone().map_err(|e| e.to_string())?);
    // Windows keeps receive timeouts per handle. Bound only the Hello read.
    input
        .get_ref()
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| e.to_string())?;
    let Hello {
        board_cursor,
        executor_prompts,
        task_v1,
        publish_guard,
        role_context,
        compact_agy_writers,
        token: given,
        root,
        recovery,
        id,
        project,
        workspace,
        model,
        effort,
        controls,
        config,
    } = read(&mut input)?;
    if token != given
        || !control::valid_id(&id)
        || store.contains(&id)
        || recovery.as_ref().is_some_and(|r| {
            publish_guard
                || !control::valid_id(&r.previous)
                || r.board.len() > 128000
                || config.develop
                || config.split.is_some()
                || config.workers.iter().any(|w| !w.files.is_empty())
                || (r.mode == control::Action::Retry && !config.workers.is_empty())
                || store
                    .get(&r.previous)
                    .is_none_or(|rows| !control::can_recover(&rows, r.mode))
        })
        || !(1..=64).contains(&config.budget)
        || !(1..=6).contains(&config.parallel)
    {
        return Err("请求无效".into());
    }
    input
        .get_ref()
        .set_read_timeout(None)
        .map_err(|e| e.to_string())?;
    let (_registration, tx, rx) = store.hub.register(&id, root.as_deref())?;
    std::thread::spawn(move || loop {
        let frame = read::<Value>(&mut input);
        let finished = frame.is_err();
        if tx.send(Input::Frame(frame)).is_err() || finished {
            break;
        }
    });
    let mut engine = Swarm {
        board_cursor,
        executor_prompts,
        task_v1,
        publish_guard,
        role_context,
        compact_agy_writers,
        preparing_review: None,
        recovery,
        applied: Default::default(),
        recent: Default::default(),
        extra: Default::default(),
        work_budget: Default::default(),
        session: Session {
            seq: 1,
            socket,
            id: id.clone(),
            store: store.clone(),
        },
        input: rx,
        routes: controls,
        board: vec![],
        calls: vec![],
        writers: Default::default(),
        budget: config.budget,
        parallel: config.parallel,
        planning_writes: config.split.is_some(),
        develop: config.develop,
    };
    let row = store.push(
        &id,
        Activity::Start {
            id: id.clone(),
            project,
            workspace,
            model,
            effort,
        },
    )?;
    let res = engine
        .session
        .send(&json!({"type":"event","row":row}))
        .and_then(|_| engine.run(config));
    if let Err(message) = res {
        engine.session.record(Activity::Failed { message })?;
    }
    Ok(())
}
async fn runs(State(store): State<Store>) -> std::result::Result<Json<Vec<Summary>>, StatusCode> {
    tokio::task::spawn_blocking(move || Json(store.list()))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}
async fn run(
    State(store): State<Store>,
    Path(id): Path<String>,
) -> std::result::Result<Json<Vec<Entry>>, StatusCode> {
    if id == "demo" {
        return serde_json::from_str(include_str!("../demo.json"))
            .map(Json)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    }
    tokio::task::spawn_blocking(move || store.history(&id))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map(Json)
        .ok_or(StatusCode::NOT_FOUND)
}
async fn events(State(store): State<Store>) -> impl IntoResponse {
    let mut rx = store.tx.subscribe();
    let stream = async_stream::stream! {
        yield Ok::<_,Infallible>(Event::default().event("sync").data("1"));
        loop {
            match rx.recv().await{
                Ok(e)=>yield Ok(Event::default().event("entry").json_data(e).unwrap()),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>yield Ok(Event::default().event("sync").data("1")),
                Err(_)=>break,
            }
        }
    };
    Sse::new(stream).keep_alive(KeepAlive::default())
}

#[tokio::main(worker_threads = 2)]
pub async fn serve() -> io::Result<()> {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() != 4 || args[1] != "serve" {
        return Err(io::Error::other("serve <data> <web-dist>"));
    }
    let dir = std::path::Path::new(&args[2]);
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("daemon.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock)?;
    let store = Store::open(dir)?;
    for item in fs::read_dir(dir)?.flatten() {
        if item
            .file_name()
            .to_str()
            .and_then(|s| s.strip_prefix("starting-"))
            .is_some_and(control::valid_id)
        {
            let _ = fs::remove_file(item.path());
        }
    }
    let port = std::env::var("SWARM_STUDIO_PORT").unwrap_or_else(|_| "43871".into());
    let http = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}")).await?;
    let address = http.local_addr()?.to_string();
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let token = Uuid::new_v4().to_string();
    let endpoint = json!({"address":address,"port":listener.local_addr()?.port(),"token":token,"pid":std::process::id(),"version":1});
    let clients = store.clone();
    let threads = std::sync::Arc::new(tokio::sync::Semaphore::new(32));
    std::thread::spawn(move || {
        for connection in listener.incoming().flatten() {
            let Ok(permit) = threads.clone().try_acquire_owned() else {
                continue;
            };
            let (key, db) = (token.clone(), clients.clone());
            std::thread::spawn(move || {
                let _permit = permit;
                let _ = connection.set_nodelay(true);
                let _ = dispatch(connection, &key, db);
            });
        }
    });
    let app=Router::new()
        .route("/api/v1/session",get(control::session))
        .route("/api/v1/runs/{id}/capabilities",get(control::capabilities))
        .route("/api/v1/runs/{id}/commands",post(control::command))
        .route("/api/v1/runs",get(runs))
        .route("/api/v1/runs/{id}",get(run))
        .route("/api/v1/events",get(events))
        .route("/api/v1/health",get(||async{Json(json!({"version":1,"pid":std::process::id()}))}))
        .fallback_service(tower_http::services::ServeDir::new(&args[3]))
        .with_state(store)
        .layer(axum::middleware::from_fn(move|req:axum::extract::Request,next:axum::middleware::Next|{
            let address=address.clone();
            async move{
                let h=req.headers();
                if h.get("host").and_then(|h|h.to_str().ok())!=Some(&address)
                    || h.get("origin").is_some_and(|o|o!=&format!("http://{address}"))
                    || h.get("sec-fetch-site").is_some_and(|s|s!="same-origin" && s!="none"){
                    return StatusCode::FORBIDDEN.into_response()
                }
                let mut response=next.run(req).await;
                let h=response.headers_mut();
                h.insert("cache-control",HeaderValue::from_static("no-store"));
                h.insert("content-security-policy",HeaderValue::from_static("default-src 'self'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'"));
                h.insert("x-content-type-options",HeaderValue::from_static("nosniff"));
                response
            }
        }));
    fs::write(dir.join("endpoint.tmp"), endpoint.to_string())?;
    fs::rename(dir.join("endpoint.tmp"), dir.join("endpoint.json"))?;
    axum::serve(http, app).await
}
