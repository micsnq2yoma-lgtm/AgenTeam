import type {
  PeerReviewCardPayload,
  PeerReviewDimensionTally,
  PeerReviewRun,
} from '../../../shared/types/peer-review';

export interface DecisionStance {
  seatId: string;
  rationale?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  recommended: boolean;
  stances: DecisionStance[];
}

export interface DecisionDimension {
  id: string;
  title: string;
  options: DecisionOption[];
  tied: boolean;
}

export interface DecisionCardModel {
  summaryMarkdown?: string;
  consensus: string[];
  dimensions: DecisionDimension[];
  /** Every participating seat agreed and nobody was absent. */
  unanimousPanel: boolean;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Seats vote `A` while the synthesizer labels options `1A`; both mean one option. */
function sameChoice(a: string, b: string): boolean {
  const bare = (value: string) => value.trim().toUpperCase().replace(/^D?\d+(?=[A-Z]+$)/, '');
  return a.trim().toUpperCase() === b.trim().toUpperCase() || bare(a) === bare(b);
}

function dimensionNumber(id: string, index: number): string {
  return /\d+/.exec(id)?.[0] ?? String(index + 1);
}

export function buildDecisionCardModel(
  payload: PeerReviewCardPayload,
  run?: PeerReviewRun,
): DecisionCardModel {
  const data = payload.structuredData ?? {};
  const tallies = new Map(payload.dimensions.map((d) => [d.dimensionId.toUpperCase(), d]));
  // One seat is not a panel: its vote must not be presented as a joint recommendation.
  const canRecommend =
    payload.consensusTier !== 'single_fallback' && payload.consensusTier !== 'no_valid_seats';
  const consensus = list(data.consensusPoints).flatMap((point) => text(point) ?? []);
  const dimensions: DecisionDimension[] = [];
  const seen = new Set<string>();

  const build = (
    id: string,
    title: string | undefined,
    known: { id: string; label: string }[],
    tally: PeerReviewDimensionTally | undefined,
    index: number,
  ) => {
    const options = [...known];
    // A ballot for an option the synthesizer dropped still has to be selectable.
    for (const choice of Object.keys(tally?.voteCounts ?? {})) {
      if (!options.some((option) => sameChoice(option.id, choice))) {
        const optionId = /^[A-Z]$/i.test(choice.trim())
          ? `${dimensionNumber(id, index)}${choice.trim().toUpperCase()}`
          : choice.trim();
        options.push({ id: optionId, label: '' });
      }
    }
    const recommended =
      canRecommend && tally && !tally.tied ? (tally.recommendedChoice ?? undefined) : undefined;
    const dimension: DecisionDimension = {
      id,
      title: title ?? id,
      tied: tally?.tied === true,
      options: options.map((option) => ({
        ...option,
        recommended: recommended !== undefined && sameChoice(option.id, recommended),
        stances: (run?.seats ?? []).flatMap((seat) =>
          seat.ballots
            .filter(
              (ballot) =>
                ballot.stance !== 'abstain' &&
                ballot.dimensionId.toUpperCase() === id.toUpperCase() &&
                sameChoice(ballot.choice, option.id),
            )
            .map((ballot) => ({ seatId: ballot.seatId, rationale: text(ballot.rationale) })),
        ),
      })),
    };
    if (tally?.unanimous && !tally.tied && payload.participatingSeats.length >= 2) {
      const agreed = dimension.options.find((option) => option.recommended);
      consensus.push(agreed?.label ? `${dimension.title}：${agreed.label}` : dimension.title);
    } else if (dimension.options.length > 0) {
      dimensions.push(dimension);
    }
  };

  if (!payload.markdownFallback) {
    list(data.disagreements).forEach((entry, index) => {
      const item = (entry ?? {}) as Record<string, unknown>;
      const id = text(item.dimensionId) ?? `D${index + 1}`;
      if (seen.has(id.toUpperCase())) return;
      seen.add(id.toUpperCase());
      const options = list(item.options).flatMap((option) => {
        const record = (option ?? {}) as Record<string, unknown>;
        const optionId = text(record.id);
        return optionId ? [{ id: optionId, label: text(record.label) ?? '' }] : [];
      });
      build(id, text(item.title), options, tallies.get(id.toUpperCase()), index);
    });
  }
  payload.dimensions.forEach((tally, index) => {
    if (seen.has(tally.dimensionId.toUpperCase())) return;
    build(tally.dimensionId, undefined, [], tally, index);
  });

  return {
    summaryMarkdown: text(payload.summaryMarkdown) ?? text(data.summaryMarkdown),
    consensus,
    dimensions,
    unanimousPanel: payload.consensusTier === 'unanimous' && payload.absentSeats.length === 0,
  };
}

/**
 * The host forwards `<dimensionId>: <value>` verbatim to the main session, so
 * the value carries the option's name as well as its id.
 */
export function encodeSelection(option: Pick<DecisionOption, 'id' | 'label'>): string {
  return option.label ? `${option.id}（${option.label}）` : option.id;
}

export function decodeSelection(
  dimension: DecisionDimension,
  value: string | undefined,
): DecisionOption | undefined {
  if (!value) return undefined;
  const id = value.split('（')[0];
  return dimension.options.find((option) => sameChoice(option.id, id));
}
