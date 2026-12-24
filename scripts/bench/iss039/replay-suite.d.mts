import type { BenchSample } from './metrics.mjs';

export interface ReplaySuiteResult {
  mode: 'replay';
  dataKind: 'fixture_only';
  pairsPerGroup: number;
  totalSamples: number;
  samples: BenchSample[];
}

export function generateReplaySuite(options?: { pairsPerGroup?: number }): ReplaySuiteResult;
