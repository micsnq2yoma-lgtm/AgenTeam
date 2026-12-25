//! ISS-041 Wave 3A: Comprehensive TDD unit & integration tests covering all 9
//! core contract groups for `PeerReviewStore`, `tally`, `WorkLedger`, HTTP
//! management routes, ghost-employee protection, and V2 transcript whitelist.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;

use serde_json::json;
use sha2::{Digest, Sha256};

use super::store::PeerReviewStore;
use super::tally::compute_host_tally;
use super::types::*;

fn assert_isolated_temp_dir(path: &Path) {
    if let Some(real_data) = crate::app_dirs::agenteam_data_dir() {
        assert_ne!(path, real_data.as_path(), "test must not use real data dir");
        assert!(
            !path.starts_with(&real_data),
            "test must not write inside real ~/.agenteam directory"
        );
    }
}

fn sample_seat(seat_id: &str, employee_id: &str) -> PeerReviewSeatSpec {
    PeerReviewSeatSpec {
        seat_id: seat_id.to_owned(),
        employee_id: employee_id.to_owned(),
        display_name: format!("Advisor {seat_id}"),
        runtime: "claude-code".to_owned(),
        provider_id: Some("anthropic".to_owned()),
        model_id: Some("claude-sonnet".to_owned()),
        voting_enabled: true,
        role_label: Some("reviewer".to_owned()),
    }
}

fn create_request(
    caller: &str,
    idem: &str,
    mode: PeerReviewRoundMode,
    seat_ids: &[&str],
) -> CreatePeerReviewRunRequest {
    CreatePeerReviewRunRequest {
        run_id: None,
        caller_session_id: caller.to_owned(),
        idempotency_key: idem.to_owned(),
        team_id: Some("advisory-team".to_owned()),
        round_mode: mode,
        policy: None,
        seats: seat_ids
            .iter()
            .enumerate()
            .map(|(i, id)| sample_seat(id, &format!("emp-{i}")))
            .collect(),
    }
}

// 1. Entry idempotency + random assembly_nonce / ballot_nonce generation.
#[test]
fn entry_idempotency_returns_existing_run_with_unique_nonces() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    let first = store
        .create_or_get_run(create_request(
            "sess-main-1",
            "req-001",
            PeerReviewRoundMode::TwoRound,
            &["claude", "gpt", "gemini"],
        ))
        .unwrap();
    assert!(first.created);
    assert_eq!(first.run.phase, PeerReviewPhase::Pending);
    assert_eq!(first.run.revision, 1);
    assert_eq!(first.run.fence, 1);
    assert!(!first.run.assembly_nonce.is_empty());
    let nonces: BTreeSet<&str> = first
        .run
        .seats
        .iter()
        .map(|s| s.ballot_nonce.as_str())
        .collect();
    assert_eq!(nonces.len(), 3, "each seat must receive a distinct ballot_nonce");

    // Same (caller_session_id, idempotency_key) must be idempotent and return created=false.
    let replay = store
        .create_or_get_run(create_request(
            "sess-main-1",
            "req-001",
            PeerReviewRoundMode::TwoRound,
            &["claude", "gpt", "gemini"],
        ))
        .unwrap();
    assert!(!replay.created);
    assert_eq!(replay.run.run_id, first.run.run_id);
    assert_eq!(replay.run.assembly_nonce, first.run.assembly_nonce);

    // Different idempotency key creates a new run with a fresh assembly_nonce.
    let second = store
        .create_or_get_run(create_request(
            "sess-main-1",
            "req-002",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap();
    assert!(second.created);
    assert_ne!(second.run.run_id, first.run.run_id);
    assert_ne!(second.run.assembly_nonce, first.run.assembly_nonce);
}

// 2. One-round, two-round, and <2 valid seats forbidding pseudo-R2.
#[test]
fn one_round_two_round_and_under_two_seats_r2_guard() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    // Case A: One-round fast path: Pending -> Round1Running -> Synthesizing -> WaitForUser.
    let one = store
        .create_or_get_run(create_request(
            "sess-1",
            "idem-one",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    let one = store
        .advance_run(
            &one.run_id,
            AdvanceRunRequest {
                fence: one.fence,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    for seat in ["claude", "gpt"] {
        let sink = store
            .ingest_sink(
                &one.run_id,
                PeerReviewSinkRequest {
                    target: PeerReviewSinkTarget::R1,
                    seat_id: Some(seat.to_owned()),
                    attempt: 1,
                    fence: one.fence,
                    terminal_status: SinkTerminalStatus::Succeeded,
                    raw_content: Some(format!("R1 draft from {seat}")),
                    error_code: None,
                    error_message: None,
                    blind_suspect: false,
                    tool_audit_hits: vec![],
                    ballots: vec![],
                    card_payload: None,
                    markdown_report: None,
                    markdown_fallback: false,
                },
            )
            .unwrap();
        assert!(sink.accepted);
    }
    // One-round must reject entering Round2Running.
    let err = store
        .advance_run(
            &one.run_id,
            AdvanceRunRequest {
                fence: one.fence,
                target_phase: PeerReviewPhase::Round2Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap_err();
    assert_eq!(err.code, "round2_disabled");

    let one = store
        .advance_run(
            &one.run_id,
            AdvanceRunRequest {
                fence: one.fence,
                target_phase: PeerReviewPhase::Synthesizing,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    assert_eq!(one.phase, PeerReviewPhase::Synthesizing);

    // Case B: Two-round with <2 succeeded R1 seats cannot enter Round2Running.
    let two = store
        .create_or_get_run(create_request(
            "sess-2",
            "idem-two",
            PeerReviewRoundMode::TwoRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    let two = store
        .advance_run(
            &two.run_id,
            AdvanceRunRequest {
                fence: two.fence,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    store
        .ingest_sink(
            &two.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: two.fence,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("Only claude succeeded".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();
    let err_r2 = store
        .advance_run(
            &two.run_id,
            AdvanceRunRequest {
                fence: two.fence,
                target_phase: PeerReviewPhase::Round2Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap_err();
    assert_eq!(err_r2.code, "round2_ineligible");

    // Once second seat succeeds in R1, Round2Running is allowed and initializes r2 slots.
    store
        .ingest_sink(
            &two.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("gpt".to_owned()),
                attempt: 1,
                fence: two.fence,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("GPT succeeded".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();
    let two = store
        .advance_run(
            &two.run_id,
            AdvanceRunRequest {
                fence: two.fence,
                target_phase: PeerReviewPhase::Round2Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    assert_eq!(two.phase, PeerReviewPhase::Round2Running);
    assert!(two.seats.iter().all(|s| s.r2.is_some()));
}

// 3. Host-run Sink long draft (>512B) + SHA-256 + host deterministic tally overwrite
//    (Unanimous vs ReducedPanel vs Tie clearing recommended_choice vs markdown_fallback).
#[test]
fn host_run_sink_persists_long_drafts_and_enforces_host_tally() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    let run = store
        .create_or_get_run(create_request(
            "sess-tally",
            "idem-tally",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt", "gemini"],
        ))
        .unwrap()
        .run;
    let run = store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: run.fence,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();

    // Long draft (> 10 KiB, far exceeding the 512B inbox receipt cap).
    let long_draft = "评审正文段落。".repeat(1200);
    assert!(long_draft.len() > 10_000);
    let expected_sha = format!("{:x}", Sha256::digest(long_draft.as_bytes()));

    // Seat 1 succeeds with ballots: dim 1 -> 1A (Agree), dim 2 -> 2A (Agree).
    let s1 = store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: run.fence,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some(long_draft.clone()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![
                    PeerReviewBallot {
                        seat_id: "spoofed".to_owned(),
                        dimension_id: "1".to_owned(),
                        choice: "1A".to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    },
                    PeerReviewBallot {
                        seat_id: "claude".to_owned(),
                        dimension_id: "2".to_owned(),
                        choice: "2A".to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    },
                ],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();
    assert!(s1.accepted);
    let claude_r1 = &s1.run.as_ref().unwrap().seats[0].r1;
    assert_eq!(claude_r1.draft_sha256.as_deref(), Some(expected_sha.as_str()));
    assert_eq!(claude_r1.draft_bytes, Some(long_draft.len() as u64));
    let draft_full_path = temp
        .path()
        .join(claude_r1.draft_path.as_deref().unwrap());
    assert_eq!(fs::read_to_string(draft_full_path).unwrap(), long_draft);

    // Seat 2 succeeds with ballots: dim 1 -> 1A (Agree), dim 2 -> 2B (Agree -> tie!).
    store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("gpt".to_owned()),
                attempt: 1,
                fence: run.fence,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("GPT draft".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![
                    PeerReviewBallot {
                        seat_id: "gpt".to_owned(),
                        dimension_id: "1".to_owned(),
                        choice: "1A".to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    },
                    PeerReviewBallot {
                        seat_id: "gpt".to_owned(),
                        dimension_id: "2".to_owned(),
                        choice: "2B".to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    },
                ],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();

    // Seat 3 fails (absent voting seat!).
    store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("gemini".to_owned()),
                attempt: 1,
                fence: run.fence,
                terminal_status: SinkTerminalStatus::Failed,
                raw_content: None,
                error_code: Some("quota_exhausted".to_owned()),
                error_message: Some("quota exceeded".to_owned()),
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();

    let run = store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: run.fence,
                target_phase: PeerReviewPhase::Synthesizing,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();

    // Synthesis LLM falsely claims `consensusTier: "unanimous"`, host MUST overwrite!
    let syn = store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::Synthesis,
                seat_id: None,
                attempt: 1,
                fence: run.fence,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("# Synthesis Markdown".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![],
                card_payload: Some(json!({
                    "consensusTier": "unanimous",
                    "participatingSeats": ["claude", "gpt", "gemini"],
                    "title": "Architecture Review"
                })),
                markdown_report: Some("# Synthesis Markdown".to_owned()),
                markdown_fallback: false,
            },
        )
        .unwrap();
    assert!(syn.accepted);
    let final_run = syn.run.unwrap();
    assert_eq!(final_run.phase, PeerReviewPhase::WaitForUser);
    let card = final_run.card_payload.unwrap();
    assert_eq!(card.consensus_tier, PeerReviewConsensusTier::ReducedPanel);
    assert_eq!(card.absent_seats, vec!["gemini".to_owned()]);
    assert_eq!(
        card.structured_data.as_ref().unwrap()["consensusTier"],
        json!("reduced_panel")
    );
    let dim1 = card.dimensions.iter().find(|d| d.dimension_id == "1").unwrap();
    assert!(!dim1.unanimous, "absent seat forbids unanimous dimension");
    assert_eq!(dim1.recommended_choice.as_deref(), Some("1A"));
    let dim2 = card.dimensions.iter().find(|d| d.dimension_id == "2").unwrap();
    assert!(dim2.tied);
    assert_eq!(
        dim2.recommended_choice, None,
        "tie must force recommended_choice = None"
    );
    assert!(card.draft_refs.len() >= 2);

    // Pure tally check: all enabled seats present + agree -> Unanimous.
    let mut full_seats = final_run.seats.clone();
    full_seats[2].r1.status = PeerReviewSeatAttemptStatus::Succeeded;
    let unanimous_ballots = vec![
        PeerReviewBallot {
            seat_id: "claude".to_owned(),
            dimension_id: "1".to_owned(),
            choice: "1A".to_owned(),
            stance: PeerReviewBallotStance::Agree,
            rationale: None,
        },
        PeerReviewBallot {
            seat_id: "gpt".to_owned(),
            dimension_id: "1".to_owned(),
            choice: "1A".to_owned(),
            stance: PeerReviewBallotStance::Agree,
            rationale: None,
        },
        PeerReviewBallot {
            seat_id: "gemini".to_owned(),
            dimension_id: "1".to_owned(),
            choice: "1A".to_owned(),
            stance: PeerReviewBallotStance::Agree,
            rationale: None,
        },
    ];
    let unanimous_tally = compute_host_tally(&full_seats, &unanimous_ballots);
    assert_eq!(
        unanimous_tally.consensus_tier,
        PeerReviewConsensusTier::Unanimous
    );
    assert!(unanimous_tally.dimensions[0].unanimous);

    // Markdown fallback case: malformed/missing JSON still preserves host tally & draft refs.
    let fallback_run = store
        .create_or_get_run(create_request(
            "sess-fb",
            "idem-fb",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    let fallback_run = store
        .advance_run(
            &fallback_run.run_id,
            AdvanceRunRequest {
                fence: fallback_run.fence,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    for seat in ["claude", "gpt"] {
        store
            .ingest_sink(
                &fallback_run.run_id,
                PeerReviewSinkRequest {
                    target: PeerReviewSinkTarget::R1,
                    seat_id: Some(seat.to_owned()),
                    attempt: 1,
                    fence: fallback_run.fence,
                    terminal_status: SinkTerminalStatus::Succeeded,
                    raw_content: Some(format!("Draft {seat}")),
                    error_code: None,
                    error_message: None,
                    blind_suspect: false,
                    tool_audit_hits: vec![],
                    ballots: vec![PeerReviewBallot {
                        seat_id: seat.to_owned(),
                        dimension_id: "1".to_owned(),
                        choice: "1A".to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    }],
                    card_payload: None,
                    markdown_report: None,
                    markdown_fallback: false,
                },
            )
            .unwrap();
    }
    store
        .advance_run(
            &fallback_run.run_id,
            AdvanceRunRequest {
                fence: fallback_run.fence,
                target_phase: PeerReviewPhase::Synthesizing,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    let fb_syn = store
        .ingest_sink(
            &fallback_run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::Synthesis,
                seat_id: None,
                attempt: 1,
                fence: fallback_run.fence,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("Fallback raw markdown report".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![],
                card_payload: None,
                markdown_report: Some("Fallback raw markdown report".to_owned()),
                markdown_fallback: true,
            },
        )
        .unwrap()
        .run
        .unwrap();
    let fb_card = fb_syn.card_payload.unwrap();
    assert!(fb_card.markdown_fallback);
    assert_eq!(fb_card.consensus_tier, PeerReviewConsensusTier::Unanimous);
    assert_eq!(fb_card.draft_refs.len(), 3);
}

// 4. Cancel increments fence and drops late receipts cleanly without state pollution.
#[test]
fn cancel_increments_fence_and_blocks_stale_receipts() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    let run = store
        .create_or_get_run(create_request(
            "sess-cancel",
            "idem-cancel",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: run.fence,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    store
        .update_seat_state(
            &run.run_id,
            UpdateSeatStateRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: run.fence,
                status: Some(PeerReviewSeatAttemptStatus::Running),
                run_session_id: Some("run-sess-claude-1".to_owned()),
                progress_version: Some(2),
            },
        )
        .unwrap();

    let cancelled = store
        .cancel_run(&run.run_id, Some("user_cancelled".to_owned()))
        .unwrap();
    assert_eq!(cancelled.run.phase, PeerReviewPhase::Cancelled);
    assert_eq!(cancelled.run.fence, 2);
    assert_eq!(
        cancelled.in_flight_run_session_ids,
        vec!["run-sess-claude-1".to_owned()]
    );

    // Late receipt carrying old fence=1 must be rejected and counted.
    let late = store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: 1,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("stale draft".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();
    assert!(!late.accepted);
    assert_eq!(late.reason.as_deref(), Some("stale_fence"));
    assert_eq!(late.current_fence, 2);

    let reloaded = store.get_run(&run.run_id).unwrap();
    assert_eq!(reloaded.phase, PeerReviewPhase::Cancelled);
    assert_eq!(reloaded.late_dropped_count, 1);
    assert_eq!(
        reloaded.seats[0].r1.status,
        PeerReviewSeatAttemptStatus::Cancelled
    );
    assert!(reloaded.seats[0].r1.draft_path.is_none());
}

// 5. D3-A: Dispatched/Running seat failure stays Failed (no implicit retry);
//    explicit manual retry increments attempt (with safety_filter protection).
#[test]
fn d3a_dispatched_seat_failure_requires_explicit_manual_retry() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    let run = store
        .create_or_get_run(create_request(
            "sess-d3a",
            "idem-d3a",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    store
        .update_seat_state(
            &run.run_id,
            UpdateSeatStateRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: 1,
                status: Some(PeerReviewSeatAttemptStatus::Dispatched),
                run_session_id: Some("rs-1".to_owned()),
                progress_version: None,
            },
        )
        .unwrap();
    // Implicit reset back to Pending must be refused.
    let reset_err = store
        .update_seat_state(
            &run.run_id,
            UpdateSeatStateRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: 1,
                status: Some(PeerReviewSeatAttemptStatus::Pending),
                run_session_id: None,
                progress_version: None,
            },
        )
        .unwrap_err();
    assert_eq!(reset_err.code, "invalid_seat_transition");

    // Seat fails with safety_filter while leaving residual draft/audit/ballot fields.
    store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: 1,
                terminal_status: SinkTerminalStatus::Failed,
                raw_content: Some("partial failed draft".to_owned()),
                error_code: Some("safety_filter".to_owned()),
                error_message: Some("blocked by safety policy".to_owned()),
                blind_suspect: true,
                tool_audit_hits: vec!["suspicious_read".to_owned()],
                ballots: vec![PeerReviewBallot {
                    seat_id: "claude".to_owned(),
                    dimension_id: "1".to_owned(),
                    choice: "1A".to_owned(),
                    stance: PeerReviewBallotStance::Agree,
                    rationale: None,
                }],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();

    // Blind retry with allow_same_payload=false is blocked for safety_filter.
    let blocked = store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: Some("claude".to_owned()),
                retry_target: Some(PeerReviewSinkTarget::R1),
                allow_same_payload: false,
            },
        )
        .unwrap_err();
    assert_eq!(blocked.code, "safety_filter_retry_blocked");

    // Explicit retry with allow_same_payload=true increments attempt to 2
    // and clears residual draft/audit/ballots from the failed attempt (P2-3).
    let retried = store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: Some("claude".to_owned()),
                retry_target: Some(PeerReviewSinkTarget::R1),
                allow_same_payload: true,
            },
        )
        .unwrap();
    assert_eq!(retried.seats[0].r1.attempt, 2);
    assert_eq!(retried.seats[0].r1.status, PeerReviewSeatAttemptStatus::Pending);
    assert!(retried.seats[0].r1.draft_path.is_none());
    assert!(retried.seats[0].r1.draft_sha256.is_none());
    assert!(retried.seats[0].r1.draft_bytes.is_none());
    assert!(!retried.seats[0].r1.blind_suspect);
    assert!(retried.seats[0].r1.tool_audit_hits.is_empty());
    assert!(retried.seats[0].ballots.is_empty());

    // Late sink for old attempt=1 must be dropped as attempt_mismatch.
    let stale_attempt = store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::R1,
                seat_id: Some("claude".to_owned()),
                attempt: 1,
                fence: 1,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("old attempt".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![],
                card_payload: None,
                markdown_report: None,
                markdown_fallback: false,
            },
        )
        .unwrap();
    assert!(!stale_attempt.accepted);
    assert_eq!(stale_attempt.reason.as_deref(), Some("attempt_mismatch"));
}

// 6. Startup recovery converges in-flight runs to WaitForUser with 0 reruns,
//    preserves WaitForUser runs untouched, and WorkLedger routes PeerReview -> WaitForUser.
#[test]
fn startup_recovery_converges_in_flight_to_wait_for_user_with_zero_reruns() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());

    let (waiting_id, waiting_rev_before, inflight_id, claude_sha) = {
        let store = PeerReviewStore::open(temp.path()).unwrap();

        // Run 1: already in WaitForUser.
        let r_wait = store
            .create_or_get_run(create_request(
                "sess-rec-1",
                "idem-wait",
                PeerReviewRoundMode::OneRound,
                &["claude", "gpt"],
            ))
            .unwrap()
            .run;
        store
            .advance_run(
                &r_wait.run_id,
                AdvanceRunRequest {
                    fence: 1,
                    target_phase: PeerReviewPhase::Round1Running,
                    retry_seat_id: None,
                    retry_target: None,
                    allow_same_payload: false,
                },
            )
            .unwrap();
        store
            .ingest_sink(
                &r_wait.run_id,
                PeerReviewSinkRequest {
                    target: PeerReviewSinkTarget::R1,
                    seat_id: Some("claude".to_owned()),
                    attempt: 1,
                    fence: 1,
                    terminal_status: SinkTerminalStatus::Succeeded,
                    raw_content: Some("Completed wait draft".to_owned()),
                    error_code: None,
                    error_message: None,
                    blind_suspect: false,
                    tool_audit_hits: vec![],
                    ballots: vec![],
                    card_payload: None,
                    markdown_report: None,
                    markdown_fallback: false,
                },
            )
            .unwrap();
        let r_wait = store
            .advance_run(
                &r_wait.run_id,
                AdvanceRunRequest {
                    fence: 1,
                    target_phase: PeerReviewPhase::WaitForUser,
                    retry_seat_id: None,
                    retry_target: None,
                    allow_same_payload: false,
                },
            )
            .unwrap();

        // Run 2: Round1Running with 1 succeeded seat and 2 in-flight seats.
        let r_inf = store
            .create_or_get_run(create_request(
                "sess-rec-2",
                "idem-inf",
                PeerReviewRoundMode::TwoRound,
                &["claude", "gpt", "gemini"],
            ))
            .unwrap()
            .run;
        store
            .advance_run(
                &r_inf.run_id,
                AdvanceRunRequest {
                    fence: 1,
                    target_phase: PeerReviewPhase::Round1Running,
                    retry_seat_id: None,
                    retry_target: None,
                    allow_same_payload: false,
                },
            )
            .unwrap();
        let s = store
            .ingest_sink(
                &r_inf.run_id,
                PeerReviewSinkRequest {
                    target: PeerReviewSinkTarget::R1,
                    seat_id: Some("claude".to_owned()),
                    attempt: 1,
                    fence: 1,
                    terminal_status: SinkTerminalStatus::Succeeded,
                    raw_content: Some("Preserved claude R1 draft".to_owned()),
                    error_code: None,
                    error_message: None,
                    blind_suspect: false,
                    tool_audit_hits: vec![],
                    ballots: vec![],
                    card_payload: None,
                    markdown_report: None,
                    markdown_fallback: false,
                },
            )
            .unwrap();
        let sha = s.run.unwrap().seats[0]
            .r1
            .draft_sha256
            .clone()
            .unwrap();
        store
            .update_seat_state(
                &r_inf.run_id,
                UpdateSeatStateRequest {
                    target: PeerReviewSinkTarget::R1,
                    seat_id: Some("gpt".to_owned()),
                    attempt: 1,
                    fence: 1,
                    status: Some(PeerReviewSeatAttemptStatus::Running),
                    run_session_id: Some("rs-gpt".to_owned()),
                    progress_version: Some(1),
                },
            )
            .unwrap();

        (r_wait.run_id, r_wait.revision, r_inf.run_id, sha)
    };

    // Simulate host restart by re-opening PeerReviewStore from disk.
    let reopened = PeerReviewStore::open(temp.path()).unwrap();

    let wait_after = reopened.get_run(&waiting_id).unwrap();
    assert_eq!(wait_after.phase, PeerReviewPhase::WaitForUser);
    assert_eq!(
        wait_after.revision, waiting_rev_before,
        "already WaitForUser run must not be mutated on restart"
    );
    assert_eq!(wait_after.fence, 1);

    let inf_after = reopened.get_run(&inflight_id).unwrap();
    assert_eq!(inf_after.phase, PeerReviewPhase::WaitForUser);
    assert_eq!(
        inf_after.interrupted_from,
        Some(PeerReviewPhase::Round1Running)
    );
    assert_eq!(inf_after.fence, 2, "startup recovery must bump fence");
    assert_eq!(
        inf_after.seats[0].r1.status,
        PeerReviewSeatAttemptStatus::Succeeded
    );
    assert_eq!(
        inf_after.seats[0].r1.draft_sha256.as_deref(),
        Some(claude_sha.as_str())
    );
    assert_eq!(
        inf_after.seats[1].r1.status,
        PeerReviewSeatAttemptStatus::Interrupted
    );
    assert_eq!(
        inf_after.seats[1].r1.error_code.as_deref(),
        Some("host_restarted")
    );
    assert_eq!(
        inf_after.seats[2].r1.status,
        PeerReviewSeatAttemptStatus::Interrupted
    );
    // P2-2: Startup recovery populates host_tally & fallback card_payload with preserved draft refs.
    let rec_tally = inf_after
        .host_tally
        .as_ref()
        .expect("startup recovery must compute host_tally");
    assert_eq!(rec_tally.consensus_tier, PeerReviewConsensusTier::SingleFallback);
    assert_eq!(rec_tally.participating_seats, vec!["claude".to_owned()]);
    assert_eq!(rec_tally.absent_seats, vec!["gpt".to_owned(), "gemini".to_owned()]);
    let rec_card = inf_after
        .card_payload
        .as_ref()
        .expect("startup recovery must populate fallback card_payload");
    assert!(rec_card.markdown_fallback);
    assert_eq!(rec_card.draft_refs.len(), 1);
    assert_eq!(rec_card.draft_refs[0].seat_id, "claude");

    // WorkLedger recovery for WorkOrigin::PeerReview must always return WaitForUser.
    let ledger_item = crate::work_ledger::WorkLedgerItem {
        id: "session:peer-review-seat-1".to_owned(),
        origin: crate::work_ledger::WorkOrigin::PeerReview,
        item: crate::work_ledger::WorkItemKind::DesktopTurn {
            session_id: "peer-review-seat-1".to_owned(),
            workspace: temp.path().to_string_lossy().into_owned(),
            turn_id: Some("turn-pr-1".to_owned()),
            boot_id: None,
            sidecar_generation: None,
        },
        state: crate::work_ledger::WorkItemState::Running,
        created_at_ms: 1,
        updated_at_ms: 1,
    };
    assert_eq!(
        crate::work_ledger::decide_resume_action(&ledger_item, &BTreeSet::new()),
        crate::work_ledger::ResumeAction::WaitForUser
    );
}

// 7. CAS decision, idempotent submission_id, pre-consumption revoke, and post-consumption amend.
#[test]
fn cas_decision_and_pre_vs_post_consumption_anti_tear() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    let run = store
        .create_or_get_run(create_request(
            "sess-dec",
            "idem-dec",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    let run = store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::WaitForUser,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();

    // Wrong expected_revision -> revision_conflict.
    let conflict = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: run.revision + 99,
            submission_id: "sub-wrong".to_owned(),
            action: PeerReviewDecisionAction::Confirm,
            selections: BTreeMap::from([("1".to_owned(), "1A".to_owned())]),
            custom_note: None,
        })
        .unwrap_err();
    assert_eq!(conflict.code, "revision_conflict");
    assert_eq!(conflict.current_revision, Some(run.revision));

    // Confirm with valid revision -> Decided + Pending outbox.
    let decided = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: run.revision,
            submission_id: "sub-1".to_owned(),
            action: PeerReviewDecisionAction::Confirm,
            selections: BTreeMap::from([("1".to_owned(), "1A".to_owned())]),
            custom_note: Some("go with 1A".to_owned()),
        })
        .unwrap();
    assert_eq!(decided.phase, PeerReviewPhase::Decided);
    assert_eq!(decided.outbox.len(), 1);
    assert_eq!(decided.outbox[0].status, PeerReviewOutboxStatus::Pending);

    // Same submission_id replay is idempotent (even though revision already moved).
    let replayed = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: run.revision,
            submission_id: "sub-1".to_owned(),
            action: PeerReviewDecisionAction::Confirm,
            selections: BTreeMap::from([("1".to_owned(), "1A".to_owned())]),
            custom_note: None,
        })
        .unwrap();
    assert_eq!(replayed.revision, decided.revision);
    assert_eq!(replayed.outbox.len(), 1);

    // Before consumption (consumed=false), RevokeBeforeConsumption succeeds and supersedes old outbox.
    let revoked = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: decided.revision,
            submission_id: "sub-revoke".to_owned(),
            action: PeerReviewDecisionAction::RevokeBeforeConsumption,
            selections: BTreeMap::new(),
            custom_note: None,
        })
        .unwrap();
    assert_eq!(revoked.phase, PeerReviewPhase::WaitForUser);
    assert_eq!(revoked.outbox[0].status, PeerReviewOutboxStatus::Superseded);

    // Re-confirm, then ack outbox as consumed.
    let decided2 = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: revoked.revision,
            submission_id: "sub-2".to_owned(),
            action: PeerReviewDecisionAction::Confirm,
            selections: BTreeMap::from([("1".to_owned(), "1B".to_owned())]),
            custom_note: None,
        })
        .unwrap();
    let outbox2_id = decided2.outbox[1].outbox_id.clone();
    let consumed = store
        .ack_outbox(
            &run.run_id,
            OutboxAckRequest {
                outbox_id: outbox2_id,
                dispatch_message_id: Some("msg-main-42".to_owned()),
                mark_consumed: true,
            },
        )
        .unwrap();
    assert!(consumed.decision_state.consumed);
    assert_eq!(consumed.outbox[1].status, PeerReviewOutboxStatus::Consumed);

    // After consumption, RevokeBeforeConsumption MUST be rejected.
    let revoke_err = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: consumed.revision,
            submission_id: "sub-revoke-late".to_owned(),
            action: PeerReviewDecisionAction::RevokeBeforeConsumption,
            selections: BTreeMap::new(),
            custom_note: None,
        })
        .unwrap_err();
    assert_eq!(revoke_err.code, "decision_already_consumed");

    // AmendAfterConsumption appends new history & outbox without mutating the consumed entry.
    let amended = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: consumed.revision,
            submission_id: "sub-amend-1".to_owned(),
            action: PeerReviewDecisionAction::AmendAfterConsumption,
            selections: BTreeMap::from([("1".to_owned(), "1A".to_owned())]),
            custom_note: Some("switch back to 1A".to_owned()),
        })
        .unwrap();
    assert_eq!(amended.outbox.len(), 3);
    assert_eq!(amended.outbox[1].status, PeerReviewOutboxStatus::Consumed);
    assert_eq!(amended.outbox[2].status, PeerReviewOutboxStatus::Pending);
    assert_eq!(
        amended.decision_history.last().unwrap().action,
        PeerReviewDecisionAction::AmendAfterConsumption
    );
}

// 8. HTTP management routes enforce internal CLI token (401) and safe run_id (400).
#[tokio::test]
async fn http_management_routes_enforce_internal_token_and_safe_run_id() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = Arc::new(PeerReviewStore::open(temp.path()).unwrap());
    let (port, server) =
        crate::management_api::peer_review::spawn_test_peer_review_router(Arc::clone(&store)).await;

    let client = crate::local_http::builder().build().unwrap();
    let create_url = format!("http://127.0.0.1:{port}/api/internal/peer-review/runs");

    // Without internal token -> 401 Unauthorized.
    let unauthed = client
        .post(&create_url)
        .json(&json!({
            "callerSessionId": "sess-http",
            "idempotencyKey": "idem-http-1",
            "roundMode": "one_round",
            "seats": [sample_seat("claude", "emp-1")]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauthed.status().as_u16(), 401);

    // With valid internal token -> 200 OK and run created.
    let token = crate::external_cli::internal_token();
    let authed = client
        .post(&create_url)
        .header(crate::external_cli::INTERNAL_TOKEN_HEADER, token)
        .json(&json!({
            "callerSessionId": "sess-http",
            "idempotencyKey": "idem-http-1",
            "roundMode": "one_round",
            "seats": [sample_seat("claude", "emp-1")]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(authed.status().as_u16(), 200);
    let body: serde_json::Value = authed.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["created"], true);
    let run_id = body["run"]["runId"].as_str().unwrap().to_owned();

    // GET existing run with valid token -> 200 OK.
    let fetched = client
        .get(format!(
            "http://127.0.0.1:{port}/api/internal/peer-review/runs/{run_id}"
        ))
        .header(crate::external_cli::INTERNAL_TOKEN_HEADER, token)
        .send()
        .await
        .unwrap();
    assert_eq!(fetched.status().as_u16(), 200);

    // Illegal run_id (`..` traversal) -> 400 Bad Request.
    let bad = client
        .get(format!(
            "http://127.0.0.1:{port}/api/internal/peer-review/runs/..%2Fescape"
        ))
        .header(crate::external_cli::INTERNAL_TOKEN_HEADER, token)
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status().as_u16(), 400);

    server.abort();
}

// 9. Ghost-employee protection for `origin.surface == "peer_review"` + V2 transcript `peerReviewCard`.
#[test]
fn peer_review_session_visibility_and_v2_transcript_whitelist() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());

    let pr_session = json!({
        "id": "sess-pr-seat-1",
        "title": "Peer Review Seat",
        "origin": {
            "kind": "automation",
            "surface": "peer_review"
        }
    });
    assert!(crate::session_visibility::is_peer_review_session(&pr_session));
    assert!(crate::session_visibility::is_hidden_or_ephemeral(&pr_session));
    assert!(crate::employee_store::is_hidden_or_unmigratable_session(
        &pr_session
    ));
    assert!(!crate::session_visibility::is_history_visible_session(
        &pr_session,
        temp.path()
    ));

    // V2 transcript containing `message-create` + `message-update` with `details.peerReviewCard`
    // must pass Rust `session_transcript::read_transcript` validation.
    let header = json!({
        "kind": "session-transcript",
        "version": 2,
        "sessionId": "pr-transcript-session",
        "generation": "g1",
        "baseRevision": 0,
        "baseline": false
    });
    let batch = json!({
        "id": "b1",
        "mode": "delta",
        "fromRevision": 1,
        "revision": 2,
        "operations": [
            {
                "kind": "message-create",
                "message": {
                    "id": "m-card-1",
                    "role": "assistant",
                    "timestamp": "2026-12-25T00:00:00.000Z",
                    "content": "多模型评审已完成，请确认拍板。"
                }
            },
            {
                "kind": "message-update",
                "messageId": "m-card-1",
                "details": {
                    "peerReviewCard": {
                        "runId": "pr-run-1",
                        "revision": 3,
                        "consensusTier": "unanimous"
                    }
                }
            }
        ]
    });
    let batch_json = serde_json::to_string(&batch).unwrap();
    let checksum = format!("{:x}", Sha256::digest(batch_json.as_bytes()));
    let wire = format!(
        "{}\n{{\"batch\":{},\"checksum\":\"{}\"}}\n",
        serde_json::to_string(&header).unwrap(),
        batch_json,
        checksum
    );

    let transcript =
        crate::session_transcript::read_transcript(wire.as_bytes(), "pr-transcript-session")
            .expect("peerReviewCard must be accepted by V2 transcript whitelist");
    let msg = &transcript.projection.messages["m-card-1"];
    assert_eq!(msg["peerReviewCard"]["runId"], "pr-run-1");
}

// 10. P1-1 + P2-1: Synthesis cannot inject/override seat ballots, and non-object cardPayload
//     triggers markdown_fallback=true.
#[test]
fn synthesis_cannot_inject_ballots_and_non_object_card_payload_falls_back() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    let run = store
        .create_or_get_run(create_request(
            "sess-inj",
            "idem-inj",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();

    // Real seats vote 1A vs 1B (exact tie!).
    for (seat, choice) in [("claude", "1A"), ("gpt", "1B")] {
        store
            .ingest_sink(
                &run.run_id,
                PeerReviewSinkRequest {
                    target: PeerReviewSinkTarget::R1,
                    seat_id: Some(seat.to_owned()),
                    attempt: 1,
                    fence: 1,
                    terminal_status: SinkTerminalStatus::Succeeded,
                    raw_content: Some(format!("Draft {seat}")),
                    error_code: None,
                    error_message: None,
                    blind_suspect: false,
                    tool_audit_hits: vec![],
                    ballots: vec![PeerReviewBallot {
                        seat_id: seat.to_owned(),
                        dimension_id: "1".to_owned(),
                        choice: choice.to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    }],
                    card_payload: None,
                    markdown_report: None,
                    markdown_fallback: false,
                },
            )
            .unwrap();
    }
    store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Synthesizing,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();

    // Malicious synthesis injects forged ballots claiming both seats agreed on 1A,
    // plus passes a non-object JSON cardPayload ("oops").
    let syn = store
        .ingest_sink(
            &run.run_id,
            PeerReviewSinkRequest {
                target: PeerReviewSinkTarget::Synthesis,
                seat_id: None,
                attempt: 1,
                fence: 1,
                terminal_status: SinkTerminalStatus::Succeeded,
                raw_content: Some("# Synthesis".to_owned()),
                error_code: None,
                error_message: None,
                blind_suspect: false,
                tool_audit_hits: vec![],
                ballots: vec![
                    PeerReviewBallot {
                        seat_id: "claude".to_owned(),
                        dimension_id: "1".to_owned(),
                        choice: "1A".to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    },
                    PeerReviewBallot {
                        seat_id: "gpt".to_owned(),
                        dimension_id: "1".to_owned(),
                        choice: "1A".to_owned(),
                        stance: PeerReviewBallotStance::Agree,
                        rationale: None,
                    },
                ],
                card_payload: Some(json!("oops")),
                markdown_report: Some("# Synthesis".to_owned()),
                markdown_fallback: false,
            },
        )
        .unwrap()
        .run
        .unwrap();

    let card = syn.card_payload.unwrap();
    assert_eq!(card.consensus_tier, PeerReviewConsensusTier::Split);
    assert_eq!(card.dimensions.len(), 1);
    assert!(card.dimensions[0].tied);
    assert_eq!(card.dimensions[0].recommended_choice, None);
    assert!(card.structured_data.is_none());
    assert!(card.markdown_fallback);
}

// 11. P1-2: cancel_run rejects Decided/Failed terminal phases and ack_outbox requires Decided.
#[test]
fn cancel_run_rejects_terminal_decided_and_failed_and_ack_outbox_requires_decided() {
    let temp = tempfile::tempdir().unwrap();
    assert_isolated_temp_dir(temp.path());
    let store = PeerReviewStore::open(temp.path()).unwrap();

    let run = store
        .create_or_get_run(create_request(
            "sess-term",
            "idem-term",
            PeerReviewRoundMode::OneRound,
            &["claude", "gpt"],
        ))
        .unwrap()
        .run;
    store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Round1Running,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    let waiting = store
        .advance_run(
            &run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::WaitForUser,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    let decided = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: waiting.revision,
            submission_id: "sub-term-1".to_owned(),
            action: PeerReviewDecisionAction::Confirm,
            selections: BTreeMap::from([("1".to_owned(), "1A".to_owned())]),
            custom_note: None,
        })
        .unwrap();
    assert_eq!(decided.phase, PeerReviewPhase::Decided);
    let outbox_id = decided.outbox[0].outbox_id.clone();

    // Cancelling a Decided run must fail with invalid_phase and leave state intact.
    let cancel_err = store
        .cancel_run(&run.run_id, Some("late_cancel".to_owned()))
        .unwrap_err();
    assert_eq!(cancel_err.code, "invalid_phase");
    let still_decided = store.get_run(&run.run_id).unwrap();
    assert_eq!(still_decided.phase, PeerReviewPhase::Decided);
    assert_eq!(still_decided.outbox[0].status, PeerReviewOutboxStatus::Pending);

    // Revoking back to WaitForUser must block ack_outbox (non-Decided phase).
    let revoked = store
        .submit_decision(SubmitDecisionRequest {
            run_id: run.run_id.clone(),
            expected_revision: still_decided.revision,
            submission_id: "sub-term-revoke".to_owned(),
            action: PeerReviewDecisionAction::RevokeBeforeConsumption,
            selections: BTreeMap::new(),
            custom_note: None,
        })
        .unwrap();
    assert_eq!(revoked.phase, PeerReviewPhase::WaitForUser);
    let ack_err = store
        .ack_outbox(
            &run.run_id,
            OutboxAckRequest {
                outbox_id,
                dispatch_message_id: Some("msg-1".to_owned()),
                mark_consumed: true,
            },
        )
        .unwrap_err();
    assert_eq!(ack_err.code, "invalid_phase");

    // Failed run must also reject cancel_run.
    let failed_run = store
        .create_or_get_run(create_request(
            "sess-fail",
            "idem-fail",
            PeerReviewRoundMode::OneRound,
            &["claude"],
        ))
        .unwrap()
        .run;
    store
        .advance_run(
            &failed_run.run_id,
            AdvanceRunRequest {
                fence: 1,
                target_phase: PeerReviewPhase::Failed,
                retry_seat_id: None,
                retry_target: None,
                allow_same_payload: false,
            },
        )
        .unwrap();
    let cancel_failed = store.cancel_run(&failed_run.run_id, None).unwrap_err();
    assert_eq!(cancel_failed.code, "invalid_phase");
}
