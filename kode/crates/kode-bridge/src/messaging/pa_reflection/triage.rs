//! A streak nominates a file. Only measured growth beyond the maintainability
//! guideline warrants asking the owner to budget a split.
use super::*;

const GUIDE: usize = 2000;
const MAX_BYTES: u64 = 4 * 1024 * 1024;

fn lines(root: &Path, revision: &str, file: &str) -> Option<usize> {
    let object = format!("{revision}:{file}");
    let read = |mode| {
        let out = Command::new("git")
            .current_dir(root)
            .env("GIT_NO_LAZY_FETCH", "1")
            .args(["cat-file", mode, &object])
            .output()
            .ok()?;
        out.status.success().then_some(out.stdout)
    };
    let bytes = String::from_utf8(read("-s")?)
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()?;
    if bytes > MAX_BYTES {
        return None;
    }
    let text = String::from_utf8(read("blob")?).ok()?;
    (!text.contains('\0')).then(|| text.lines().count())
}

pub(super) fn measure(root: &Path, smell: &Value, live: bool) -> Option<Value> {
    // The existing streak collapse can retain the parent as its label.
    let file = smell["commits"][0]["files"][0].as_str()?;
    // Directory churn can combine unrelated fixes. Require a file streak.
    if !smell["commits"]
        .as_array()?
        .iter()
        .all(|c| c["files"] == json!([file]))
        || !Path::new(file)
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
    {
        return None;
    }
    let commits = commit_preview(smell);
    let newest = commits.first()?;
    let oldest = commits.last()?;
    let after = lines(root, newest, file)?;
    if after <= GUIDE {
        return None;
    }
    let before = lines(root, &format!("{oldest}^"), file)?;
    if after <= before {
        return None;
    }
    let current = if live {
        let path = root.join(file).canonicalize().ok()?;
        let meta = path.metadata().ok()?;
        if !path.starts_with(root.canonicalize().ok()?) || !meta.is_file() || meta.len() > MAX_BYTES
        {
            return None;
        }
        fs::read_to_string(path).ok()?.lines().count()
    } else {
        after
    };
    (current > GUIDE.max(before)).then(|| {
        json!({"file":file,"before":before,"after":after,"current":current,
        "baseline":format!("{oldest}^"),"revision":newest,"limit":GUIDE,"line":GUIDE+1})
    })
}

pub(super) fn review(
    smell: &Value,
    common: &Path,
    history: &HashSet<String>,
    seen: &mut HashSet<String>,
    live: bool,
) -> Value {
    let Some(gap) = measure(Path::new(smell["workspace"].as_str().unwrap()), smell, live) else {
        if smell["commits"].as_array().is_some_and(|c|c.len()>=3){
            return json!({"outcome":"hotspot","reason":"repeated_rework","commits":commit_preview(smell)});
        }
        return json!({"outcome":"reject","reason":"no_verified_file_growth"});
    };
    let key = hash(&json!([common, "file_growth", gap["file"]]).to_string());
    if history.contains(&key) || !seen.insert(key.clone()) {
        return json!({"outcome":"duplicate","reason":"already_reviewed_or_queued","key":key});
    }
    let file = plain(&gap["file"]);
    let title = format!("是否拆分 {file}？");
    let detail=format!("{file}:2001 · {} → {} 行（+{}），现有 {} 行，建议上限 {GUIDE} 行。请决定是否安排拆分，或保留现有边界。",
        gap["before"],gap["after"],gap["after"].as_u64().unwrap()-gap["before"].as_u64().unwrap(),gap["current"]);
    json!({"outcome":"approve","reason":"split_scope_requires_owner","title":title,"detail":detail,"gap":gap,"key":key})
}
