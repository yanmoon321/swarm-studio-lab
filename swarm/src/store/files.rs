// Private daemon data, protected by daemon.lock for the entire lifetime of
// the store. Do not hold any live session lock while migrating older versions.
use super::*;
pub(super) fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

// A single import can span years of interleaved histories. Limit the open
// writer set, then validate each completed shard before the atomic rename.
fn import(legacy: &Path, stage: &Path) -> io::Result<()> {
    use std::collections::{BTreeSet, VecDeque};
    use std::io::BufWriter;
    let mut writers = VecDeque::<(String, BufWriter<File>)>::new();
    let mut ids = BTreeSet::new();
    each(&File::open(legacy)?, |row| {
        let mut writer = if let Some(pos) = writers.iter().position(|(id, _)| id == &row.run) {
            writers.remove(pos).unwrap().1
        } else {
            if writers.len() == 16 {
                writers.pop_front().unwrap().1.flush()?;
            }
            let first = ids.insert(row.run.clone());
            BufWriter::new(
                OpenOptions::new()
                    .append(true)
                    .create_new(first)
                    .open(stage.join(filename(&row.run)?))?,
            )
        };
        writer.write_all(&row_bytes(&row)?)?;
        writers.push_back((row.run, writer));
        Ok(())
    })?;
    for (_, mut writer) in writers {
        writer.flush()?;
    }
    for id in ids {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(stage.join(filename(&id)?))?;
        let (rows, n) = replay(&file, &id)?;
        if rows.is_empty() || n != file.metadata()?.len() {
            return Err(invalid());
        }
        file.sync_data()?;
    }
    Ok(())
}

// Split a legacy journal once into a private staging directory and publish
// it by rename. Retain the old bytes (including a torn tail) for rollback.
// Refuse divergent histories if another version continues the old file.
pub(super) fn layout(dir: &Path) -> io::Result<PathBuf> {
    let legacy = dir.join("events.jsonl");
    let old = match metadata(&legacy) {
        Ok(m) => Some((m.len(), stamp(&m))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let target = dir.join("runs");
    let expected = serde_json::to_vec(&old)?;
    if target.try_exists()? {
        if !target.symlink_metadata()?.is_dir() || fs::read(target.join("source"))? != expected {
            return Err(io::Error::other("原始事件日志已变化，拒绝合并分叉的历史"));
        }
        return Ok(target);
    }
    let stage = dir.join(format!("splitting-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&stage)?;
    let result = (|| {
        if old.is_some() {
            import(&legacy, &stage)?;
            let after = metadata(&legacy)?;
            if Some((after.len(), stamp(&after))) != old {
                return Err(invalid());
            }
        }
        let mut marker = File::create_new(stage.join("source"))?;
        marker.write_all(&expected)?;
        marker.sync_data()?;
        drop(marker);
        sync_dir(&stage)?;
        fs::rename(&stage, &target)?;
        sync_dir(dir)?;
        Ok(target)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}

// This is a rebuildable view. Never act on it to authorize recovery or
// publication. A torn or stale record falls back to that one journal.
pub(super) fn cached(dir: &Path) -> io::Result<(BTreeMap<String, Index>, File)> {
    let path = dir.join("closed.idx");
    match metadata(&path) {
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(path)?;
    let mut cache = BTreeMap::new();
    let mut offset = 0u64;
    for bytes in BufReader::new(&file).split(b'\n') {
        let bytes = bytes?;
        offset += bytes.len() as u64 + 1;
        if let Ok(item) = serde_json::from_slice::<Index>(&bytes) {
            if item.summary.state != Phase::Running && item.summary.seq >= 2 {
                cache.insert(item.summary.id.clone(), item);
            }
        }
    }
    if file.metadata()?.len() != offset {
        file.write_all(b"\n")?;
    }
    Ok((cache, file))
}

impl Journal {
    pub(super) fn cache(&self, s: &Summary, path: &Path) {
        let Some(m) = metadata(path).ok() else { return };
        let Some(modified) = stamp(&m) else { return };
        let record = Index {
            size: m.len(),
            modified,
            summary: s.clone(),
        };
        let Ok(mut line) = serde_json::to_vec(&record) else {
            return;
        };
        line.push(b'\n');
        let mut index = self.index.lock().unwrap();
        if let Some(file) = index.as_mut() {
            if file.write_all(&line).is_err() {
                *index = None;
            }
        }
    }
    pub(super) fn slot(&self, id: &str) -> Option<Slot> {
        self.runs.lock().unwrap().get(id).cloned()
    }
    pub(super) fn load(&self, mut index: BTreeMap<String, Index>) -> io::Result<()> {
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_str().ok_or_else(invalid)?;
            let Some(id) = name
                .strip_prefix("run-")
                .and_then(|n| n.strip_suffix(".jsonl"))
            else {
                continue;
            };
            if filename(id)? != name {
                return Err(invalid());
            }
            let m = entry.metadata()?;
            if !m.is_file() {
                return Err(invalid());
            }
            let path = entry.path();
            let run = if let Some(info) = index
                .remove(id)
                .filter(|i| i.size == m.len() && stamp(&m) == Some(i.modified))
            {
                Run {
                    summary: info.summary,
                    live: None,
                }
            } else {
                let mut file = OpenOptions::new().read(true).write(true).open(&path)?;
                let (rows, bytes) = replay(&file, id)?;
                if bytes != m.len() {
                    file.set_len(bytes)?;
                    file.sync_data()?;
                }
                if rows.is_empty() {
                    // Crash between create_new and the first complete Start.
                    drop(file);
                    fs::remove_file(&path)?;
                    continue;
                }
                let summary = summary(&rows)?;
                let live = if summary.state == Phase::Running {
                    file.seek(io::SeekFrom::Start(bytes))?;
                    Some(Active {
                        file,
                        bytes,
                        rows,
                        poisoned: false,
                    })
                } else {
                    drop(file);
                    self.cache(&summary, &path);
                    None
                };
                Run { summary, live }
            };
            self.runs
                .lock()
                .unwrap()
                .insert(id.into(), Arc::new(Mutex::new(run)));
        }
        Ok(())
    }
}
