//! Unified bot launch context (`effective_prompt`), skill symlink repair, and
//! runtime-neutral session alias resolution across TUI (`gui`) and `dsh`.
use super::{
    bots::{Bot, BotSkill, Roster},
    Hub,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
};

/// Project skill folders, relative to the bot home. Codex and Antigravity read
/// project skills from `.agents/skills`; `.codex/skills`, `.tclaude/skills`
/// and `.tcodex/skills` are user-global locations only (see `bot-skills.js`
/// `GLOBAL_SKILL_DIRS`), so they are deliberately absent here. Keep in sync
/// with `SKILL_DIRS` in `integrations/dsh/src/bot-skills.js`.
const SKILL_DIRS: &[&str] = &[
    ".claude/skills",
    ".agents/skills",
    ".codebuddy/skills",
    ".cursor/skills",
];

/// Markers of the Kode-managed region in the bot home's `AGENTS.md` and
/// `CLAUDE.md`. Everything outside them belongs to the user and is kept.
/// Shared byte-for-byte with `integrations/dsh/src/bot-rule-files.js`.
pub const PERSONA_BLOCK_START: &str = "<!-- kode:bot-persona:start -->";
pub const PERSONA_BLOCK_END: &str = "<!-- kode:bot-persona:end -->";
const PERSONA_BLOCK_START_ESCAPED: &str = "&lt;!-- kode:bot-persona:start --&gt;";
const PERSONA_BLOCK_END_ESCAPED: &str = "&lt;!-- kode:bot-persona:end --&gt;";
const PERSONA_BLOCK_NOTE: &str = "<!-- Kode 按伙伴配置自动生成，配置变更时会覆盖本区块；手写内容请放在区块之外。 -->";
const CLAUDE_IMPORT: &str = "@AGENTS.md";

pub fn neutralize_persona_markers(prompt: &str) -> String {
    prompt
        .replace(PERSONA_BLOCK_START, PERSONA_BLOCK_START_ESCAPED)
        .replace(PERSONA_BLOCK_END, PERSONA_BLOCK_END_ESCAPED)
}

/// The managed `AGENTS.md` region for a bot's effective prompt.
pub fn agents_block(prompt: &str) -> String {
    let body = neutralize_persona_markers(prompt);
    format!(
        "{PERSONA_BLOCK_START}\n{PERSONA_BLOCK_NOTE}\n{}\n{PERSONA_BLOCK_END}",
        body.trim()
    )
}

/// The managed `CLAUDE.md` region: Claude Code imports the single source.
pub fn claude_block() -> String {
    format!("{PERSONA_BLOCK_START}\n{CLAUDE_IMPORT}\n{PERSONA_BLOCK_END}")
}

fn managed_range(text: &str) -> Option<(usize, usize)> {
    let start = text.find(PERSONA_BLOCK_START)?;
    let end = start + text[start..].find(PERSONA_BLOCK_END)? + PERSONA_BLOCK_END.len();
    Some((start, end))
}

/// Replace the managed region of `existing`, or put `block` in front of the
/// user's own text when there is none yet. Idempotent.
pub fn merge_managed_block(existing: Option<&str>, block: &str) -> String {
    match existing {
        Some(text) if !text.trim().is_empty() => match managed_range(text) {
            Some((start, end)) => format!("{}{block}{}", &text[..start], &text[end..]),
            None => format!("{block}\n\n{text}"),
        },
        _ => format!("{block}\n"),
    }
}

/// `CLAUDE.md` that already imports `@AGENTS.md` outside a managed region is
/// the user's own and stays untouched (`None`).
pub fn merge_claude_md(existing: Option<&str>) -> Option<String> {
    if let Some(text) = existing {
        if managed_range(text).is_none() && text.lines().any(|line| line.trim() == CLAUDE_IMPORT) {
            return None;
        }
    }
    Some(merge_managed_block(existing, &claude_block()))
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RuleFilesOutcome {
    /// Files rewritten on this call (unchanged content is never written).
    pub agents_written: bool,
    pub claude_written: bool,
}

fn invalid_rule_path(msg: impl Into<String>) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, msg.into())
}

fn verify_bot_home_dir(home: &Path) -> std::io::Result<std::path::PathBuf> {
    let meta = std::fs::symlink_metadata(home)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(invalid_rule_path(format!(
            "refusing to access rule files in symlinked or non-directory botHome: {}",
            home.display()
        )));
    }
    home.canonicalize()
}

fn verify_parent_inside_home(canon_home: &Path, file_path: &Path) -> std::io::Result<()> {
    let parent = file_path
        .parent()
        .ok_or_else(|| invalid_rule_path("rule file has no parent directory"))?;
    let meta = std::fs::symlink_metadata(parent)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(invalid_rule_path(format!(
            "refusing symlinked or invalid rule file parent directory: {}",
            parent.display()
        )));
    }
    let canon_parent = parent.canonicalize()?;
    if canon_parent != canon_home {
        return Err(invalid_rule_path(format!(
            "rule file parent directory escapes botHome: {}",
            canon_parent.display()
        )));
    }
    Ok(())
}

fn assert_strictly_inside_home(canon_home: &Path, canon_file: &Path) -> std::io::Result<()> {
    if !canon_file.starts_with(canon_home)
        || canon_file == canon_home
        || canon_file.parent() != Some(canon_home)
    {
        return Err(invalid_rule_path(format!(
            "rule file escapes botHome: {}",
            canon_file.display()
        )));
    }
    Ok(())
}

pub(super) fn read_safe_rule_file(home: &Path, canon_home: &Path, name: &str) -> std::io::Result<Option<String>> {
    let path = home.join(name);
    verify_parent_inside_home(canon_home, &path)?;
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if meta.file_type().is_symlink() {
        return Err(invalid_rule_path(format!(
            "refusing to read symlinked rule file: {}",
            path.display()
        )));
    }
    if !meta.is_file() {
        return Err(invalid_rule_path(format!(
            "rule file path is not a regular file: {}",
            path.display()
        )));
    }
    let canon_file = path.canonicalize()?;
    assert_strictly_inside_home(canon_home, &canon_file)?;
    #[cfg(unix)]
    let text = {
        use std::io::Read;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)?;
        let mut buf = String::new();
        file.read_to_string(&mut buf)?;
        buf
    };
    #[cfg(not(unix))]
    let text = std::fs::read_to_string(&canon_file)?;
    Ok(Some(text))
}

pub(super) fn write_if_changed_atomic(
    canon_home: &Path,
    name: &str,
    next: &str,
    existing: Option<&str>,
) -> std::io::Result<bool> {
    if existing == Some(next) {
        return Ok(false);
    }
    if name.is_empty() || name.contains('/') || name.contains('\\') || name == "." || name == ".." {
        return Err(invalid_rule_path(format!("invalid rule file name: {name}")));
    }
    let dest = canon_home.join(name);
    verify_parent_inside_home(canon_home, &dest)?;
    let existing_meta = match std::fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(invalid_rule_path(format!(
                    "refusing to overwrite symlinked rule file: {}",
                    dest.display()
                )));
            }
            if !meta.is_file() {
                return Err(invalid_rule_path(format!(
                    "rule file destination is not a regular file: {}",
                    dest.display()
                )));
            }
            let canon_dest = dest.canonicalize()?;
            assert_strictly_inside_home(canon_home, &canon_dest)?;
            Some(meta)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };

    use std::io::Write;
    let mut tmp = tempfile::NamedTempFile::new_in(canon_home)?;
    tmp.write_all(next.as_bytes())?;
    tmp.flush()?;
    if let Some(meta) = &existing_meta {
        let _ = std::fs::set_permissions(tmp.path(), meta.permissions());
    } else {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o644));
        }
    }
    match std::fs::symlink_metadata(&dest) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(invalid_rule_path(format!(
                "refusing to replace symlink or non-regular rule file: {}",
                dest.display()
            )));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    tmp.persist(&dest).map_err(|err| err.error)?;
    Ok(true)
}

/// Write (or refresh) the single-source `AGENTS.md` and the `CLAUDE.md` that
/// imports it in `home`. Content outside the managed markers is preserved and
/// unchanged files are not rewritten (no mtime churn).
pub fn write_bot_rule_files(home: &Path, prompt: &str) -> std::io::Result<RuleFilesOutcome> {
    let canon_home = verify_bot_home_dir(home)?;
    let agents = read_safe_rule_file(home, &canon_home, "AGENTS.md")?;
    let next_agents = merge_managed_block(agents.as_deref(), &agents_block(prompt));
    let agents_written = write_if_changed_atomic(&canon_home, "AGENTS.md", &next_agents, agents.as_deref())?;
    let claude = read_safe_rule_file(home, &canon_home, "CLAUDE.md")?;
    let claude_written = match merge_claude_md(claude.as_deref()) {
        Some(next) => write_if_changed_atomic(&canon_home, "CLAUDE.md", &next, claude.as_deref())?,
        None => false,
    };
    Ok(RuleFilesOutcome { agents_written, claude_written })
}

/// Make a bot's home ready for a session: folder, skill links and rule files,
/// all at the same moment. Returns the home path.
pub fn prepare_bot_home(hub: &Hub, bot: &Bot, root: &Path) -> anyhow::Result<std::path::PathBuf> {
    use anyhow::Context;
    let home = bot.home(root);
    if let Ok(meta) = std::fs::symlink_metadata(&home) {
        if meta.file_type().is_symlink() {
            anyhow::bail!("refusing to prepare symlinked bot home {}", home.display());
        }
    }
    std::fs::create_dir_all(&home).with_context(|| format!("cannot create {}", home.display()))?;
    let canon_root = root.canonicalize().with_context(|| format!("cannot canonicalize {}", root.display()))?;
    let canon_home = verify_bot_home_dir(&home).with_context(|| format!("invalid bot home {}", home.display()))?;
    if !canon_home.starts_with(&canon_root) || canon_home == canon_root {
        anyhow::bail!("bot home {} escapes root {}", home.display(), root.display());
    }
    repair_bot_skill_links(&home, &bot.skills);
    if let Err(error) = write_bot_rule_files(&home, &effective_prompt(hub, bot)) {
        tracing::warn!(bot = %bot.id, %error, "could not write the partner's AGENTS.md/CLAUDE.md");
    }
    Ok(home)
}

/// Refresh rule files of a home that already exists; never creates folders.
pub fn refresh_bot_rule_files(hub: &Hub, bot: &Bot, root: &Path) {
    let home = bot.home(root);
    match std::fs::symlink_metadata(&home) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => {}
        Ok(meta) if meta.file_type().is_symlink() => {
            tracing::warn!(bot = %bot.id, path = %home.display(), "refusing to refresh rule files in symlinked bot home");
            return;
        }
        _ => return,
    }
    if let Err(error) = write_bot_rule_files(&home, &effective_prompt(hub, bot)) {
        tracing::warn!(bot = %bot.id, %error, "could not refresh the partner's AGENTS.md/CLAUDE.md");
    }
}

fn tone_preset(id: &str) -> (&'static str, &'static str) {
    match id {
        "direct" => (
            "干脆利落",
            "极简高效，开门见山：先给结论、风险和下一步动作，不寒暄、不铺垫、不客套。\n能一句话讲明白绝不拆三段；对事不对人，直接给定位和建议。",
        ),
        "warm" => (
            "温和耐心",
            "语气温和耐心、真诚克制，像细心的朋友或导师，顺着用户的思路把复杂问题拆清楚。\n注意保持真实自然，不要堆砌感叹号，不要用甜腻或模板化的客服腔。",
        ),
        "humorous" => (
            "轻松风趣",
            "聊天轻松有活人感，偶尔来一句自然的小吐槽或俏皮比喻，但干正事一点不含糊。\n幽默要点到为止，绝不尬聊、不油腻、不强行玩烂梗，关键结论和风险依然清晰准确。",
        ),
        "butler" => (
            "沉稳管家",
            "沉稳周到、有分寸，习惯提前替用户考虑截止时间、边界和潜在风险。\n像经验老道的私人助理而非冰冷客服：只把真正需要用户拍板的事提炼出来，不拿琐事打扰。",
        ),
        "custom" => (
            "自定义风格",
            "严格遵循用户指定的自定义口吻要求，保持真实、自然、有活人感。",
        ),
        _ => (
            "靠谱同事",
            "语气像共事很久的靠谱同事：自然口语化的中文，平实利落，不端着也不刻意热情。\n先说重点或直接接话，两三句能讲清楚的绝不铺成长清单；觉得方案有坑或有更好做法时直接坦诚说出来。",
        ),
    }
}

pub fn tone_prompt(tone: Option<&str>, tone_note: Option<&str>) -> String {
    let id = match tone.map(str::trim) {
        Some(t @ ("colleague" | "direct" | "warm" | "humorous" | "butler" | "custom")) => t,
        _ => "colleague",
    };
    let (label, body) = tone_preset(id);
    let mut lines = vec![
        format!("沟通语气与表达风格（{label}）："),
        body.to_owned(),
        "去人机味底线：".to_owned(),
        "- 像真人搭档一样说自然口语，严禁使用典型 AI 客服套话（如「好的，我很乐意为您效劳」「作为一个AI」「以下是我的几点建议」「希望以上信息对您有所帮助」「如果您有任何问题请随时告诉我」）。".to_owned(),
        "- 平时聊天或简短答复不要动不动就甩「1. 2. 3.」大纲和加粗小标题，只有真正列复杂步骤/多条问题时才分点。".to_owned(),
        "- 不重复复述用户刚说过的话，不假装客套，直接接话干活。".to_owned(),
    ];
    if let Some(note) = tone_note.map(str::trim).filter(|s| !s.is_empty()) {
        let bounded: String = note.replace("\r\n", "\n").chars().take(400).collect();
        lines.push(format!("- 用户的额外口吻要求（优先遵守）：{bounded}"));
    }
    lines.join("\n")
}

fn is_env_reference_value(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "[REDACTED]" {
        return true;
    }
    let rest = ["Bearer ", "Basic ", "Token ", "bearer ", "basic ", "token "]
        .iter()
        .find_map(|prefix| trimmed.strip_prefix(prefix))
        .map(str::trim)
        .unwrap_or(trimmed);
    if let Some(inner) = rest.strip_prefix("${").and_then(|s| s.strip_suffix('}')) {
        let var = inner.strip_prefix("env:").unwrap_or(inner);
        return !var.is_empty()
            && var.bytes().enumerate().all(|(i, b)| {
                b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit())
            });
    }
    if let Some(var) = rest.strip_prefix('$') {
        return !var.is_empty()
            && var.bytes().enumerate().all(|(i, b)| {
                b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit())
            });
    }
    false
}

pub(super) fn looks_like_secret_token(value: &str) -> bool {
    let text = value.trim();
    if text.is_empty() || is_env_reference_value(text) {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("bearer ")
        || lower.starts_with("basic ")
        || lower.starts_with("token ")
    {
        return true;
    }
    for prefix in ["sk-", "pk-", "rk-", "glpat-"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.len() >= 8
                && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            {
                return true;
            }
        }
    }
    for prefix in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.len() >= 12 && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                return true;
            }
        }
    }
    for prefix in ["xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.len() >= 8 && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                return true;
            }
        }
    }
    if let Some(rest) = text.strip_prefix("AKIA") {
        if rest.len() == 16
            && rest.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return true;
        }
    }
    if let Some(rest) = text.strip_prefix("AIza") {
        if rest.len() >= 20
            && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return true;
        }
    }
    if text.starts_with("eyJ") {
        let parts: Vec<&str> = text.split('.').collect();
        if parts.len() == 3
            && parts[0].len() >= 9
            && parts[1].starts_with("eyJ")
            && parts[1].len() >= 9
            && parts[2].len() >= 6
        {
            return true;
        }
    }
    false
}

fn is_sensitive_query_param(key: &str, value: &str) -> bool {
    if is_env_reference_value(value) {
        return false;
    }
    let k = key.trim().to_ascii_lowercase();
    let sensitive_key = matches!(
        k.as_str(),
        "token"
            | "access_token"
            | "access-token"
            | "refresh_token"
            | "refresh-token"
            | "id_token"
            | "id-token"
            | "auth_token"
            | "auth-token"
            | "session_token"
            | "session-token"
            | "api_token"
            | "api-token"
            | "security_token"
            | "security-token"
            | "key"
            | "api_key"
            | "api-key"
            | "apikey"
            | "access_key"
            | "access-key"
            | "accesskey"
            | "secret_key"
            | "secret-key"
            | "secretkey"
            | "private_key"
            | "private-key"
            | "privatekey"
            | "client_secret"
            | "client-secret"
            | "secret"
            | "password"
            | "passwd"
            | "pwd"
            | "auth"
            | "authorization"
            | "bearer"
            | "credential"
            | "credentials"
            | "cookie"
            | "session_id"
            | "session-id"
            | "sessionid"
            | "sig"
            | "signature"
    ) || [
        "_token", "-token", "_key", "-key", "_secret", "-secret",
        "_password", "-password", "_signature", "-signature", "_sig", "-sig",
        "_credential", "-credential",
    ]
    .iter()
    .any(|suffix| k.ends_with(suffix));
    sensitive_key || looks_like_secret_token(value)
}

/// Sanitize an MCP URL before writing it into prompts or `botHome/AGENTS.md`:
/// strips `user:pass@` userinfo, `#fragment`, and sensitive query parameters,
/// and rejects invalid or non-HTTP(S) URLs so raw malformed strings never leak.
/// Kept byte-for-byte identical to `sanitizeMcpPromptUrl` in `bot-connectors.js`.
pub fn sanitize_mcp_prompt_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parsed = url::Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return None;
    }
    let mut changed = false;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        changed = true;
    }
    if parsed.fragment().is_some() {
        parsed.set_fragment(None);
        changed = true;
    }
    if parsed.query().is_some() {
        let mut query_changed = false;
        let mut kept: Vec<(String, String)> = Vec::new();
        for (k, v) in parsed.query_pairs() {
            if is_sensitive_query_param(&k, &v) {
                query_changed = true;
                changed = true;
            } else {
                kept.push((k.into_owned(), v.into_owned()));
            }
        }
        if query_changed {
            if kept.is_empty() {
                parsed.set_query(None);
            } else {
                let mut qp = parsed.query_pairs_mut();
                qp.clear();
                for (k, v) in kept {
                    qp.append_pair(&k, &v);
                }
            }
        }
    }
    Some(if changed { parsed.into() } else { trimmed.to_owned() })
}

fn sanitize_urls_in_prompt_text(text: &str) -> String {
    let is_url_stop = |c: char| {
        c.is_whitespace()
            || matches!(c, '"' | '\'' | '<' | '>' | ')' | '）' | '，' | '；' | ';')
    };
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find("http://").into_iter().chain(rest.find("https://")).min() {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let end = after.find(is_url_stop).unwrap_or(after.len());
        let candidate = &after[..end];
        match sanitize_mcp_prompt_url(candidate) {
            Some(clean) => out.push_str(&clean),
            None => out.push_str("[redacted-invalid-url]"),
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn connector_how_to_ask(conn: &Value, bot_name: &str) -> String {
    let kind = conn["type"].as_str().unwrap_or_default();
    let cfg = &conn["config"];
    let str_field = |k: &str| cfg[k].as_str().map(str::trim).filter(|s| !s.is_empty());
    match kind {
        "wecom" => {
            if str_field("bot_id").is_some() {
                return match cfg["allowed_senders"].as_array().map(Vec::len) {
                    Some(count) if count > 0 => format!("在企微里单聊机器人，或在它所在的群里 @ 它（已允许 {count} 位成员）"),
                    _ => "在企微里单聊机器人或在群里 @ 它；第一个发消息的人会自动成为允许的成员".into(),
                };
            }
            if str_field("inbound_chat_id").is_some() {
                return "在绑定的企微单聊或群内 @ 机器人即可触发".into();
            }
            match str_field("chat_id") {
                Some(chat) => format!("在企业微信会话 {chat} 中发送消息即可触发"),
                None => "在已监听的企业微信会话中发送消息即可触发".into(),
            }
        }
        "webhook" => format!(
            "POST /api/kode/bot-webhooks/{}（携带 Bearer 密钥）",
            conn["id"].as_str().unwrap_or_default()
        ),
        "github" => {
            if cfg["watch_commits"].as_bool() == Some(true) {
                if let Some(ws) = str_field("workspace") {
                    let branch = str_field("branch")
                        .map(|b| format!("（{b} 分支）"))
                        .unwrap_or_default();
                    return match str_field("repo") {
                        Some(repo) => {
                            format!("监听工作区 {ws}{branch} 的本地提交，并用本机 gh 访问 {repo}")
                        }
                        None => format!("监听工作区 {ws}{branch} 的本地提交，并用本机 gh 操作仓库"),
                    };
                }
            }
            match str_field("repo") {
                Some(repo) => format!("使用本机 gh 访问 {repo}，或通过专属 Webhook 接收 GitHub 事件"),
                None => "使用本机 gh 账号操作仓库，或通过专属 Webhook 触发".into(),
            }
        }
        "team" => {
            let room = str_field("room");
            if str_field("mode") == Some("all") {
                format!(
                    "监听团队频道{}的新消息",
                    room.map(|r| format!(" #{r}")).unwrap_or_else(|| "（全部频道）".into())
                )
            } else {
                format!(
                    "在团队频道{}中 @{bot_name}",
                    room.map(|r| format!(" #{r}")).unwrap_or_default()
                )
            }
        }
        "slack" => format!(
            "在 Slack {}提及 @{}（转发至专属 Webhook）",
            str_field("channel").map(|c| format!("#{c} ")).unwrap_or_default(),
            str_field("mention_handle").unwrap_or(bot_name)
        ),
        "discord" => format!(
            "在 Discord {}频道/子区提及 @{}（转发至专属 Webhook）",
            str_field("channel").map(|c| format!("#{c} ")).unwrap_or_default(),
            str_field("mention_handle").unwrap_or(bot_name)
        ),
        "linear" => format!(
            "在 Linear {}添加标签 {} 或转发 Webhook",
            str_field("team").map(|t| format!("{t} ")).unwrap_or_default(),
            str_field("label")
                .map(str::to_owned)
                .unwrap_or_else(|| format!("bot:{bot_name}"))
        ),
        "tapd" => {
            let webhook = cfg["watch_webhook"].as_bool() != Some(false);
            match str_field("workspace_id") {
                Some(id) => {
                    let project = str_field("workspace_name")
                        .map(|name| format!("{name} ({id})"))
                        .unwrap_or_else(|| id.to_owned());
                    let suffix = if webhook { "，或通过专属 Webhook 接收工单变更" } else { "" };
                    format!("默认关联 TAPD 项目 {project}，可直接调用 tapd_* 工具{suffix}")
                }
                None => {
                    let suffix = if webhook { "，或通过专属 Webhook 触发" } else { "" };
                    format!("可直接调用本机 tapd_* 工具读写需求与缺陷{suffix}")
                }
            }
        }
        "google" => {
            let services: Vec<&str> = cfg["services"]
                .as_array()
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .filter(|v: &Vec<&str>| !v.is_empty())
                .unwrap_or_else(|| vec!["gmail", "calendar"]);
            let joined = services.join(" / ");
            match str_field("schedule_cron") {
                Some(cron) => format!("按定时（{cron}）自动检查 {joined}"),
                None => format!("通过本机 MCP 或专属 Webhook 触发 {joined}"),
            }
        }
        "mcp" => {
            let name = conn["name"].as_str().unwrap_or("MCP");
            match str_field("url").and_then(sanitize_mcp_prompt_url) {
                Some(url) => format!("直接通过 MCP 地址 {url} 调用 {name} 工具"),
                None => format!("通过已配置的 MCP 服务器调用 {name}"),
            }
        }
        _ => String::new(),
    }
}

pub fn connectors_prompt(connectors_doc: &Value, bot_id: &str, bot_name: &str) -> String {
    let Some(list) = connectors_doc
        .pointer("/value/connectors")
        .or_else(|| connectors_doc.get("connectors"))
        .and_then(Value::as_array)
    else {
        return String::new();
    };
    let active: Vec<&Value> = list
        .iter()
        .filter(|row| {
            row["bot_id"].as_str() == Some(bot_id) && row["enabled"].as_bool() != Some(false)
        })
        .collect();
    if active.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        "你当前已启用的连接器与外部应用（需要时主动使用或按以下入口协同）：".to_owned(),
    ];
    for conn in active {
        let name = conn["name"].as_str().unwrap_or("连接器");
        let kind = conn["type"].as_str().unwrap_or("custom");
        let how = if kind == "mcp" {
            conn["how_to_ask"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(sanitize_urls_in_prompt_text)
                .unwrap_or_else(|| connector_how_to_ask(conn, bot_name))
        } else {
            conn["how_to_ask"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| connector_how_to_ask(conn, bot_name))
        };
        let note = if kind == "mcp" {
            conn["config"]["notes"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|n| format!("；备注：{}", sanitize_urls_in_prompt_text(n)))
                .unwrap_or_default()
        } else {
            String::new()
        };
        lines.push(format!("- {name}（{kind}）：{how}{note}"));
    }
    lines.join("\n")
}

/// Complete system prompt for a bot across all runtimes (`gui` TUI, `dsh`, watches):
/// persona + collaboration/task-board protocol + voice style + active connectors.
pub fn effective_prompt(hub: &Hub, bot: &Bot) -> String {
    let voices = hub.store.document("bot-voice").unwrap_or_default();
    let connectors = hub.store.document("bot-connectors").unwrap_or_default();
    effective_prompt_from_docs(bot, &voices, &connectors)
}

/// Short orientation for the unified orchestration tools; the authoritative
/// schemas live in `ext/session_tools` / `ext/orchestration_tools`.
pub fn orchestration_prompt() -> &'static str {
    "跨端统一调度（可用时）：先用 kode_nodes_list 与 kode_node_inventory 看在线节点的资源、负载、CLI 能力与 ADB，再用 kode_node_workspaces 解析目标节点工作区的绝对 cwd；跨设备派单优先用 kode_dispatch_task（可声明 preferred_node/os/arch/backend/requires_adb/workspace/max_load_1m、depends_on 任务 DAG、queue_if_offline 离线排队），或直接 kode_sessions_create 传 node_id + task_id 绑定任务板。远端会话用 kode_node_session_respond（answer/plan_response）与 kode_node_session_control（mode/model）跟进；需要换设备或换 Backend 时用 kode_handoff（可带 include_git_context）。高危动作可能命中设备 × 仓库 × 动作策略，出现 needs_user 审批单时等用户批准后用原参数重试。每次派单与接力都会带上 trace_id，便于 kode_progress_snapshot 复盘。"
}

pub(super) const TASK_BOARD_TURN_PROMPT: &str = concat!(
    "Track multi-step work, work needing follow-up, and work to dispatch. ",
    "Reuse a matching open task or create one with bot_task_update before starting. ",
    "For decisions, prefer bot_ask_decision or mark the task needs_user with context so PA can respond. Before moving tested code to needs_user for manual review, run git push and gh pr create --draft --base main (or reuse the existing PR), then record its URL in the task and worktree checkpoint. Keep its status current: planned, in_progress, waiting or needs_user (with a reason), then done when complete. ",
    "Copy the 10-character short_id from the board or tool result into task_id for bot_task_update or kode_sessions_create. Full task IDs are still accepted. ",
    "When a plan needs approval, use bot_plan_propose and use the step tasks created on approval. ",
    "Skip cards for simple one-turn answers. Use bot_schedule_upsert for recurring reminders and kode_progress_snapshot before reporting progress. ",
    "When talking to the user, refer to tasks by their title/content instead of raw `task-...` IDs (keep `task_id` strictly for tool calls unless the user asks for it)."
);

pub fn effective_prompt_from_docs(bot: &Bot, voices_doc: &Value, connectors_doc: &Value) -> String {
    let voice_entry = voices_doc
        .pointer(&format!("/value/voices/{}", bot.id))
        .or_else(|| voices_doc.pointer(&format!("/voices/{}", bot.id)));
    let tone = voice_entry.and_then(|v| v["tone"].as_str());
    let tone_note = voice_entry.and_then(|v| v["tone_note"].as_str());
    let parts = [
        bot.persona_prompt(),
        bot.evolution.as_ref().filter(|config| !config.charter.trim().is_empty())
            .map(|config| {
                let end = (0..=config.charter.len().min(2048)).rev()
                    .find(|&index| config.charter.is_char_boundary(index)).unwrap_or(0);
                format!("伙伴责任契约：{}", &config.charter[..end])
            })
            .unwrap_or_default(),
        bot.tagline.as_ref().map(|line| format!("伙伴定位：{line}")).unwrap_or_default(),
        tone_prompt(tone, tone_note),
        connectors_prompt(connectors_doc, &bot.id, &bot.name),
        orchestration_prompt().to_owned(),
        // A legacy `default_cwd` is listed too: the main conversation now runs
        // in the bot home, so that project is only reachable as an association.
        {
            let mut paths: Vec<&str> = Vec::new();
            for path in bot.authorized_workspaces() {
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
            if paths.is_empty() { String::new() } else { format!("已授权关联工作区（可读取、引用与派发子任务）：\n{}", paths.join("\n")) }
        },
        "用户要求添加目录时，调用 bot_workspaces_propose 提交审批。用户要求下载或克隆仓库时，优先使用用户指定的项目路径，否则从 kode_sessions_list 的已有项目工作区推断公共父目录，无已有项目时使用 ~/Projects。以仓库名作为子目录，提交 action=add、workspaces=[目标路径]、git_url、name 和 reason。批准后系统自动克隆、注册全局工作区并关联当前伙伴。".to_owned(),
    ];
    parts
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Ensure stored skills under `<home>/.kode/skills/<slug>` are linked into every
/// CLI's project skill directory so GUI/TUI launches load the same skills as DSH.
pub fn repair_bot_skill_links(home: &Path, skills: &[BotSkill]) {
    for skill in skills {
        if skill.slug.is_empty() || skill.slug.starts_with('.') || skill.slug.contains('/') || skill.slug.contains('\\') {
            continue;
        }
        let stored = home.join(".kode/skills").join(&skill.slug);
        if !stored.is_dir() {
            continue;
        }
        for rel_dir in SKILL_DIRS {
            let dir = home.join(rel_dir);
            if std::fs::create_dir_all(&dir).is_err() {
                continue;
            }
            let link = dir.join(&skill.slug);
            let target = Path::new("../../.kode/skills").join(&skill.slug);
            match std::fs::symlink_metadata(&link) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    if std::fs::read_link(&link).ok().as_deref() == Some(target.as_path()) {
                        continue;
                    }
                    let _ = std::fs::remove_file(&link);
                }
                Ok(_) => continue, // Keep user-created non-symlink folder untouched.
                Err(_) => {}
            }
            #[cfg(unix)]
            let _ = std::os::unix::fs::symlink(&target, &link);
            #[cfg(windows)]
            let _ = std::os::windows::fs::symlink_dir(&target, &link);
        }
    }
}

fn link_pair(graph: &mut HashMap<String, HashSet<String>>, a: Option<&str>, b: Option<&str>) {
    let (Some(a), Some(b)) = (a.filter(|s| !s.is_empty()), b.filter(|s| !s.is_empty())) else {
        return;
    };
    if a == b {
        return;
    }
    graph.entry(a.to_owned()).or_default().insert(b.to_owned());
    graph.entry(b.to_owned()).or_default().insert(a.to_owned());
}

/// Bidirectional session identity graph linking `dsh_session_id`, native CLI
/// `session_uuid` / `native_thread_id`, `runtime_session_id`, and `kode:runtime:gui:<id>`.
pub fn build_session_aliases(
    index_doc: &Value,
    snapshots: &[Value],
) -> HashMap<String, HashSet<String>> {
    let mut graph: HashMap<String, HashSet<String>> = HashMap::new();
    let idx = index_doc.get("value").unwrap_or(index_doc);
    for ptr in ["/native_sessions", "/gui/tabs"] {
        if let Some(rows) = idx.pointer(ptr).and_then(Value::as_array) {
            for row in rows {
                let ep_local = match row.get("endpoint_id") {
                    None | Some(Value::Null) => true,
                    Some(ep) => ep.get("kind").and_then(Value::as_str).unwrap_or("local") == "local",
                };
                if !ep_local {
                    continue;
                }
                link_pair(
                    &mut graph,
                    row["session_id"].as_str(),
                    row["dsh_session_id"].as_str(),
                );
            }
        }
    }
    for snap in snapshots {
        let dto = snap.get("dto").unwrap_or(snap);
        let rsid = dto["runtime_session_id"].as_str();
        let uuid = dto["session_uuid"].as_str();
        let ntid = dto["native_thread_id"].as_str();
        link_pair(&mut graph, rsid, uuid);
        link_pair(&mut graph, rsid, ntid);
        link_pair(&mut graph, uuid, ntid);
        if let (Some(bk), Some(u)) = (
            dto["backend_key"].as_str().map(|s| s.strip_prefix("gui:").unwrap_or(s)),
            uuid,
        ) {
            let native_principal = format!("kode:{bk}:{u}");
            link_pair(&mut graph, Some(&native_principal), Some(u));
            link_pair(&mut graph, Some(&native_principal), rsid);
        }
        if let Some(local_id) = snap["local_id"].as_u64().or_else(|| dto["id"].as_u64()) {
            let gui_principal = format!("kode:runtime:gui:{local_id}");
            link_pair(&mut graph, Some(&gui_principal), Some(&local_id.to_string()));
            link_pair(&mut graph, Some(&gui_principal), rsid);
            link_pair(&mut graph, Some(&gui_principal), uuid);
            link_pair(&mut graph, Some(&gui_principal), ntid);
        }
    }
    graph
}

/// Identity graph of the whole workbench: the live `session-index` catalog,
/// the legacy `dsh-session-index` document older DSH hosts wrote for
/// native-to-DSH mappings, and every published runtime row. Readers of a cold
/// bot main pointer must use the same graph as `bots::follow_main_sessions`.
pub fn session_alias_graph(hub: &Hub, snapshots: &[Value]) -> HashMap<String, HashSet<String>> {
    let index = hub.store.document("session-index").unwrap_or_default();
    let mut graph = build_session_aliases(&index, snapshots);
    if let Ok(legacy) = hub.store.document("dsh-session-index") {
        for (key, links) in build_session_aliases(&legacy, &[]) {
            graph.entry(key).or_default().extend(links);
        }
    }
    graph
}

pub fn expand_session_key(
    seed: &str,
    graph: &HashMap<String, HashSet<String>>,
) -> Vec<String> {
    let mut visited = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    if !seed.is_empty() {
        visited.insert(seed.to_owned());
        queue.push_back(seed.to_owned());
    }
    while let Some(cur) = queue.pop_front() {
        if visited.len() >= 16 {
            break;
        }
        if let Some(neighbors) = graph.get(&cur) {
            for next in neighbors {
                if visited.insert(next.clone()) {
                    queue.push_back(next.clone());
                }
            }
        }
    }
    let mut out: Vec<String> = visited.into_iter().collect();
    out.sort();
    out
}

/// Every key of a bot's main conversation, expanded over the full runtime
/// alias graph. `main_session` can point at an exited conversation after a
/// restart, so the roster (`main_aliases`), DSH's `botsView` and the mobile
/// session projection all resolve the live main conversation through these
/// aliases instead of trusting the stored pointer alone.
pub fn main_session_aliases(
    roster: &Roster,
    graph: &HashMap<String, HashSet<String>>,
) -> HashMap<String, HashSet<String>> {
    roster
        .bots
        .iter()
        .filter_map(|bot| {
            bot.main_session.as_ref().map(|main| {
                (
                    bot.id.clone(),
                    expand_session_key(&main.session_id, graph)
                        .into_iter()
                        .collect(),
                )
            })
        })
        .collect()
}

pub fn roster_session_maps(
    roster: &Roster,
    graph: &HashMap<String, HashSet<String>>,
) -> (serde_json::Map<String, Value>, BTreeMap<String, String>) {
    let main_aliases: serde_json::Map<String, Value> = main_session_aliases(roster, graph)
        .into_iter()
        .map(|(bot_id, aliases)| {
            let mut aliases: Vec<String> = aliases.into_iter().collect();
            aliases.sort();
            (bot_id, serde_json::json!(aliases))
        })
        .collect();
    let known: HashSet<&str> = roster.bots.iter().map(|b| b.id.as_str()).collect();
    let mut adopted_aliases = BTreeMap::new();
    for (session, bot_id) in &roster.adopted {
        if !known.contains(bot_id.as_str()) {
            continue;
        }
        for alias in expand_session_key(session, graph) {
            adopted_aliases.entry(alias).or_insert_with(|| bot_id.clone());
        }
    }
    (main_aliases, adopted_aliases)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn effective_prompt_combines_persona_tone_and_active_connectors() {
        let mut bot: Bot = serde_json::from_value(json!({
            "name": "刷掌PM",
            "tagline": "盯住进度",
            "backend_key": "claude",
            "persona": "负责需求对齐与任务派发。"
        }))
        .unwrap();
        bot.id = "bot_pm".into();
        let voices = json!({
            "value": { "voices": { "bot_pm": { "tone": "direct", "tone_note": "结论不超过三行" } } }
        });
        let connectors = json!({
            "value": {
                "connectors": [
                    { "id": "c1", "bot_id": "bot_pm", "type": "wecom", "name": "研发群", "enabled": true, "config": { "chat_id": "wr_123" } },
                    { "id": "c2", "bot_id": "bot_pm", "type": "github", "name": "Disabled", "enabled": false, "config": {} },
                    { "id": "c3", "bot_id": "bot_pm", "type": "wecom", "name": "Long connection", "config": { "bot_id": "private-fixture", "allowed_senders": ["alice", "bob"] } },
                    { "id": "c4", "bot_id": "bot_pm", "type": "tapd", "name": "Project board", "config": { "workspace_id": "42", "workspace_name": "Core", "watch_webhook": false } }
                ]
            }
        });
        let prompt = effective_prompt_from_docs(&bot, &voices, &connectors);
        assert!(prompt.contains("负责需求对齐与任务派发。"));
        assert!(prompt.contains("伙伴定位：盯住进度"));
        assert!(prompt.contains("kode_sessions_create"));
        assert!(prompt.contains("沟通语气与表达风格（干脆利落）"));
        assert!(prompt.contains("结论不超过三行"));
        assert!(prompt.contains("研发群（wecom）"));
        assert!(prompt.contains("wr_123"));
        assert!(prompt.contains("Long connection（wecom）：在企微里单聊机器人，或在它所在的群里 @ 它（已允许 2 位成员）"));
        assert!(prompt.contains("Project board（tapd）：默认关联 TAPD 项目 Core (42)，可直接调用 tapd_* 工具"));
        assert!(!prompt.contains("private-fixture"));
        assert!(!prompt.contains("接收工单变更"));
        assert!(!prompt.contains("Disabled"));
        assert!(prompt.contains("kode_dispatch_task"));
        assert!(prompt.contains("kode_node_inventory"));
        assert!(prompt.contains("kode_handoff"));
        assert!(prompt.contains("trace_id"));
    }

    #[test]
    fn connector_prompt_uses_the_configured_wecom_and_tapd_entry_points() {
        let wecom = |config| connector_how_to_ask(&json!({"type":"wecom","config":config}), "Kit");
        assert_eq!(wecom(json!({"bot_id":"robot"})), "在企微里单聊机器人或在群里 @ 它；第一个发消息的人会自动成为允许的成员");
        assert_eq!(wecom(json!({"inbound_chat_id":"chat"})), "在绑定的企微单聊或群内 @ 机器人即可触发");
        let tapd = |config| connector_how_to_ask(&json!({"type":"tapd","config":config}), "Kit");
        assert_eq!(tapd(json!({"workspace_id":"42"})), "默认关联 TAPD 项目 42，可直接调用 tapd_* 工具，或通过专属 Webhook 接收工单变更");
        assert_eq!(tapd(json!({})), "可直接调用本机 tapd_* 工具读写需求与缺陷，或通过专属 Webhook 触发");
    }

    #[test]
    fn rule_files_are_idempotent_and_keep_handwritten_text() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let first = write_bot_rule_files(home, "<kode-agent-persona name=\"Kit\">\nReview.\n</kode-agent-persona>").unwrap();
        assert_eq!(first, RuleFilesOutcome { agents_written: true, claude_written: true });
        let agents = std::fs::read_to_string(home.join("AGENTS.md")).unwrap();
        assert!(agents.starts_with(PERSONA_BLOCK_START) && agents.trim_end().ends_with(PERSONA_BLOCK_END));
        assert!(agents.contains("<kode-agent-persona name=\"Kit\">"));
        assert_eq!(std::fs::read_to_string(home.join("CLAUDE.md")).unwrap(), format!("{}\n", claude_block()));
        assert!(claude_block().contains("\n@AGENTS.md\n"));

        let mtime = |name: &str| std::fs::metadata(home.join(name)).unwrap().modified().unwrap();
        let (agents_mtime, claude_mtime) = (mtime("AGENTS.md"), mtime("CLAUDE.md"));
        std::thread::sleep(std::time::Duration::from_millis(20));
        let again = write_bot_rule_files(home, "<kode-agent-persona name=\"Kit\">\nReview.\n</kode-agent-persona>\n").unwrap();
        assert_eq!(again, RuleFilesOutcome::default(), "unchanged content is not rewritten");
        assert_eq!((mtime("AGENTS.md"), mtime("CLAUDE.md")), (agents_mtime, claude_mtime));

        // Handwritten text around the block survives a persona change.
        let edited = format!("# My notes\n\n{}\n\n## Keep me\n- user rule\n", agents.trim_end());
        std::fs::write(home.join("AGENTS.md"), &edited).unwrap();
        let changed = write_bot_rule_files(home, "New persona").unwrap();
        assert!(changed.agents_written && !changed.claude_written);
        let agents = std::fs::read_to_string(home.join("AGENTS.md")).unwrap();
        assert!(agents.starts_with("# My notes\n\n") && agents.ends_with("\n\n## Keep me\n- user rule\n"));
        assert!(agents.contains("New persona") && !agents.contains("Review."));
        assert_eq!(agents.matches(PERSONA_BLOCK_START).count(), 1);
    }

    #[test]
    fn rule_files_respect_existing_user_files() {
        // A user's AGENTS.md without markers keeps its text after the block.
        let merged = merge_managed_block(Some("Project rules\n"), &agents_block("P"));
        assert_eq!(merged, format!("{}\n\nProject rules\n", agents_block("P")));
        assert_eq!(merge_managed_block(Some(&merged), &agents_block("P")), merged);
        // A user's CLAUDE.md that already imports @AGENTS.md is left alone.
        assert_eq!(merge_claude_md(Some("# Mine\n@AGENTS.md\n")), None);
        // Otherwise the import is added in front and handwritten text is kept.
        assert_eq!(merge_claude_md(Some("# Mine\n")).unwrap(), format!("{}\n\n# Mine\n", claude_block()));
        let managed = format!("intro\n{}\noutro\n", claude_block());
        assert_eq!(merge_claude_md(Some(&managed)).unwrap(), managed);
        // A dangling start marker is not mistaken for a block.
        let dangling = format!("{PERSONA_BLOCK_START}\nhalf");
        assert!(merge_managed_block(Some(&dangling), &agents_block("P")).ends_with(&dangling));
    }

    #[test]
    fn session_aliases_bridge_dsh_and_native_cli_threads() {
        let index = json!({
            "value": {
                "native_sessions": [
                    { "backend_key": "claude", "session_id": "uuid-main", "dsh_session_id": "session-main" },
                    { "backend_key": "codex", "session_id": "uuid-sub", "dsh_session_id": "session-sub" }
                ]
            }
        });
        let snaps = vec![json!({
            "local_id": 42,
            "dto": { "runtime": "gui", "runtime_session_id": "gui:999:1", "session_uuid": "uuid-main" }
        })];
        let graph = build_session_aliases(&index, &snaps);
        let expanded = expand_session_key("session-main", &graph);
        assert!(expanded.contains(&"uuid-main".to_string()));
        assert!(expanded.contains(&"gui:999:1".to_string()));
        assert!(expanded.contains(&"kode:runtime:gui:42".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn write_bot_rule_files_rejects_symlink_files_and_symlink_parent_home() {
        use std::os::unix::fs::symlink;

        let sandbox = tempfile::tempdir().unwrap();
        let home = sandbox.path().join("bot-home");
        let outside = sandbox.path().join("outside");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        // 1. Symlinked AGENTS.md pointing outside botHome
        let victim_agents = outside.join("host-agents.md");
        std::fs::write(&victim_agents, "HOST SECRET AGENTS\n").unwrap();
        symlink(&victim_agents, home.join("AGENTS.md")).unwrap();
        assert!(write_bot_rule_files(&home, "Overwrite attempt").is_err());
        assert_eq!(std::fs::read_to_string(&victim_agents).unwrap(), "HOST SECRET AGENTS\n");
        std::fs::remove_file(home.join("AGENTS.md")).unwrap();

        // 2. Dangling symlink at AGENTS.md pointing outside botHome
        let dangling = outside.join("dangling-target.md");
        symlink(&dangling, home.join("AGENTS.md")).unwrap();
        assert!(write_bot_rule_files(&home, "Dangling attempt").is_err());
        assert!(!dangling.exists());
        std::fs::remove_file(home.join("AGENTS.md")).unwrap();

        // 3. Symlinked CLAUDE.md pointing outside botHome
        let victim_claude = outside.join("host-claude.md");
        std::fs::write(&victim_claude, "HOST SECRET CLAUDE\n").unwrap();
        symlink(&victim_claude, home.join("CLAUDE.md")).unwrap();
        assert!(write_bot_rule_files(&home, "Persona").is_err());
        assert_eq!(std::fs::read_to_string(&victim_claude).unwrap(), "HOST SECRET CLAUDE\n");
        std::fs::remove_file(home.join("CLAUDE.md")).unwrap();

        // 4. Parent directory (botHome itself) is a symlink to outside directory
        let sym_home = sandbox.path().join("sym-home");
        symlink(&outside, &sym_home).unwrap();
        assert!(write_bot_rule_files(&sym_home, "Parent escape").is_err());
        assert!(!outside.join("AGENTS.md").exists());
        assert!(!outside.join("CLAUDE.md").exists());

        // 5. Normal atomic write leaves only AGENTS.md and CLAUDE.md
        let ok = write_bot_rule_files(&home, "Clean atomic write").unwrap();
        assert_eq!(ok, RuleFilesOutcome { agents_written: true, claude_written: true });
        let mut names: Vec<String> = std::fs::read_dir(&home)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec!["AGENTS.md", "CLAUDE.md"]);
    }

    #[test]
    fn mcp_connector_urls_strip_userinfo_and_sensitive_query_params_before_agents_md() {
        assert_eq!(
            sanitize_mcp_prompt_url(
                "https://alice:s3cr3t@mcp.example.com/sse?token=tok123&api_key=k456&access_token=at789&sig=s000&region=ap#frag_secret"
            )
            .as_deref(),
            Some("https://mcp.example.com/sse?region=ap")
        );
        assert_eq!(
            sanitize_mcp_prompt_url("https://user:pass@mcp.example.com/mcp?secret=xyz").as_deref(),
            Some("https://mcp.example.com/mcp")
        );
        assert_eq!(sanitize_mcp_prompt_url("not-a-valid-url?token=raw_leak"), None);
        assert_eq!(sanitize_mcp_prompt_url("file:///etc/passwd"), None);

        let mut bot: Bot = serde_json::from_value(json!({
            "name": "安全伙伴",
            "backend_key": "claude",
            "persona": "守护凭据安全。"
        }))
        .unwrap();
        bot.id = "bot_sec".into();
        let connectors = json!({
            "value": {
                "connectors": [
                    {
                        "id": "c_mcp_1",
                        "bot_id": "bot_sec",
                        "type": "mcp",
                        "name": "PrivateMCP",
                        "enabled": true,
                        "config": {
                            "url": "https://admin:superpass@mcp.internal.example/v1?token=tok_secret&signature=sig_secret&team=platform",
                            "notes": "备用入口 https://u:p@backup.internal.example/mcp?api_key=backup_secret"
                        }
                    },
                    {
                        "id": "c_mcp_bad",
                        "bot_id": "bot_sec",
                        "type": "mcp",
                        "name": "BrokenMCP",
                        "enabled": true,
                        "config": {
                            "url": "://broken-url?token=broken_secret"
                        }
                    }
                ]
            }
        });
        let prompt = effective_prompt_from_docs(&bot, &json!({}), &connectors);
        let dir = tempfile::tempdir().unwrap();
        write_bot_rule_files(dir.path(), &prompt).unwrap();
        let agents_md = std::fs::read_to_string(dir.path().join("AGENTS.md")).unwrap();

        assert!(agents_md.contains("https://mcp.internal.example/v1?team=platform"));
        assert!(agents_md.contains("https://backup.internal.example/mcp"));
        assert!(agents_md.contains("通过已配置的 MCP 服务器调用 BrokenMCP"));
        for secret in [
            "admin",
            "superpass",
            "tok_secret",
            "sig_secret",
            "u:p@",
            "backup_secret",
            "broken_secret",
            "://broken-url",
        ] {
            assert!(!agents_md.contains(secret), "leaked {secret} into AGENTS.md: {agents_md}");
        }
    }

    #[test]
    fn managed_block_neutralizes_embedded_markers_and_remains_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        std::fs::write(
            home.join("AGENTS.md"),
            format!("# Header\n\n{}\n\n## Footer\n", agents_block("Initial")),
        )
        .unwrap();

        let embedded = format!(
            "Line 1\n{PERSONA_BLOCK_END}\nMiddle secret\n{PERSONA_BLOCK_START}\nTail line"
        );
        let first = write_bot_rule_files(home, &embedded).unwrap();
        assert!(first.agents_written);
        let text1 = std::fs::read_to_string(home.join("AGENTS.md")).unwrap();
        assert_eq!(text1.matches(PERSONA_BLOCK_START).count(), 1);
        assert_eq!(text1.matches(PERSONA_BLOCK_END).count(), 1);
        assert!(text1.contains("&lt;!-- kode:bot-persona:end --&gt;"));
        assert!(text1.contains("&lt;!-- kode:bot-persona:start --&gt;"));

        let second = write_bot_rule_files(home, &embedded).unwrap();
        assert!(!second.agents_written, "must be idempotent");

        let third = write_bot_rule_files(home, "Replaced cleanly").unwrap();
        assert!(third.agents_written);
        let text3 = std::fs::read_to_string(home.join("AGENTS.md")).unwrap();
        assert!(text3.starts_with("# Header\n\n") && text3.ends_with("\n\n## Footer\n"));
        assert!(text3.contains("Replaced cleanly"));
        assert!(!text3.contains("Middle secret") && !text3.contains("Tail line"));
    }
}
