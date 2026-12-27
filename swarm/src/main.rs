use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
mod actions;
mod control;
mod daemon;
mod publication;
mod role_prompt;
use control::{Action, Command, Input, Intent, Recovery, Work};
mod store;
#[cfg(windows)]
mod sandbox_windows;
use daemon::Session;
use std::io::BufRead;
use store::Activity;

type Result<T> = std::result::Result<T, String>;

const REVIEW_PREPARING: &str = "并行准备验收";
const REVIEW_READY: &str = "候选合并开始";
const REVIEW_RECEIVED: &str = "已接收合并候选与验收证据";
// Limit dispatch deferral to one turn's live-post allowance, even under
// continuous traffic from other workers. This counts frames, not time.
const WAKE_BATCH_LIMIT: usize = 16;

#[derive(Default)]
struct WorkBudget {
    bytes: usize,
    meter_bytes: usize,
    extra_failures: usize,
    // One fixed-size receipt for the released call, independent of diff volume.
    review_receipt: Option<usize>,
}

impl WorkBudget {
    fn retain(&mut self, name: &str, work: &mut Work) -> bool {
        if work.detail.len() > 65536 || work.file.as_ref().is_some_and(|p| p.len() > 1024) {
            return false;
        }
        // Keep accounting bounded and separate. Neither a large diff nor a
        // long stream of snapshots should displace the other evidence.
        if work.kind == control::WorkKind::Run
            && work.file.is_none()
            && (work.detail.starts_with("用量快照 ") || work.detail.starts_with("调用统计 "))
        {
            let bytes = work.detail.len() + 256;
            if self.meter_bytes + bytes > 1_000_000 {
                return false;
            }
            self.meter_bytes += bytes;
            return true;
        }
        if self.bytes < 2_000_000 {
            self.bytes += work.detail.len() + 256;
            return true;
        }
        // Large diffs must not erase the only journal link to a replay case.
        // Bound the reserve too. Its last record prevents unsafe recovery.
        if name != "verifier"
            || work.kind != control::WorkKind::Error
            || !work.detail.starts_with("独立断言 · ")
            || self.extra_failures > 64
        {
            return false;
        }
        self.extra_failures += 1;
        work.file = None;
        if self.extra_failures > 64 || work.detail.len() > 256 {
            work.detail = "独立断言 · 日志超限 · 用例未保存".into();
        }
        true
    }
}

#[derive(Deserialize)]
struct Config {
    goal: String,
    workers: Vec<Assignment>,
    budget: usize,
    parallel: usize,
    split: Option<String>,
    #[serde(default)]
    develop: bool,
    repair_constraints: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize)]
struct Assignment {
    name: String,
    task: String,
    #[serde(default)]
    files: Vec<String>,
}

#[derive(Deserialize)]
struct Plan {
    workers: Vec<Assignment>,
    #[serde(default)]
    constraints: Vec<String>,
}

impl Plan {
    fn constraint_message(&self) -> Result<Option<String>> {
        if self.constraints.is_empty() {
            return Ok(None);
        }
        if self.constraints.len() > 6 {
            return Err("共同约束最多 6 条".into());
        }
        let mut message = String::from("共同约束");
        let mut seen = BTreeSet::new();
        for (index, raw) in self.constraints.iter().enumerate() {
            let text = raw.trim();
            let number = index + 1;
            if text.is_empty()
                || raw.chars().count() > 300
                || raw.contains([
                    '\r', '\n', '\u{b}', '\u{c}', '\u{85}', '\u{2028}', '\u{2029}',
                ])
            {
                return Err(format!("共同约束 K{number} 须为 1 到 300 字的非空单行文本"));
            }
            if !seen.insert(text) {
                return Err(format!("共同约束 K{number} 重复"));
            }
            message.push_str(&format!("\nK{number} {text}"));
        }
        Ok(Some(message))
    }
}

#[derive(Deserialize)]
struct Reply {
    message: String,
    to: Vec<String>,
    blocked: bool,
    intent: Option<Intent>,
    #[serde(rename = "replyTo")]
    reply_to: Option<usize>,
}

#[derive(Deserialize)]
struct Abort {
    abort: String,
}
#[derive(Deserialize)]
struct Completion {
    id: usize,
    revisit: Option<String>,
    output: Option<String>,
    post: Option<Reply>,
    seen: Option<usize>,
    work: Option<Work>,
}

impl Completion {
    fn work_only(&self) -> bool {
        self.work.is_some()
            && self.output.is_none()
            && self.revisit.is_none()
            && self.post.is_none()
            && self.seen.is_none()
    }
}

#[derive(Deserialize, Clone)]
struct Route {
    model: Option<String>,
    effort: Option<String>,
    provider: String,
    limit: usize,
}

#[derive(Default)]
struct Team {
    paused: BTreeSet<String>,
    retired: BTreeSet<String>,
    mentions: BTreeMap<String, usize>,
    blocked: BTreeSet<String>,
    verify_again: bool,
    names: BTreeSet<String>,
    active: BTreeSet<String>,
    pending: BTreeSet<String>,
    // Remaining nonblocking reads before dispatching an idle recipient.
    wake_batch: Option<usize>,
    routes: BTreeMap<String, Route>,
}

impl Team {
    fn new(workers: &[Assignment]) -> Result<Self> {
        let mut team = Self::default();
        if !(2..=6).contains(&workers.len())
            && !(workers.len() == 1 && !workers[0].files.is_empty())
        {
            return Err("需要 2 到 6 名成员".into());
        }
        for w in workers {
            if !w.name.starts_with(|c: char| c.is_ascii_lowercase())
                || w.name.len() > 32
                || !w
                    .name
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_-".contains(&c))
                || ["coordinator", "verifier", "monitor", "all", "user"].contains(&w.name.as_str())
                || !team.names.insert(w.name.clone())
                || w.task.trim().is_empty()
            {
                return Err(format!("成员名重复、无效或职责为空 @{}", w.name));
            }
        }
        team.pending.clone_from(&team.names);
        Ok(team)
    }

    // Never delay an initial assignment to fit the reviewer. An added reader
    // borrows its provider, so it must also be able to run while review waits.
    fn has_review_slot(&self, parallel: usize, reviewer: &Route) -> bool {
        let mut same = self
            .routes
            .values()
            .filter(|r| r.provider == reviewer.provider);
        let count = same.clone().count();
        self.active.len() == self.names.len()
            && self.active.len() < parallel
            && reviewer.limit > count.max(1)
            // A capacity change between hello and allocation would leave a
            // newly added reader using a different limit. Fall back to serial.
            && same.all(|r| r.limit == reviewer.limit)
    }

    // A post arriving during a turn must wake the recipient again after that turn.
    // Multiple unread mentions are served by the same new board snapshot.
    fn ready(&mut self, parallel: usize, preparing: Option<&str>) -> Vec<String> {
        let free = parallel.saturating_sub(self.active.len() + usize::from(preparing.is_some()));
        let mut next: Vec<String> = vec![];
        for name in self.pending.difference(&self.active) {
            if self.paused.contains(name) || self.retired.contains(name) {
                continue;
            }
            if next.len() >= free {
                break;
            }
            if let Some(route) = self.routes.get(name) {
                let busy = self
                    .active
                    .iter()
                    .chain(next.iter())
                    .filter(|other| self.routes[*other].provider == route.provider)
                    .count();
                if busy + usize::from(preparing == Some(route.provider.as_str())) >= route.limit {
                    continue;
                }
            }
            next.push(name.clone());
        }
        for name in &next {
            self.pending.remove(name);
            self.mentions.remove(name);
            self.active.insert(name.clone());
        }
        next
    }

    fn route(&mut self, from: &str, to: &[String]) -> Result<()> {
        for name in to {
            if self.retired.contains(name) {
                continue;
            }
            if name == "all" {
                self.pending.extend(
                    self.names
                        .iter()
                        .filter(|n| *n != from && !self.retired.contains(*n))
                        .cloned(),
                );
                continue;
            }
            if name == from || !self.names.contains(name) {
                return Err(format!("@{from} 的收件人无效 @{name}"));
            }
            self.pending.insert(name.clone());
        }
        Ok(())
    }
    fn finish(&mut self, from: &str, to: &[String]) -> Result<()> {
        if from != "verifier" && !self.active.remove(from) {
            return Err(format!("非活动成员 @{from}"));
        }
        self.route(from, to)
    }
}

struct Swarm {
    session: Session,
    routes: BTreeMap<String, Route>,
    input: std::sync::mpsc::Receiver<Input>,
    recovery: Option<Recovery>,
    applied: BTreeMap<String, Command>,
    recent: BTreeMap<(String, String), (Intent, String, Option<usize>)>,
    extra: BTreeSet<String>,
    work_budget: WorkBudget,
    board_cursor: bool,
    // Only the executor knows the final tool set and response schema.
    executor_prompts: bool,
    task_v1: bool,
    publish_guard: bool,
    // Only these built-in transports opted into role-specific rendering.
    role_context: Vec<String>,
    compact_agy_writers: bool,
    preparing_review: Option<usize>,
    board: Vec<Value>,
    calls: Vec<Option<String>>,
    budget: usize,
    writers: BTreeSet<String>,
    parallel: usize,
    planning_writes: bool,
    develop: bool,
}

fn read<T: serde::de::DeserializeOwned>(input: &mut impl BufRead) -> Result<T> {
    let mut line = String::new();
    use std::io::Read;
    if input
        .take(4 * 1024 * 1024)
        .read_line(&mut line)
        .map_err(|e| e.to_string())?
        == 0
    {
        return Err("平台执行器断开连接".into());
    }
    if let Ok(abort) = serde_json::from_str::<Abort>(&line) {
        return Err(abort.abort);
    }

    serde_json::from_str(&line).map_err(|e| format!("执行器协议异常 {e}"))
}

impl Swarm {
    fn post(&mut self, from: &str, to: &[String], message: &str) -> Result<()> {
        let intent = match from {
            "coordinator" => Intent::Assign,
            "user" => Intent::Request,
            "verifier" if !to.is_empty() => Intent::Review,
            _ if to.is_empty() => Intent::Return,
            _ => Intent::Info,
        };
        self.publish(from, to, message, intent, None)
    }
    fn publish(
        &mut self,
        from: &str,
        to: &[String],
        message: &str,
        intent: Intent,
        reply_to: Option<usize>,
    ) -> Result<()> {
        if message.trim().is_empty() || message.chars().count() > 8000 {
            return Err(format!("@{from} 消息为空或超过 8000 字"));
        }
        let post = json!({"type":"post","from":from,"to":to,"message":message,"intent":intent,"replyTo":reply_to,"seq":self.session.next_seq()});
        self.session.record(Activity::Post {
            intent: Some(intent),
            reply_to,
            from: from.into(),
            to: to.to_vec(),
            message: message.into(),
        })?;
        self.board.push(post);
        Ok(())
    }

    fn start(&mut self, name: &str) -> Result<()> {
        let id = self.calls.len();
        let early = self.preparing_review == Some(id);
        if id >= self.budget {
            return Err(format!(
                "已达 {} 次调用上限，仍有待处理消息或尚未验证",
                self.budget
            ));
        }
        // A later review can legitimately find the same defect.
        self.recent.retain(|(sender, _), _| sender != name);
        self.calls.push(Some(name.into()));
        let route = self.routes.get(name).ok_or("缺少平台分配")?;
        self.session.record(Activity::Active {
            id,
            name: name.into(),
            provider: route.provider.clone(),
            model: route.model.clone(),
            effort: route.effort.clone(),
        })?;
        let mut call = json!({"type":"call","id":id,"name":name,"provider":route.provider,"model":route.model,"effort":route.effort,"extra":self.extra.contains(name)});
        if self.task_v1 && self.board_cursor {
            // The assignment is already in the ordered journal. Do not copy its
            // text, infer tools or specify a response format in the scheduler.
            let kind = match name {
                "coordinator" if self.develop => "develop",
                "coordinator" if self.planning_writes => "split",
                "coordinator" => "plan",
                "verifier" => "review",
                _ if self.writers.contains(name) => "author",
                _ => "reader",
            };
            call["task"] = json!({"version":1,"kind":kind});
        } else {
            call["prompt"] = json!(self.legacy_prompt(name, early, route));
        }
        if self.board_cursor {
            call["boardSize"] = json!(self.board.len());
        }
        if early {
            call["earlyReview"] = json!(true);
            self.review_marker(REVIEW_PREPARING)?;
        }
        self.session.send(&call)
    }

    fn review_marker(&mut self, detail: &str) -> Result<()> {
        self.session.record(Activity::Work {
            name: "verifier".into(),
            kind: control::WorkKind::Review,
            detail: detail.into(),
            file: None,
        })
    }

    // Read only what is already queued. Keep the ordinary frame handler as the
    // single place that validates, records and acknowledges each item. A frame
    // for the next call or a control change is a dispatch boundary.
    fn queued_wake(&mut self, team: &mut Team) -> Result<Option<Input>> {
        let Some(left) = team.wake_batch else {
            return Ok(None);
        };
        let next = if left > 0 {
            self.input.try_recv().ok()
        } else {
            None
        };
        let join = match &next {
            Some(Input::Control(c, _)) => {
                c.action == Action::Send && team.pending.contains(&c.target)
            }
            Some(Input::Frame(Ok(frame))) => frame["id"]
                .as_u64()
                .and_then(|id| usize::try_from(id).ok())
                .and_then(|id| self.calls.get(id)?.as_ref())
                .is_some_and(|name| team.active.contains(name)),
            _ => false,
        };
        if join {
            team.wake_batch = Some(left - 1);
        } else {
            self.dispatch_ready(team)?;
        }
        Ok(next)
    }

    fn frame(&mut self, mut team: Option<&mut Team>, accept: bool) -> Result<Option<Value>> {
        loop {
            let queued = match team.as_deref_mut() {
                Some(t) => self.queued_wake(t)?,
                None => None,
            };
            match queued.map_or_else(
                || {
                    self.input
                        .recv_timeout(std::time::Duration::from_secs(1800))
                },
                Ok,
            ) {
                Ok(Input::Frame(frame)) => return frame.map(Some),
                Ok(Input::Control(c, answer)) => {
                    if answer.is_closed() {
                        continue;
                    }
                    let res = if accept {
                        self.apply(team.as_deref_mut(), c)
                    } else {
                        Err("正在提交交接，请稍后再试".into())
                    };
                    let accepted = res.is_ok();
                    let _ = answer.send(res);
                    if accepted {
                        return Ok(None);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    if team
                        .as_ref()
                        .is_some_and(|t| !t.paused.is_empty() && t.active.is_empty()) =>
                {
                    return Err("暂停已超时，保留工作现场".into())
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err("执行器断开".into()),
            }
        }
    }
    fn read_frame<T: serde::de::DeserializeOwned>(&mut self) -> Result<T> {
        serde_json::from_value(self.frame(None, false)?.unwrap()).map_err(|e| e.to_string())
    }
    fn receive(&mut self, mut team: Option<&mut Team>) -> Result<(String, String)> {
        loop {
            let Some(frame) = self.frame(team.as_deref_mut(), true)? else {
                if let Some(group) = team.as_deref_mut() {
                    self.advance(group)?;
                }
                continue;
            };
            let c: Completion = serde_json::from_value(frame).map_err(|e| e.to_string())?;
            if self.preparing_review == Some(c.id) && !c.work_only() {
                return Err("验收准备期间只接受工作记录".into());
            }
            let slot = self
                .calls
                .get_mut(c.id)
                .filter(|v| v.is_some())
                .ok_or_else(|| format!("未知或重复的回执 {}", c.id))?;
            if let Some(work) = &c.work {
                if work.kind == control::WorkKind::Review
                    && work.detail.starts_with(publication::INTENT)
                {
                    return Err("发布意图仅由调度器记录".into());
                }
                if work.kind == control::WorkKind::Review && work.detail == REVIEW_RECEIVED {
                    if !c.work_only()
                        || work.file.is_some()
                        || slot.as_deref() != Some("verifier")
                        || self.work_budget.review_receipt != Some(c.id)
                    {
                        return Err("候选接收记录无效或重复".into());
                    }
                    self.work_budget.review_receipt = None;
                    self.review_marker(REVIEW_RECEIVED)?;
                    continue;
                }
            }
            // A released verifier must acknowledge the exact candidate before
            // it may complete, request a retry, or hand off a defect.
            if self.work_budget.review_receipt == Some(c.id) && !c.work_only() {
                return Err("缺少本轮候选接收记录".into());
            }
            // An adapter-level evidence gap is not a message from the model.
            // Return through the normal scheduler so pauses, limits and any
            // concurrent request to the same author still apply.
            if let Some(note) = c.revisit {
                let name = slot.take().unwrap();
                let group = team.as_deref_mut().ok_or("协调阶段不能补查")?;
                if note.trim().is_empty() || note.len() > 4096 || c.output.is_some() {
                    return Err("补查原因无效".into());
                }
                if name != "verifier" {
                    if !self.writers.contains(&name) {
                        return Err("补查仅限开发成员和验收者".into());
                    }
                    group.finish(&name, &[])?;
                    group.pending.insert(name.clone());
                } else {
                    // This turn is already being replaced with a fresh review.
                    group.verify_again = false;
                }
                self.session.record(Activity::Idle {
                    name: name.clone(),
                    blocked: false,
                })?;
                self.post("monitor", &[name], &note)?;
                self.advance(group)?;
                continue;
            }
            if let Some(output) = c.output {
                return Ok((slot.take().unwrap(), output));
            }
            let name = slot.as_ref().unwrap().clone();
            if let Some(mut work) = c.work {
                if name == "verifier"
                    && work.kind == control::WorkKind::Review
                    && matches!(work.detail.as_str(), REVIEW_PREPARING | REVIEW_READY)
                {
                    return Err("验收阶段标记仅由调度器发布".into());
                }
                if self.work_budget.retain(&name, &mut work) {
                    self.session.record(Activity::Work {
                        name,
                        kind: work.kind,
                        detail: work.detail,
                        file: work.file,
                    })?;
                }
                continue;
            }
            let group = team.as_deref_mut().ok_or("计划阶段不接收成员消息")?;
            if !group.active.contains(&name) {
                return Err("该成员没有活动轮次".into());
            }
            if let Some(post) = c.post {
                self.deliver(group, &name, post)?;
                self.launch_ready(group)?;
            } else if let Some(seen) = c.seen {
                if let Some(row) = seen.checked_sub(1).and_then(|i| self.board.get(i)) {
                    self.session.record(Activity::Seen {
                        name: name.clone(),
                        through: row["seq"].as_u64().unwrap() as usize,
                    })?;
                }
                if seen <= self.board.len() && group.mentions.get(&name).is_some_and(|i| *i <= seen)
                {
                    group.pending.remove(&name);
                    group.mentions.remove(&name);
                }
            } else {
                return Err("缺少回执或消息".into());
            }
        }
    }

    fn launch_ready(&mut self, team: &mut Team) -> Result<()> {
        // One launch includes every pending post in its board snapshot. Let a
        // burst for an idle member reach the board first. Initial allocation
        // has no mentions. Further posts never reset the allowance.
        if team.pending.iter().any(|n| {
            team.mentions.contains_key(n) && !team.active.contains(n) && !team.paused.contains(n)
        }) {
            team.wake_batch.get_or_insert(WAKE_BATCH_LIMIT);
            return Ok(());
        }
        self.dispatch_ready(team)
    }

    fn dispatch_ready(&mut self, team: &mut Team) -> Result<()> {
        team.wake_batch = None;
        let reserved = self
            .preparing_review
            .map(|_| self.routes["verifier"].provider.as_str());
        let ready = team.ready(self.parallel, reserved);
        if self.calls_with_review(team) + ready.len() > self.budget {
            return Err("调用上限不足以完成补查和验证".into());
        }
        for name in ready {
            self.start(&name)?;
        }
        Ok(())
    }

    // A prepared call already paid for the first review. A model change
    // during that call still needs a fresh review under the selected model.
    fn calls_with_review(&self, team: &Team) -> usize {
        self.calls.len() + usize::from(self.preparing_review.is_none() || team.verify_again)
    }

    // Normal replies, evidence rechecks and panel controls share one barrier.
    fn advance(&mut self, team: &mut Team) -> Result<()> {
        if self.verifying() {
            return Ok(());
        }
        self.launch_ready(team)?;
        if !team.active.is_empty() || !team.paused.is_empty() || !team.pending.is_empty() {
            return Ok(());
        }
        if !team.blocked.is_empty() {
            self.post(
                "monitor",
                &["verifier".into()],
                &format!(
                    "以下成员仍有阻塞 {:?}。请核实并点名需要返工的成员，无法解决时报告受阻。",
                    team.blocked
                ),
            )?;
        }
        if let Some(id) = self.preparing_review.take() {
            self.review_marker(REVIEW_READY)?;
            self.session.send(&json!({
                "type": "reviewReady", "id": id, "boardSize": self.board.len()
            }))?;
            self.work_budget.review_receipt = Some(id);
            Ok(())
        } else {
            self.start("verifier")
        }
    }

    fn run(&mut self, config: Config) -> Result<()> {
        self.post("user", &[], &config.goal)?;
        if let Some(r) = &self.recovery {
            self.session.record(Activity::Control {
                name: "coordinator".into(),
                action: r.mode,
                value: r.previous.clone(),
                id: self.session.run_id(),
            })?;
        }
        if let Some(task) = &config.split {
            self.post("user", &[], task)?;
        }
        let automatic = self.develop
            && config.split.is_none()
            && config.workers.is_empty()
            && config.repair_constraints.is_none()
            && self.recovery.is_none();
        let readonly_plan = !self.develop && config.split.is_none() && config.workers.is_empty();
        let mut workers = config.workers;
        let mut constraints = None;
        if let Some(rules) = config.repair_constraints {
            if !self.develop
                || config.split.is_some()
                || self.recovery.is_some()
                || workers.is_empty()
                || workers.iter().any(|w| w.files.is_empty())
            {
                return Err("返工分配无效".into());
            }
            constraints = Plan {
                workers: Vec::new(),
                constraints: rules,
            }
            .constraint_message()?;
            if constraints.is_none() {
                return Err("返工缺少共同约束".into());
            }
        }
        let retry = self
            .recovery
            .as_ref()
            .is_some_and(|r| r.mode == Action::Retry);
        if workers.is_empty() && !retry {
            self.start("coordinator")?;
            let (_, plan) = self.receive(None)?;
            self.session.record(Activity::Idle {
                name: "coordinator".into(),
                blocked: false,
            })?;
            let plan: Plan =
                serde_json::from_str(&plan).map_err(|e| format!("拆分结果无效 {e}"))?;
            if self.develop || self.planning_writes {
                constraints = plan.constraint_message()?;
            }
            workers = plan.workers;
        }
        let mut team = if retry {
            Team::default()
        } else {
            Team::new(&workers)?
        };
        if readonly_plan && workers.iter().any(|w| !w.files.is_empty()) {
            return Err("只读委派不能分配写入".into());
        }
        if self.publish_guard && workers.iter().all(|w| w.files.is_empty()) {
            return Err("只读运行不能申请发布".into());
        }
        if self.calls.len() + workers.len() + 1 > self.budget {
            return Err("调用上限不足以运行全部成员和验证者".into());
        }
        self.session
            .send(&json!({"type":"team","workers":workers}))?;
        // The host resolves the local execution policy, never the model.
        #[derive(Deserialize)]
        struct Allocation {
            routes: BTreeMap<String, Route>,
            receipts: Vec<Activity>,
            #[serde(default, rename = "prepareReview")]
            prepare_review: bool,
        }
        let allocation: Allocation = self.read_frame()?;
        team.routes = allocation.routes;
        if team.routes.keys().ne(team.names.iter())
            || team
                .routes
                .values()
                .any(|r| r.provider.is_empty() || r.limit == 0)
        {
            return Err("团队平台分配无效".into());
        }
        if self.publish_guard {
            publication::check_receipts(&workers, &allocation.receipts)?;
        }
        for receipt in allocation.receipts {
            match &receipt {
                Activity::Receipt { name, provider, .. }
                    if team
                        .routes
                        .get(name)
                        .is_some_and(|r| r.provider == *provider) =>
                {
                    self.session.record(receipt)?
                }
                _ => return Err("无效的派发回执".into()),
            }
        }
        self.routes.extend(team.routes.iter().map(|(k, v)| {
            (
                k.clone(),
                Route {
                    provider: v.provider.clone(),
                    limit: v.limit,
                    model: v.model.clone(),
                    effort: v.effort.clone(),
                },
            )
        }));
        if let Some(message) = constraints {
            // The board reaches all current and future turns without scheduling any work.
            self.publish("coordinator", &[], &message, Intent::Info, None)?;
        }
        for w in workers {
            let task = if w.files.is_empty() {
                format!("只读 {}", w.task)
            } else {
                self.writers.insert(w.name.clone());
                format!(
                    "开发 {}。仅负责 {}",
                    w.task.trim_end_matches('。'),
                    w.files.join("、")
                )
            };
            let provider = &team.routes[&w.name].provider;
            self.post(
                "coordinator",
                &[w.name],
                &format!("平台 {provider}。{task}"),
            )?;
        }
        let mut prepare =
            automatic && self.board_cursor && allocation.prepare_review && !self.writers.is_empty();
        loop {
            self.advance(&mut team)?;
            if prepare {
                prepare = false;
                if self
                    .routes
                    .get("verifier")
                    .is_some_and(|r| team.has_review_slot(self.parallel, r))
                {
                    self.preparing_review = Some(self.calls.len());
                    self.start("verifier")?;
                }
            }
            let (name, raw) = self.receive(Some(&mut team))?;
            let reply: Reply =
                serde_json::from_str(&raw).map_err(|e| format!("@{name} 回执无效 {e}"))?;
            self.session.record(Activity::Idle {
                name: name.clone(),
                blocked: reply.blocked,
            })?;
            let mut reply = reply;
            let to = &mut reply.to;
            for target in to.iter_mut() {
                if let Some(rest) = target.strip_prefix('@') {
                    *target = rest.into();
                }
            }
            if name == "verifier" {
                if team.verify_again || !team.pending.is_empty() || !team.paused.is_empty() {
                    team.verify_again = false;
                    self.publish(
                        "verifier",
                        &[],
                        "验收期间有新要求，待更新后复验。",
                        Intent::Info,
                        None,
                    )?;
                    continue;
                }
                if reply.blocked && to.is_empty() {
                    self.post(&name, &[], &reply.message)?;
                    return Err("验证未通过，请核对消息板".into());
                }
                if to.is_empty() {
                    if !team.blocked.is_empty() {
                        return Err(format!(
                            "仍有未解决的成员阻塞 {:?}，不能确认完成",
                            team.blocked
                        ));
                    }
                    self.post(&name, &[], &reply.message)?;
                    return self.seal();
                }
            }
            if name != "verifier" {
                if reply.blocked && !team.retired.contains(&name) {
                    team.blocked.insert(name.clone());
                } else {
                    team.blocked.remove(&name);
                }
                team.finish(&name, &[])?;
            }
            self.deliver(&mut team, &name, reply)?;
        }
    }
}

fn main() -> std::io::Result<()> {
    #[cfg(windows)]
    if std::env::args().nth(1).as_deref() == Some("sandbox-windows") {
        let code = sandbox_windows::launch().unwrap_or_else(|_| {
            eprintln!("Windows sandbox unavailable");
            125
        });
        std::process::exit(code);
    }
    if std::env::args().nth(1).as_deref() == Some("types") {
        print!("{}", store::bindings());
        return Ok(());
    }
    daemon::serve()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accounting_has_a_separate_bounded_budget() {
        let mut budget = WorkBudget::default();
        let mut event = Work {
            kind: control::WorkKind::Run,
            detail: "用量快照 {}".into(),
            file: None,
        };
        assert!(budget.retain("writer", &mut event));
        assert_eq!(budget.bytes, 0);
        budget.bytes = 2_000_000;
        event.detail = "调用统计 {}".into();
        assert!(budget.retain("verifier", &mut event));
        budget.meter_bytes = 1_000_000;
        assert!(!budget.retain("writer", &mut event));
        event.kind = control::WorkKind::Error;
        event.detail = "独立断言 · 复验".into();
        assert!(budget.retain("verifier", &mut event));
    }

    #[test]
    fn diffs_cannot_displace_replay_receipts() {
        let mut budget = WorkBudget::default();
        let mut event = Work {
            kind: control::WorkKind::Diff,
            detail: "a".repeat(16384),
            file: None,
        };
        for _ in 0..128 {
            budget.retain("writer", &mut event);
        }
        assert!(!budget.retain("verifier", &mut event));
        event.kind = control::WorkKind::Error;
        event.detail = format!("独立断言 · 复验#{}", "b".repeat(64));
        assert!(!budget.retain("writer", &mut event));
        for _ in 0..64 {
            assert!(budget.retain("verifier", &mut event));
            assert!(event.detail.contains("复验#"));
        }
        assert!(budget.retain("verifier", &mut event));
        assert!(event.detail.ends_with(" · 用例未保存"));
        assert!(!budget.retain("verifier", &mut event));
    }

    #[test]
    fn legacy_plan_has_no_constraint_post() {
        let plan: Plan = serde_json::from_str(r#"{"workers":[]}"#).unwrap();
        assert_eq!(plan.constraint_message().unwrap(), None);
    }

    #[test]
    fn constraints_form_one_ordered_board_message() {
        let plan: Plan = serde_json::from_value(json!({
            "workers": [],
            "constraints": [" 每次只更新一次 ", "合计与明细一致"]
        }))
        .unwrap();
        assert_eq!(
            plan.constraint_message().unwrap().as_deref(),
            Some("共同约束\nK1 每次只更新一次\nK2 合计与明细一致")
        );
    }

    #[test]
    fn constraints_count_unicode_characters_and_reject_ambiguous_lines() {
        let mut plan = Plan {
            workers: vec![],
            constraints: (0..6)
                .map(|i| format!("{}{}", "界".repeat(299), i))
                .collect(),
        };
        assert!(plan
            .constraint_message()
            .unwrap()
            .unwrap()
            .contains("\nK6 "));
        plan.constraints.push("额外一项".into());
        assert!(plan.constraint_message().is_err());
        for invalid in [
            vec!["界".repeat(301)],
            vec![" \t ".into()],
            vec!["重复".into(), " 重复 ".into()],
            vec!["跨行\nK2 伪造".into()],
            vec!["跨行\r".into()],
            vec!["跨行\u{2028}内容".into()],
        ] {
            plan.constraints = invalid;
            assert!(plan.constraint_message().is_err());
        }
    }

    fn team() -> Team {
        Team::new(&["a", "b", "c"].map(|name| Assignment {
            name: name.into(),
            task: "check".into(),
            files: vec![],
        }))
        .unwrap()
    }

    #[test]
    fn preparation_cannot_displace_workers_or_exceed_platform_limits_on_add() {
        let mut t = team();
        let mut route = Route {
            provider: "one".into(),
            limit: 4,
            model: None,
            effort: None,
        };
        for name in &t.names {
            t.routes.insert(name.clone(), route.clone());
        }
        assert!(!t.has_review_slot(6, &route));
        assert_eq!(t.ready(4, None), ["a", "b", "c"]);
        assert!(!t.has_review_slot(3, &route));
        assert!(t.has_review_slot(4, &route));
        route.limit = 5;
        assert!(!t.has_review_slot(6, &route));
        route.limit = 3;
        assert!(!t.has_review_slot(6, &route));
        route.provider = "other".into();
        route.limit = 1;
        assert!(!t.has_review_slot(6, &route));
        route.limit = 2;
        assert!(t.has_review_slot(4, &route));
        for name in ["d", "e"] {
            t.names.insert(name.into());
            t.routes.insert(name.into(), route.clone());
            t.pending.insert(name.into());
        }
        assert!(t.ready(4, Some("other")).is_empty());
        assert_eq!(t.ready(6, Some("other")), ["d"]);
        t.finish("d", &[]).unwrap();
        assert_eq!(t.ready(6, Some("other")), ["e"]);
    }

    #[test]
    fn preparation_disallows_replies_mail_and_rechecks_even_in_work_frames() {
        let work = json!({"id": 3, "work":{"kind":"read","detail":"准备独立断言"}});
        let allowed = |v| serde_json::from_value::<Completion>(v).unwrap().work_only();
        assert!(allowed(work.clone()));
        for (field, value) in [
            ("output", json!("{}")),
            ("seen", json!(0)),
            ("revisit", json!("again")),
            ("post", json!({"message":"send","blocked":false,"to":[]})),
        ] {
            let mut frame = work.clone();
            frame[field] = value;
            assert!(!allowed(frame));
        }
    }

    #[test]
    fn a_busy_provider_does_not_block_other_platforms() {
        let mut t = team();
        for (name, provider) in [("a", "one"), ("b", "one"), ("c", "two")] {
            t.routes.insert(
                name.into(),
                Route {
                    provider: provider.into(),
                    limit: 1,
                    model: None,
                    effort: None,
                },
            );
        }
        assert_eq!(t.ready(3, None), ["a", "c"]);
        t.finish("a", &[]).unwrap();
        assert_eq!(t.ready(3, None), ["b"]);
        t.finish("c", &["a".into()]).unwrap();
        assert!(t.ready(3, None).is_empty());
        t.finish("b", &[]).unwrap();
        assert_eq!(t.ready(3, None), ["a"]);
    }

    #[test]
    fn mentions_during_active_turn_coalesce_without_being_lost() {
        let mut t = team();
        assert_eq!(t.ready(3, None), ["a", "b", "c"]);
        for name in ["a", "c"] {
            t.finish(name, &["b".into()]).unwrap();
            assert!(t.ready(3, None).is_empty());
        }
        t.finish("b", &[]).unwrap();
        assert_eq!(t.ready(3, None), ["b"]);
        t.finish("b", &[]).unwrap();
        assert!(t.ready(3, None).is_empty());
    }

    #[test]
    fn broadcast_excludes_sender_and_deduplicates_direct_mentions() {
        let mut t = team();
        t.ready(3, None);
        t.finish("b", &[]).unwrap();
        t.finish("c", &[]).unwrap();
        t.route("a", &["all".into(), "b".into()]).unwrap();
        assert_eq!(t.ready(3, None), ["b", "c"]);
        t.finish("a", &[]).unwrap();
        assert!(t.ready(3, None).is_empty());
    }

    #[test]
    fn limited_parallelism_and_targeted_recheck() {
        let mut t = team();
        assert_eq!(t.ready(2, None), ["a", "b"]);
        t.finish("b", &[]).unwrap();
        assert_eq!(t.ready(2, None), ["c"]);
        t.finish("a", &[]).unwrap();
        t.finish("c", &[]).unwrap();
        t.finish("verifier", &["c".into()]).unwrap();
        assert_eq!(t.ready(2, None), ["c"]);
    }

    #[test]
    fn no_self_dispatch_or_escalation_to_writer() {
        for target in ["a", "unknown", "builder", "coordinator", "verifier"] {
            let mut t = team();
            t.ready(3, None);
            assert!(t.finish("a", &[target.into()]).is_err());
        }
    }
}
