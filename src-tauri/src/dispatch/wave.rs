use super::*;
// One ledger per team and UTC billing day. Integer units only. In the absence
// of a verified price catalog the only supported unit is one dispatch.
#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Budget {
    settled: u64,
    pub(super) held: BTreeMap<String, u64>,
}
impl Budget {
    pub(super) fn reserve(&mut self, id: &str, worst: Option<u64>, limit: u64) -> bool {
        let Some(cost) = worst.filter(|v| *v > 0) else {
            return false;
        };
        if self.held.contains_key(id)
            || self
                .held
                .values()
                .try_fold(self.settled, |n, x| n.checked_add(*x))
                .and_then(|n| n.checked_add(cost))
                .is_none_or(|n| n > limit)
        {
            return false;
        }
        self.held.insert(id.into(), cost);
        true
    }
    pub(super) fn finish(&mut self, id: &str, actual: Option<u64>) -> Result<(), String> {
        let cap = *self.held.get(id).ok_or("Missing reservation")?;
        let debit = actual.unwrap_or_default();
        if debit > cap {
            return Err("Settlement exceeds reservation".into());
        }
        self.settled = self
            .settled
            .checked_add(debit)
            .ok_or("Settlement overflow")?;
        self.held.remove(id);
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Borrow {
    pub pool: String,
    since: i64,
    pub proven: bool,
}
impl Borrow {
    pub(super) fn new(pool: &str, since: i64) -> Self {
        Self {
            pool: pool.into(),
            since,
            proven: false,
        }
    }
    pub(super) fn restore(&self, time: i64, boundary: bool) -> bool {
        boundary && self.proven && time.saturating_sub(self.since) >= 600
    }
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Backup {
    pub primary: Seat,
    pub target: Seat,
}
impl Backup {
    pub(super) fn valid(&self) -> bool {
        let s = &self.primary;
        let b = &self.target;
        s.employee.is_some()
            && !s.session.is_empty()
            && s.team == b.team
            && s.root == b.root
            && s.workspace == b.workspace
            && s.role == b.role
            && s.family == b.family
            && !s.family.is_empty()
            && s.pool != b.pool
            && b.employee.is_none()
            && b.session.is_empty()
            && s.permission == b.permission
            && matches!(s.permission.as_str(), "plan" | "suggest")
            && !s.write
            && !b.write
            && !b.heavy
            && !b.browser
            && !b.provider.is_empty()
            && !b.model.is_empty()
            && !b.fingerprint.is_empty()
    }
}
impl Queue {
    pub(super) fn reserve_count(&mut self, n: usize, a: &Assignment) -> Result<(), String> {
        if !a.paid {
            return Ok(());
        }
        let t = &self.items[n].team;
        let limit = self
            .teams
            .get(t)
            .and_then(|v| v.metered.as_ref())
            .ok_or("Metered disabled")?;
        let key = format!("{}:{}", t, a.started / 86400);
        let b = self.budgets.entry(key).or_default();
        if !b.reserve(&a.message, Some(1), limit.daily as u64) {
            return Err("Daily limit".into());
        }
        Ok(())
    }
    pub(super) fn finish_count(&mut self, id: &str, charge: bool) -> Result<(), String> {
        for b in self.budgets.values_mut() {
            if b.held.contains_key(id) {
                b.finish(id, charge.then_some(1))?;
                if !charge {
                    self.refunded.insert(id.to_string());
                }
                return Ok(());
            }
        }
        Ok(())
    }
}
