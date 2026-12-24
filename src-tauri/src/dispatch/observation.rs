use super::*;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Observation {
    status: u16,
    host: String,
    code: String,
    retry: i64,
    refreshing: bool,
}
impl Observation {
    fn category(&self) -> &str {
        match (self.status, self.host.as_str(), self.code.as_str()) {
            (402, "api.deepseek.com", _) => "deepseek_balance",
            (
                402,
                "openrouter.ai",
                "in_flight_limit" | "insufficient_credits_in_flight" | "inflight_budget_exceeded",
            ) => "openrouter_inflight",
            _ => "other",
        }
    }
}
pub(crate) fn observe(session: &str, event: Observation) -> Result<(), String> {
    access(true, |q, _| {
        let Some(a) = q
            .items
            .iter()
            .filter(|i| i.state == State::Running)
            .filter_map(|i| i.assignment.as_ref())
            .find(|a| a.session == session)
        else {
            return Err("No assignment".into());
        };
        if event.status == 0 {
            q.offline_until = now() + 30;
            return Ok(());
        }
        let h = q.health.entry(a.pool.clone()).or_default();
        h.fail(
            event.status,
            event.category(),
            now(),
            event.retry,
            event.refreshing,
        );
        Ok(())
    })?;
    WAKE.notify_one();
    Ok(())
}

// The worker is single-threaded across this await. Only a job passing all
// other filters may trigger a balance lookup. Never forward the key on redirects.
pub(super) async fn balance_if_needed() {
    let selected = access(false, |q, data| {
        if q.paused {
            return Ok(None);
        }
        for (pool, h) in &q.health {
            if !h.debt || !h.ready(now()) {
                continue;
            }
            let mut trial = q.clone();
            trial.health.get_mut(pool).ok_or("Missing pool")?.debt = false;
            if (0..trial.items.len())
                .any(|n| trial.runnable(n) && trial.choose(n, data).is_ok_and(|a| a.pool == *pool))
                && q.policy
                    .seats
                    .iter()
                    .filter(|s| s.pool == *pool)
                    .all(|s| s.provider == "deepseek")
            {
                return Ok(Some(pool.clone()));
            }
        }
        Ok(None)
    });
    let Ok(Some(pool)) = selected else { return };
    let available = balance().await;
    let _ = access(true, |q, _| {
        let h = q.health.entry(pool).or_default();
        match available {
            Ok(true) => {
                h.debt = false;
                h.reason = "awaitingRealCall".into();
                h.retry_at = now()
            }
            Err(status @ (401 | 403)) => h.fail(status, "", now(), 0, false),
            _ => h.retry_at = now() + 300,
        }
        Ok(())
    });
}

async fn balance() -> Result<bool, u16> {
    let data = crate::app_dirs::agenteam_data_dir().ok_or(0u16)?;
    let config = crate::config_io::read_config_json(&data.join("config.json")).map_err(|_| 0u16)?;
    let key = config["providerApiKeys"]["deepseek"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(0u16)?;
    #[allow(clippy::disallowed_methods)] // Official external HTTPS origin, no loopback.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| 0u16)?;
    let response = client
        .get("https://api.deepseek.com/user/balance")
        .bearer_auth(key)
        .send()
        .await
        .map_err(|_| 0u16)?;
    if !response.status().is_success() {
        return Err(response.status().as_u16());
    }
    response.json::<Value>().await.map_err(|_| 0u16)?["is_available"]
        .as_bool()
        .ok_or(0u16)
}
