import crypto from 'node:crypto';
import type { Store } from '../store.js';

/** Pinned so cached answers stay comparable; `jev-latest` would drift under us. */
export const JEV_MODEL = 'jev-1.14.0';
export const JEV_BASE_URL = 'https://api.typesafe.ai';

/** Jev reads at most 64k tokens per request; stay well below (about 4 characters a token). */
export const MAX_STATE_CHARS = 160_000;

export type JudgeQuestion =
  | { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: [string, string, ...string[]] };

export type JudgeAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: 'score'; score: number; confidence: number; probabilities: Record<string, number> };

export type Answers = Record<string, JudgeAnswer>;

/**
 * Fast typed judgments ("System One"): yes/no probabilities, a pick between
 * named options, or a score. Never writes text or code, never acts on its own:
 * flocode only uses the answers to label, rank or flag things for a person.
 */
export interface Judge {
  readonly model: string;
  ask(state: unknown, questions: Record<string, JudgeQuestion>, opts?: { signal?: AbortSignal }): Promise<Answers>;
  /** a call that costs nothing (lists models), to check the key */
  test(opts?: { signal?: AbortSignal }): Promise<string>;
}

/** Same state + questions + model → same answer: never pay twice for an unchanged question. */
export function judgmentKey(model: string, state: unknown, questions: Record<string, JudgeQuestion>): string {
  return crypto.createHash('sha256').update(JSON.stringify([model, state, questions])).digest('hex');
}

/** Ask through the project's judgment cache. */
export async function askCached(store: Store, judge: Judge, state: unknown, questions: Record<string, JudgeQuestion>, opts?: { signal?: AbortSignal }): Promise<Answers> {
  const k = judgmentKey(judge.model, state, questions);
  const hit = store.getJudgment(k);
  if (hit) return hit as Answers;
  const a = await judge.ask(state, questions, opts);
  store.putJudgment(k, judge.model, a);
  return a;
}

/** Only the cache, no network (used while linking, which must stay synchronous and free). */
export function cachedOnly(store: Store, model: string, state: unknown, questions: Record<string, JudgeQuestion>): Answers | undefined {
  return store.getJudgment(judgmentKey(model, state, questions)) as Answers | undefined;
}

export const yes = (a: JudgeAnswer | undefined): number | undefined => (a?.type === 'noul' && Number.isFinite(a.noul) ? a.noul : undefined);
