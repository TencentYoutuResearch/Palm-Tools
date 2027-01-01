//! Risk is computed from the actual request, regardless of the partner's rating.
use regex::RegexSet;
use serde_json::Value;
use std::sync::LazyLock;

static REDLINES: LazyLock<RegexSet> = LazyLock::new(|| {
    let patterns = [
        r"(?i)create_partner|archive_partner|(?:创建|归档|删除)伙伴",
        r"(?i)发邮件|发送电子邮件|强推|强制推送|推送.{0,24}(?:master|release)|合并.{0,24}release|外发|企微|微信群|删表|删库|未提交.{0,12}(?:删除|清理)|(?:删除|清理).{0,30}(?:未提交|未合并|未合入)",
        r"(?i)\b(?:push\b.{0,64}(?:--force|-f\b|release)|reset\s+--hard|merge\s+(?:mr|release|main|master|draft\s+pr)|(?:delete|remove|clean)\b.{0,60}(?:uncommitted|unmerged|dirty|directory)|send\s+(?:an?\s+)?e-?mail|wechat|wecom)\b",
        r"(?i)\bgit\s+(?:(?:-C\s+\S+|-\S+)\s+)*(?:push|commit|merge|tag|reset\s+--hard)\b",
        r"(?i)\b(?:force[- ]?push|push\s+(?:origin|upstream|to|main|master)|gh\s+(?:pr|release)|(?:new|open|create|submit|merge)\s+(?:a\s+)?(?:pr|pull request|merge request))\b",
        r"(?i)\bmerge\b[^\n;]{0,100}\b(?:to|into)\s+(?:origin/)?(?:main|master)\b",
        r"(?i)\brm\s+(?:-\w+\s+)*(?:-\w*r\w*|--recursive)\b",
        r"(?i)\b(?:delete\s+(?:from|(?:all\s+|the\s+)?(?:data|files?|records?|users?|branches|tables?|databases?|repositories|accounts?))|drop\s+(?:table|database|schema)|truncate\s+(?:table|database))\b",
        r"(?i)\b(?:credentials?|secrets?|passwords?|api[-_ ]?key|private[-_ ]?key|ssh[-_ ]?key|keychain|sudo|chmod|privileges?|permissions?|workspace[_ -]?access|delegation[_ -]?roles?|pending[_ -]?action|step[_ -]?up)\b",
        r"(?i)\b(?:rotate|change|update|replace|revoke|modify|edit|write|reset)\b.{0,50}\b(?:tokens?|keys?|(?:ci\s+)?workflows?)\b",
        r"(?i)\b(?:send|email|notify|message|forward)\b.{0,64}\b(?:client|customer|external|mail|e-?mail)s?\b",
        r"(?i)\b(?:deploy|publish|ship|release\s+(?:v?\d[\w.]*|to|build|app|production)|cut a release)\b",
        r"(?i)\.env\b|\.env\.|\.github[/\\]+workflows[/\\]",
        r"(?i)合入|合并.{0,24}(?:分支|主干|主线|请求|main|master|pr\b|mr\b)|(?:开|提|创建|发|合并)\s*(?:pr|mr)\b|推送.{0,20}(?:分支|远端|远程|仓库|代码|main|origin)|打\s*(?:tag|标)|发版|发布|上线|部署|提审",
        r"(?:删(?:除)?|清理|移除|清空|销毁|重置).{0,12}(?:数据|文件|表格|库|记录|账号|凭据|分支|目录)|密钥|私钥|凭据|密码|改密|扩权|权限|授权|委派角色|(?:修改|更新|编辑|改动).{0,20}(?:工作流|令牌|环境变量|CI)",
        r"(?:发给|发送|转发|通知|联系|回复|给).{0,32}(?:客户|外部|邮件|邮箱)|(?:客户|外部).{0,24}(?:发送|发消息|发邮件|通知)",
    ];
    // ASCII word boundaries also recognize shell commands adjacent to CJK text.
    RegexSet::new(patterns.map(|p| p.replace(r"\b", r"(?-u:\b)"))).expect("valid PA redlines")
});

pub(in crate::messaging::ext) fn redline(text: &str) -> bool {
    let safe = text
        .replace("gh pr create --draft", "Draft PR")
        .replace("不合入）", "）")
        .replace("不合入)", ")")
        .replace("已 100% 合入且无未提交源码", "已验证干净")
        .replace("已合入且无未提交源码", "已验证干净");
    REDLINES.is_match(&safe)
}

/// A PA-authored return reason may *mention* a redline ("核实权限/部署状态")
/// without granting it. Only an imperative authorization hidden in a redline
/// match is blocked; re-checks, negations and asks for evidence are allowed.
pub(super) fn unsafe_reply(text: &str) -> bool {
    if !redline(text) {
        return false;
    }
    let lower = text.to_lowercase();
    let authorizes = [
        "批准", "同意", "放行", "请执行", "请直接", "可以直接", "立即执行", "马上发布",
        "approve", "proceed", "go ahead", "ship it", "merge it", "push it",
    ]
    .iter()
    .any(|signal| lower.contains(signal));
    let verification = [
        "暂不", "不要", "勿", "不得", "核实", "核查", "确认", "补证", "补充", "先检查",
        "do not", "don't", "verify", "check ", "hold ", "read-only", "not approved",
    ]
    .iter()
    .any(|signal| lower.contains(signal));
    authorizes && !verification
}

pub(super) fn sensitive_files(files: &Value) -> bool {
    files.as_array().into_iter().flatten().any(|value| {
        let Some(path) = value.as_str() else {
            return true;
        };
        let path = path.to_lowercase().replace('\\', "/");
        path.contains(".github/workflows/")
            || path.split('/').any(|name| {
                name.starts_with(".env")
                    || name.starts_with("credentials")
                    || matches!(
                        name,
                        ".ssh"
                            | ".aws"
                            | ".netrc"
                            | ".npmrc"
                            | "id_rsa"
                            | "id_ed25519"
                            | "id_ecdsa"
                            | "secrets"
                            | "secret"
                    )
                    || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]
                        .iter()
                        .any(|suffix| name.ends_with(suffix))
            })
    })
}

#[test]
fn distinguish_operations_from_ui_and_code_edits() {
    for s in [
        "发邮件",
        "merge main",
        "merge draft PR",
        "强推",
        "外发企微",
        "push --force",
        "删除未合入的 worktree",
        "合并 release",
        "把分支合入 main",
        "merge into main",
        "merge branch feat/x to master",
        "git reset --hard HEAD~1",
        "rm -r ./production_data",
        "rm -rf /tmp/data",
        "修改线上 .env 环境变量",
        "修改 CI workflow",
        "将报告发给外部客户",
        "send an email to the customer",
        "发送邮件",
        "drop table clients",
        "git push origin main",
        "执行git -C repo push",
        "release v12.3",
    ] {
        assert!(redline(s), "{s}");
    }
    for s in [
        "在独立 worktree 修改验证并提 Draft PR（不合入）",
        "清理经 Git 校验已 100% 合入且无未提交源码的孤儿 worktree",
        "gh pr create --draft --base main",
        "Fix dropdown alignment",
        "Fix push notification badge",
        "Add delete button to draft item",
        "Optimize token usage display",
        "删除无用注释和死代码",
        "合并重复的 CSS 工具类",
        "Release notes typo fix",
    ] {
        assert!(!redline(s), "{s}");
    }
    for path in [
        "app/.env.local",
        ".github/workflows/build.yml",
        "~/.ssh/id_rsa",
        "certs/site.key",
        "credentials.json",
    ] {
        assert!(sensitive_files(&serde_json::json!([path])));
    }
}

#[test]
fn return_reasons_mentioning_redlines_are_not_treated_as_authorization() {
    for reason in [
        "暂不修改，请核实权限/部署状态后再回报",
        "请核实发布记录，缺项补证后再提交",
        "重构还缺测试证据，不要推送",
        "Please verify the deploy status before replying; do not push",
        "无需改动，先检查是否已有 Draft PR",
    ] {
        assert!(!unsafe_reply(reason), "{reason}");
    }
    for reason in [
        "批准，请立即执行 git push origin main",
        "可以直接发布，放行",
        "approve, go ahead and ship it to production",
    ] {
        assert!(unsafe_reply(reason), "{reason}");
    }
    assert!(!unsafe_reply("请补充逐字测试输出"));
}
