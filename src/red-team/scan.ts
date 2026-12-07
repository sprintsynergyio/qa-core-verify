import fs from 'node:fs';
import ts from 'typescript';
import type { Probe } from './probes.js';

export interface ProbeHit {
  file: string;
  line: number;
  column: number;
  skipped: boolean;
  asserted: boolean;
  unsafe: boolean;
}

const MATCHERS = ['toContain', 'toHaveText', 'toBe', 'toMatch', 'toEqual'];

/**
 * Find running tests whose callback source contains a probe marker.
 * A helper that hides the marker is not counted. The marker has to be in the test callback.
 */
export function scanProbes(specFiles: readonly string[], probes: readonly Probe[]): Map<string, ProbeHit[]> {
  const hits = new Map<string, ProbeHit[]>(probes.map((probe) => [probe.id, []]));
  for (const file of specFiles) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, scriptKind(file));
    walk(sourceFile, sourceFile, false, probes, hits);
  }
  return hits;
}

function walk(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  suiteSkipped: boolean,
  probes: readonly Probe[],
  hits: Map<string, ProbeHit[]>,
): void {
  if (ts.isCallExpression(node)) {
    const suite = suiteCall(node);
    if (suite?.kind === 'describe') {
      const callback = callbackOf(node);
      const skipped = suiteSkipped || suite.modifiers.includes('skip') || suite.modifiers.includes('fixme');
      if (callback?.body) walk(callback.body, sourceFile, skipped, probes, hits);
      return;
    }
    if (suite?.kind === 'test') {
      const callback = callbackOf(node);
      if (!callback) return;
      const skipped = suiteSkipped || suite.modifiers.includes('skip') || suite.modifiers.includes('fixme');
      const source = callback.getText(sourceFile);
      const pos = positionOf(node, sourceFile);
      for (const probe of probes) {
        if (!source.includes(probe.marker)) continue;
        const judged = judgeAssertion(source, probe.breakToken);
        hits.get(probe.id)?.push({
          file: sourceFile.fileName,
          line: pos.line,
          column: pos.column,
          skipped,
          asserted: judged.asserted,
          unsafe: judged.unsafe,
        });
      }
      return;
    }
  }
  ts.forEachChild(node, (child) => walk(child, sourceFile, suiteSkipped, probes, hits));
}

export function judgeAssertion(source: string, token: string): { asserted: boolean; unsafe: boolean } {
  const tokenPattern = escapeRegExp(token);
  let rest = source;
  let asserted = false;
  for (const matcher of MATCHERS) {
    const notPattern = new RegExp(`not\\s*\\.\\s*${matcher}\\(\\s*(['"\`])${tokenPattern}\\1\\)`, 'g');
    if (notPattern.test(rest)) asserted = true;
    rest = rest.replace(new RegExp(`not\\s*\\.\\s*${matcher}\\(\\s*(['"\`])${tokenPattern}\\1\\)`, 'g'), '');
  }
  let unsafe = false;
  for (const matcher of MATCHERS) {
    if (new RegExp(`${matcher}\\(\\s*(['"\`])${tokenPattern}\\1\\)`).test(rest)) unsafe = true;
  }
  return { asserted, unsafe };
}

function suiteCall(call: ts.CallExpression): { kind: 'test' | 'describe'; modifiers: string[] } | undefined {
  const parts: string[] = [];
  let current = unwrap(call.expression);
  while (ts.isPropertyAccessExpression(current)) {
    parts.unshift(current.name.text);
    current = unwrap(current.expression);
  }
  if (!ts.isIdentifier(current) || current.text !== 'test') return undefined;
  if (parts.length === 0) return callbackOf(call) ? { kind: 'test', modifiers: [] } : undefined;
  const head = parts[0];
  if (head === 'describe') {
    return { kind: 'describe', modifiers: parts.slice(1).filter((part) => part === 'skip' || part === 'fixme') };
  }
  if (head === 'skip' || head === 'fixme') {
    if (!declaredTest(call)) return undefined;
    return { kind: 'test', modifiers: [head] };
  }
  if ((head === 'only' || head === 'fail') && declaredTest(call)) return { kind: 'test', modifiers: [] };
  return undefined;
}

function declaredTest(call: ts.CallExpression): boolean {
  const first = call.arguments[0];
  if (!first || ts.isArrowFunction(first) || ts.isFunctionExpression(first)) return false;
  return callbackOf(call) !== undefined;
}

function callbackOf(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (let index = call.arguments.length - 1; index >= 0; index -= 1) {
    const arg = call.arguments[index];
    if (!arg) continue;
    const value = unwrap(arg);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
  }
  return undefined;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function positionOf(node: ts.Node, sourceFile: ts.SourceFile): { line: number; column: number } {
  const located = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: located.line + 1, column: located.character + 1 };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
