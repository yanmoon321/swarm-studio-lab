use crate::{control::member_name, Action, Activity, Command, Intent, Reply, Result, Swarm, Team};

fn valid_model(model: &str) -> bool {
    model.len() <= 120
        && model
            .as_bytes()
            .first()
            .is_some_and(|x| x.is_ascii_alphanumeric())
        && model
            .bytes()
            .all(|x| x.is_ascii_alphanumeric() || b"_./:-".contains(&x))
        && !model.contains("..")
        && !model.contains("//")
}
impl Swarm {
    pub(super) fn verifying(&self) -> bool {
        self.preparing_review.is_none()
            && self.calls.iter().any(|n| n.as_deref() == Some("verifier"))
    }
    fn has_post(&self, seq: usize) -> bool {
        self.board
            .iter()
            .any(|row| row["seq"].as_u64() == Some(seq as u64))
    }
    pub(super) fn deliver(&mut self, team: &mut Team, from: &str, mut r: Reply) -> Result<()> {
        for target in &mut r.to {
            *target = target.trim_start_matches('@').into();
        }
        r.to.sort();
        r.to.dedup();
        let kind = if from == "verifier" {
            Intent::Review
        } else {
            r.intent.unwrap_or(if r.to.is_empty() {
                Intent::Return
            } else {
                Intent::Request
            })
        };
        let reply = r.reply_to.filter(|seq| self.has_post(*seq));
        let wake = matches!(
            kind,
            Intent::Question
                | Intent::Request
                | Intent::Handoff
                | Intent::Review
                | Intent::Reply
                | Intent::Return
        );
        if r.blocked {
            r.message = format!("[受阻] {}", r.message);
        }
        if r.to
            .iter()
            .any(|n| n == from || (n != "all" && !team.names.contains(n)))
        {
            return Err(format!("@{from} 的收件人无效"));
        }
        // A broadcast and a direct mention can reach the same recipient.
        let broadcast = r.to.iter().any(|n| n == "all");
        if broadcast {
            r.to = team
                .names
                .difference(&team.retired)
                .filter(|n| *n != from)
                .cloned()
                .collect();
        }
        let mut fresh = Vec::new();
        for name in &r.to {
            let key = (from.to_owned(), name.clone());
            let value = (kind, r.message.trim().to_owned(), reply);
            if self.recent.get(&key) != Some(&value) {
                self.recent.insert(key, value);
                fresh.push(name.clone());
            }
        }
        if !r.to.is_empty() && fresh.is_empty() {
            return Ok(());
        }
        if broadcast && !fresh.is_empty() && fresh.len() == r.to.len() {
            fresh = vec!["all".into()];
        }
        self.publish(from, &fresh, &r.message, kind, reply)?;
        if wake {
            team.route(from, &fresh)?;
            for n in &team.pending {
                if fresh.contains(n) || (n != from && fresh.iter().any(|x| x == "all")) {
                    team.mentions.insert(n.clone(), self.board.len());
                }
            }
        }
        Ok(())
    }
    pub(super) fn apply(&mut self, team: Option<&mut Team>, cmd: Command) -> Result<()> {
        if let Some(prev) = self.applied.get(&cmd.id) {
            return if *prev == cmd {
                Ok(())
            } else {
                Err("请求编号冲突".into())
            };
        }
        let target = &cmd.target;
        let value = cmd.value.trim();
        if self.applied.len() >= 500 {
            return Err("单次会话操作过多".into());
        }
        if cmd.reply_to.is_some_and(|id| !self.has_post(id)) {
            return Err("回复的消息不存在".into());
        }
        if matches!(cmd.action, Action::Send | Action::Add) && value.is_empty() {
            return Err("内容不能为空".into());
        }
        // The early reviewer was already reserved by the ordinary scheduler.
        if self.calls.len() >= self.budget
            && self.preparing_review.is_none()
            && !matches!(cmd.action, Action::Resume | Action::Remove)
        {
            return Err("会话调用额度已用完".into());
        }
        if let Some(t) = team {
            if t.retired.contains(target) {
                return Err("该成员已经移除".into());
            }
            let is_worker = t.names.contains(target);
            if !is_worker
                && !matches!(target.as_str(), "coordinator" | "verifier")
                && cmd.action != Action::Add
            {
                return Err("找不到成员".into());
            }
            let busy = self.verifying();
            match cmd.action {
                Action::Send => {
                    if target == "verifier" {
                        t.verify_again |= busy;
                    } else if target == "coordinator" {
                        // The coordinator's board is shared. Forward changed constraints to all workers.
                        let names = t.names.difference(&t.retired).cloned().collect::<Vec<_>>();
                        self.can_wake(t, &names)?;
                        for name in names {
                            t.pending.insert(name.clone());
                            t.mentions.insert(name, self.board.len() + 1);
                        }
                        t.verify_again |= busy;
                    } else {
                        self.can_wake(t, std::slice::from_ref(target))?;
                        t.pending.insert(target.clone());
                        t.mentions.insert(target.clone(), self.board.len() + 1);
                    }
                }
                Action::Pause if is_worker => {
                    t.paused.insert(target.clone());
                }
                Action::Resume if is_worker => {
                    t.paused.remove(target);
                }
                Action::Remove if is_worker => {
                    if self.writers.contains(target) {
                        return Err("写入成员须保留以完成归属校验".into());
                    }
                    t.retired.insert(target.clone());
                    t.pending.remove(target);
                    t.paused.remove(target);
                    t.blocked.remove(target);
                }
                Action::Model if is_worker || target == "verifier" => {
                    if !valid_model(value) {
                        return Err("模型标识无效".into());
                    }
                    if target == "verifier"
                        && self.preparing_review.is_some()
                        && self.calls.len() + t.pending.len() + 1 > self.budget
                    {
                        return Err("剩余轮次不足以切换验收模型并复验".into());
                    }
                    let route = self.routes.get_mut(target).ok_or("成员尚未分配")?;
                    route.model = Some(value.into());
                    if target == "verifier" && (busy || self.preparing_review.is_some()) {
                        t.verify_again = true;
                    }
                }
                Action::Add => {
                    if self
                        .recovery
                        .as_ref()
                        .is_some_and(|r| r.mode == Action::Retry)
                    {
                        return Err("仅验收会话不能增员".into());
                    }
                    if !member_name(target)
                        || is_worker
                        || t.names.difference(&t.retired).count() >= 6
                    {
                        return Err("请使用新的成员名，工作成员上限为 6".into());
                    }
                    self.can_wake(t, std::slice::from_ref(target))?;
                    let mut route = self
                        .routes
                        .get("verifier")
                        .ok_or("没有可用的只读平台")?
                        .clone();
                    if let Some(p) = t.routes.values().find(|p| p.provider == route.provider) {
                        route.limit = p.limit;
                    }
                    t.names.insert(target.clone());
                    t.pending.insert(target.clone());
                    self.extra.insert(target.clone());
                    t.routes.insert(target.clone(), route.clone());
                    self.routes.insert(target.clone(), route);
                }
                _ => return Err("该角色不支持此操作".into()),
            }
        } else if cmd.action != Action::Send || target != "coordinator" {
            return Err("正在分工，只能向协调者补充要求".into());
        }
        self.session.record(Activity::Control {
            name: target.clone(),
            action: cmd.action,
            id: cmd.id.clone(),
            value: if cmd.action == Action::Model {
                value.into()
            } else {
                String::new()
            },
        })?;
        if cmd.action == Action::Send {
            self.publish(
                "user",
                std::slice::from_ref(target),
                value,
                if cmd.reply_to.is_some() {
                    Intent::Reply
                } else {
                    Intent::Request
                },
                cmd.reply_to,
            )?;
        } else if cmd.action == Action::Add {
            self.post(
                "coordinator",
                std::slice::from_ref(target),
                &format!("只读 {value}"),
            )?;
        }
        self.applied.insert(cmd.id.clone(), cmd);
        Ok(())
    }
    fn can_wake(&self, t: &Team, names: &[String]) -> Result<()> {
        let count = names.iter().filter(|n| !t.pending.contains(*n)).count();
        if self.calls_with_review(t) + t.pending.len() + count > self.budget {
            Err("剩余轮次不足，还需保留验收轮次".into())
        } else {
            Ok(())
        }
    }
}
