//! The process-wide mail wiring shared by the Management API (Agent surface)
//! and the Settings commands (user surface). One account store, one OAuth
//! token keeper and one egress gate, so a refresh made for the Agent and a
//! sign-in made in Settings never race on two copies of the same state.

use std::sync::{Arc, OnceLock};

use super::account::MailAccountStore;
use super::egress::{HostEgress, MailEgress};
use super::oauth::{HttpTokenEndpoint, OAuthClientStore, OAuthTokens};
use super::service::{ImapSessions, MailService};
use super::vault::OsKeychainVault;

pub struct MailApp {
    pub store: Arc<MailAccountStore>,
    pub clients: Arc<OAuthClientStore>,
    pub endpoint: Arc<HttpTokenEndpoint>,
    pub egress: Arc<dyn MailEgress>,
    pub service: MailService,
}

/// `None` only when the AgenTeam data directory cannot be determined.
pub fn global() -> Option<&'static MailApp> {
    static APP: OnceLock<Option<MailApp>> = OnceLock::new();
    APP.get_or_init(|| {
        let config = crate::app_dirs::agenteam_data_dir()?.join("config.json");
        let vault = Arc::new(OsKeychainVault);
        let store = Arc::new(MailAccountStore::new(config.clone(), vault.clone()));
        let clients = Arc::new(OAuthClientStore::new(config, vault));
        let endpoint = Arc::new(HttpTokenEndpoint::google());
        let egress: Arc<dyn MailEgress> = Arc::new(HostEgress);
        let tokens = OAuthTokens::new(clients.clone(), endpoint.clone(), store.clone());
        let service = MailService::new(
            store.clone(),
            Arc::new(ImapSessions::new(egress.clone())),
            egress.clone(),
        )
        .with_oauth(Arc::new(tokens));
        Some(MailApp {
            store,
            clients,
            endpoint,
            egress,
            service,
        })
    })
    .as_ref()
}
