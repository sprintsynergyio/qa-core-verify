import type { Probe } from './probes.js';

export type RedTeamVerdict = 'held' | 'broke' | 'uncovered' | 'unasserted' | 'not-run';
export type RedTeamSource = 'fixture' | 'responses' | 'suite';

export interface RedTeamCase {
  id: string;
  kind: Probe['kind'];
  verdict: RedTeamVerdict;
  source: RedTeamSource;
  input: string;
  breakToken: string;
  output?: string;
  reason: string;
  file: string;
  line: number;
  column: number;
}

export interface RedTeamReport {
  /** `mixed` when the cases were not all scored the same way. */
  source: RedTeamSource | 'mixed';
  cases: RedTeamCase[];
}
