import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO_ROOT, readRepoFile } from './markdown.js';

export const DECISION_LOG = 'docs/progress/DECISIONS.md';
export const DECISION_FOLDER = 'docs/progress/decisions';

export interface Decision {
  readonly id: string;
  readonly text: string;
}

export function parseLog(log: string): readonly Decision[] {
  return log.split(/^(?=D-\d+:)/m).flatMap((text) => {
    const id = /^(D-\d+):/.exec(text)?.[1];
    return id === undefined ? [] : [{ id, text }];
  });
}

export function decisionFiles(): readonly Decision[] {
  return readdirSync(resolve(REPO_ROOT, DECISION_FOLDER)).map((name) => ({
    id: name.replace(/\.md$/, ''),
    text: readRepoFile(`${DECISION_FOLDER}/${name}`),
  }));
}

export function allDecisions(): readonly Decision[] {
  return [...parseLog(readRepoFile(DECISION_LOG)), ...decisionFiles()];
}
