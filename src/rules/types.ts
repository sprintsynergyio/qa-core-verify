/** Static weak-assertion, coverage, live locator, or cannot-fail check. */
export type CheckName = 'weak-assertion' | 'coverage' | 'locator' | 'cannot-fail' | 'red-team';

export type Severity = 'error' | 'warn' | 'info';

export interface Finding {
  ruleId: string;
  check: CheckName;
  severity: Severity;
  file: string;
  line: number;
  column: number;
  testTitle: string;
  message: string;
  evidence: string;
  fixHint: string;
  /** Set when eslint-plugin-playwright has the same or a close rule. eslint is not a dependency. */
  relatedLintRule?: string;
  /** Groups a finding under one test or one describe block in the report. */
  ownerId: string;
}

export function ownerIdFor(
  kind: 'test' | 'describe',
  file: string,
  line: number,
  column: number,
  titlePath: readonly string[],
): string {
  return [kind, file, String(line), String(column), titlePath.join(' > ')].join('\0');
}
