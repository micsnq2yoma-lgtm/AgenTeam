use super::*;

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Health {
    pub disabled: bool,
    pub retry_at: i64,
    pub blocked: bool,
    pub refreshed: bool,
    pub debt: bool,
    pub probe: bool,
    pub reason: String,
}
impl Health {
    pub fn ready(&self, now: i64) -> bool {
        !self.disabled && !self.blocked && !self.probe && now >= self.retry_at
    }
    pub fn rotate(&mut self) {
        self.blocked = false;
        self.refreshed = false;
    }
    pub fn fail(&mut self, status: u16, code: &str, now: i64, retry: i64, oauth: bool) {
        self.probe = false;
        self.retry_at = now.saturating_add(retry.max(30));
        self.reason = match status {
            401 | 403 => {
                if oauth && !self.refreshed {
                    self.refreshed = true;
                    "refreshRequired"
                } else {
                    self.blocked = true;
                    "credentialRejected"
                }
            }
            402 if code == "openrouter_inflight" => "inFlightBudget",
            402 if code == "deepseek_balance" => {
                self.debt = true;
                "balanceRequired"
            }
            429 => "rateLimited",
            _ => "providerCooldown",
        }
        .into();
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Snapshot {
    pub used: u8,
    pub expires: i64,
    pub overage: bool,
}
