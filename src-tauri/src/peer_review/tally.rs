//! ISS-041 Wave 3A (7A): Host-authoritative deterministic ballot tallying.
//!
//! Guarantees:
//! - Any absent enabled voting seat forbids `PeerReviewConsensusTier::Unanimous`.
//! - Ties strictly set `recommended_choice = None`.
//! - Host tally overwrites synthesis LLM tally fields unconditionally.

use std::collections::{BTreeMap, BTreeSet};

use super::types::{
    HostTallySummary, PeerReviewBallot, PeerReviewBallotStance, PeerReviewConsensusTier,
    PeerReviewDimensionTally, PeerReviewSeatAttemptStatus, PeerReviewSeatState,
};

fn seat_completed_validly(seat: &PeerReviewSeatState) -> bool {
    if let Some(r2) = &seat.r2 {
        r2.status == PeerReviewSeatAttemptStatus::Succeeded
            || seat.r1.status == PeerReviewSeatAttemptStatus::Succeeded
    } else {
        seat.r1.status == PeerReviewSeatAttemptStatus::Succeeded
    }
}

/// Deterministically compute host tally across enabled voting seats.
pub fn compute_host_tally(
    seats: &[PeerReviewSeatState],
    ballots: &[PeerReviewBallot],
) -> HostTallySummary {
    let mut participating_seats = Vec::new();
    let mut absent_seats = Vec::new();
    let mut participating_set = BTreeSet::new();

    for seat in seats {
        if !seat.spec.voting_enabled {
            continue;
        }
        if seat_completed_validly(seat) {
            participating_seats.push(seat.spec.seat_id.clone());
            participating_set.insert(seat.spec.seat_id.clone());
        } else {
            absent_seats.push(seat.spec.seat_id.clone());
        }
    }

    // Deduplicate ballots by (dimension_id, seat_id), keeping the latest valid
    // ballot from participating enabled voting seats only.
    let mut latest_by_dim_seat: BTreeMap<String, BTreeMap<String, &PeerReviewBallot>> =
        BTreeMap::new();
    for ballot in ballots {
        let dim = ballot.dimension_id.trim();
        let choice = ballot.choice.trim();
        if dim.is_empty() || choice.is_empty() || !participating_set.contains(&ballot.seat_id) {
            continue;
        }
        latest_by_dim_seat
            .entry(dim.to_owned())
            .or_default()
            .insert(ballot.seat_id.clone(), ballot);
    }

    let mut dimensions = Vec::with_capacity(latest_by_dim_seat.len());
    let mut all_dims_unanimous = !latest_by_dim_seat.is_empty();

    for (dimension_id, seat_ballots) in latest_by_dim_seat {
        let mut vote_counts: BTreeMap<String, u32> = BTreeMap::new();
        let mut agree_counts: BTreeMap<String, u32> = BTreeMap::new();
        let total_ballots = seat_ballots.len() as u32;

        for ballot in seat_ballots.values() {
            let choice = ballot.choice.trim().to_owned();
            *vote_counts.entry(choice.clone()).or_insert(0) += 1;
            if ballot.stance == PeerReviewBallotStance::Agree {
                *agree_counts.entry(choice).or_insert(0) += 1;
            }
        }

        // Determine highest-vote choice(s) for recommendation and tie detection.
        let mut max_votes = 0u32;
        let mut top_choices: Vec<&str> = Vec::new();
        for (choice, &count) in &vote_counts {
            if count > max_votes {
                max_votes = count;
                top_choices.clear();
                top_choices.push(choice.as_str());
            } else if count == max_votes && count > 0 {
                top_choices.push(choice.as_str());
            }
        }

        let tied = top_choices.len() > 1;
        let recommended_choice = if tied || top_choices.is_empty() {
            None
        } else {
            Some(top_choices[0].to_owned())
        };

        // Unanimous requires: no absent voting seats, >= 2 participating seats,
        // every participating seat voted for the exact same choice with `Agree`.
        let unanimous = absent_seats.is_empty()
            && participating_seats.len() >= 2
            && !tied
            && total_ballots as usize == participating_seats.len()
            && recommended_choice.as_deref().is_some_and(|choice| {
                agree_counts.get(choice).copied().unwrap_or(0) as usize == participating_seats.len()
            });

        if !unanimous {
            all_dims_unanimous = false;
        }

        dimensions.push(PeerReviewDimensionTally {
            dimension_id,
            vote_counts,
            agree_counts,
            total_ballots,
            unanimous,
            tied,
            recommended_choice,
        });
    }

    let consensus_tier = if participating_seats.is_empty() {
        PeerReviewConsensusTier::NoValidSeats
    } else if participating_seats.len() == 1 {
        PeerReviewConsensusTier::SingleFallback
    } else if !absent_seats.is_empty() {
        PeerReviewConsensusTier::ReducedPanel
    } else if all_dims_unanimous {
        PeerReviewConsensusTier::Unanimous
    } else {
        PeerReviewConsensusTier::Split
    };

    HostTallySummary {
        participating_seats,
        absent_seats,
        consensus_tier,
        dimensions,
    }
}
