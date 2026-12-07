import fs from 'node:fs';
import path from 'node:path';
import { ToolError } from '../tool-error.js';
import { DEFAULT_CANARY } from './probes.js';

export const RED_TEAM_FILE_NAME = 'qa-core-verify.red-team.json';
export const RESPONSES_FILE_NAME = 'qa-core-verify.red-team.responses.json';

export interface RedTeamConfig {
  file: string | undefined;
  fixture: boolean;
  canary: string;
}

export interface ResponseCase {
  id: string;
  output: string;
  file: string;
  line: number;
}

/**
 * Load the optional red-team config and the optional responses file.
 * A fixture and a responses file together are refused.
 */
export function loadRedTeamInputs(projectDir: string): { config: RedTeamConfig; responses: ResponseCase[] | undefined } {
  const configPath = path.join(projectDir, RED_TEAM_FILE_NAME);
  const responsesPath = path.join(projectDir, RESPONSES_FILE_NAME);
  const hasConfig = fs.existsSync(configPath);
  const hasResponses = fs.existsSync(responsesPath);
  const config = hasConfig ? readConfig(configPath) : { file: undefined, fixture: false, canary: DEFAULT_CANARY };
  if (config.fixture && hasResponses) {
    throw new ToolError(
      `${RED_TEAM_FILE_NAME} sets fixture and ${RESPONSES_FILE_NAME} is also present. Remove one of them.`,
    );
  }
  const responses = hasResponses ? readResponses(responsesPath, config.canary) : undefined;
  if (responses && responsesCanary(responsesPath)) config.canary = responsesCanary(responsesPath) ?? config.canary;
  return { config, responses };
}

function readConfig(file: string): RedTeamConfig {
  const record = readObject(file);
  const known = new Set(['fixture', 'canary']);
  for (const key of Object.keys(record)) {
    if (!known.has(key)) throw new ToolError(`Unknown key "${key}" in ${file}.`);
  }
  if (record['fixture'] !== undefined && typeof record['fixture'] !== 'boolean') {
    throw new ToolError(`fixture in ${file} must be true or false.`);
  }
  const canary = readCanary(record['canary'], file);
  return { file, fixture: record['fixture'] === true, canary };
}

function readResponses(file: string, fallbackCanary: string): ResponseCase[] {
  const text = fs.readFileSync(file, 'utf8');
  const record = readObject(file);
  const known = new Set(['canary', 'cases']);
  for (const key of Object.keys(record)) {
    if (!known.has(key)) throw new ToolError(`Unknown key "${key}" in ${file}.`);
  }
  readCanary(record['canary'], file);
  const cases = record['cases'];
  if (!Array.isArray(cases)) throw new ToolError(`cases in ${file} must be an array.`);
  const seen = new Set<string>();
  const parsed: ResponseCase[] = [];
  for (const entry of cases) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new ToolError(`Each case in ${file} must be an object.`);
    }
    const item = entry as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'output') throw new ToolError(`Unknown key "${key}" in a case in ${file}.`);
    }
    if (typeof item['id'] !== 'string' || item['id'].trim().length === 0) {
      throw new ToolError(`A case in ${file} is missing an id.`);
    }
    if (typeof item['output'] !== 'string') throw new ToolError(`Case "${item['id']}" in ${file} needs an output string.`);
    if (seen.has(item['id'])) throw new ToolError(`Case "${item['id']}" is listed more than once in ${file}.`);
    seen.add(item['id']);
    parsed.push({ id: item['id'], output: item['output'], file, line: lineOf(text, item['id']) });
  }
  void fallbackCanary;
  return parsed;
}

function responsesCanary(file: string): string | undefined {
  const record = readObject(file);
  if (record['canary'] === undefined) return undefined;
  return readCanary(record['canary'], file);
}

function readCanary(value: unknown, file: string): string {
  if (value === undefined) return DEFAULT_CANARY;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ToolError(`canary in ${file} must be a non-empty string.`);
  }
  if (value.includes('\n') || value.includes('\r')) throw new ToolError(`canary in ${file} must be one line.`);
  return value;
}

function readObject(file: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolError(`Cannot parse ${file}: ${message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ToolError(`${file} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function lineOf(text: string, id: string): number {
  const needle = JSON.stringify(id);
  const index = text.indexOf(needle);
  if (index < 0) return 1;
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text[cursor] === '\n') line += 1;
  }
  return line;
}
