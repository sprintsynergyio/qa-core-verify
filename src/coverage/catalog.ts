import fs from 'node:fs';
import path from 'node:path';
import { ToolError } from '../tool-error.js';

export const COVERAGE_FILE_NAME = 'qa-core-verify.coverage.json';

const KNOWN_KEYS = new Set(['routes', 'pages', 'features']);

export interface CatalogEntry {
  name: string;
  line: number;
  column: number;
}

export interface CoverageCatalog {
  file: string;
  routes: CatalogEntry[];
  pages: CatalogEntry[];
  features: CatalogEntry[];
}

/**
 * Load the optional coverage catalog.
 * A missing file means the suite declares no extra routes, pages, or features.
 */
export function loadCoverageCatalog(projectDir: string): CoverageCatalog | undefined {
  const file = path.join(projectDir, COVERAGE_FILE_NAME);
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolError(`Cannot parse ${file}: ${message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ToolError(`${file} must contain a JSON object.`);
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new ToolError(`Unknown key "${key}" in ${file}.`);
    }
  }
  return {
    file,
    routes: readEntries(record['routes'], 'routes', file, text),
    pages: readEntries(record['pages'], 'pages', file, text),
    features: readEntries(record['features'], 'features', file, text),
  };
}

function readEntries(value: unknown, key: string, file: string, text: string): CatalogEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new ToolError(`${key} in ${file} must be an array of strings.`);
  }
  const seen = new Set<string>();
  const entries: CatalogEntry[] = [];
  for (const name of value) {
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      throw new ToolError(`${key} in ${file} contains an empty string.`);
    }
    if (seen.has(trimmed)) {
      throw new ToolError(`${key} in ${file} lists "${trimmed}" more than once.`);
    }
    seen.add(trimmed);
    entries.push({ name: trimmed, ...locate(text, name) });
  }
  return entries;
}

/** Line and column of the JSON string, 1-based. The value itself is the column start. */
function locate(text: string, value: string): { line: number; column: number } {
  const needle = JSON.stringify(value);
  const index = text.indexOf(needle);
  if (index < 0) return { line: 1, column: 1 };
  let line = 1;
  let column = 1;
  for (let cursor = 0; cursor < index + 1; cursor += 1) {
    if (text[cursor] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}
