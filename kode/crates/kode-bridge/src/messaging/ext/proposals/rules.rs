use super::*;
use crate::messaging::pa_home;
#[derive(Serialize, Deserialize)]
pub(super) struct Edit {
    pub before: String,
    pub after: String,
    #[serde(default)]
    pub rule_id: String,
    #[serde(default)]
    pub task_type: String,
}
impl Edit {
    pub fn validate(&self) -> Result<()> {
        if self.before == self.after
            || [&self.before, &self.after]
                .iter()
                .any(|x| x.len() > 4000 || x.contains(['\r', '\n', '\0']) || x.trim() != x.as_str())
        {
            return Err(denied(
                "Expected a single changed rule (empty string adds/removes)",
            ));
        }
        Ok(())
    }
    pub fn sop(&self, hub: &Hub, proposal_id: Option<&str>) -> Result<()> {
        self.validate()?;
        let dir = pa_home::ensure_pa_home(hub)?;
        let old = pa_home::read(&dir, "SOP.md")?;
        let mut number = None;
        for line in [&self.before, &self.after]
            .into_iter()
            .filter(|s| !s.is_empty())
        {
            let (n, body) = line
                .split_once(". ")
                .ok_or_else(|| denied("Use numbered SOP lines: 1. rule"))?;
            if n.parse::<u32>().unwrap_or(0) == 0
                || body.trim().is_empty()
                || number.replace(n).is_some_and(|prev| prev != n)
            {
                return Err(denied("Invalid SOP number"));
            }
        }
        let prefix = format!("{}. ", number.unwrap());
        let mut hit = false;
        let mut next = String::new();
        for line in old.split_inclusive('\n') {
            if line.starts_with(&prefix) {
                if hit || line.trim_end_matches(['\r', '\n']) != self.before {
                    return Err(denied("SOP changed"));
                }
                hit = true;
                if !self.after.is_empty() {
                    next.push_str(&self.after);
                    next.push('\n');
                }
            } else {
                next.push_str(line)
            }
        }
        if !hit {
            if !self.before.is_empty() {
                return Err(denied("Missing SOP rule"));
            }
            if !next.ends_with('\n') {
                next.push('\n')
            }
            next.push_str(&self.after);
            next.push('\n');
        }
        if !kode_relay_protocol::valid_pa_content("SOP.md", &next) {
            return Err(denied("Invalid SOP"));
        }
        if let Some(id) = proposal_id {
            pa_home::change(
                hub,
                &dir,
                "SOP.md",
                &json!({"proposal_id":id,"content":next,"expected_sha256":pa_home::hash(&old)}),
                true,
            )?;
        }
        Ok(())
    }
    pub fn dod(&self, hub: &Hub) -> Result<(Value, u64)> {
        self.validate()?;
        if !crate::messaging::model::valid_id(&self.rule_id) || self.task_type.trim().is_empty() {
            return Err(denied("DoD needs rule_id and task_type"));
        }
        let doc = hub.store.document("pa-dod")?;
        let mut rules = match &doc["value"] {
            Value::Null => vec![],
            Value::Array(a) => a.clone(),
            _ => return Err(denied("Invalid DoD document")),
        };
        let index = rules.iter().position(|r| r["id"] == self.rule_id);
        if let Some(i) = index {
            if rules[i]["rule"] != self.before || rules[i]["task_type"] != self.task_type {
                return Err(denied("DoD changed"));
            }
            rules.remove(i);
        } else if !self.before.is_empty() {
            return Err(denied("Missing DoD rule"));
        }
        if !self.after.is_empty() {
            rules.insert(
                index.unwrap_or(rules.len()),
                json!({"id":self.rule_id,"task_type":self.task_type,"rule":self.after}),
            );
        }
        Ok((json!(rules), doc["revision"].as_u64().unwrap_or_default()))
    }
}
