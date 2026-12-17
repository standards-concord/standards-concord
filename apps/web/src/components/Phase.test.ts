import { expect, it } from 'vitest';
import type { OntologySummary } from '@concord/shared';
import { healthState } from './Phase';

const health: NonNullable<OntologySummary['health']> = { passed: true, errors: 0, warnings: 0, fairScore: 1, consistent: true, reasonerChecked: 'complete', incomplete: [] };
const summary = (h: Partial<typeof health>) => ({ health: { ...health, ...h } }) as OntologySummary;

it('calls a draft that fails the process’s import rules "Needs fixing", not healthy', () => {
  // It used to show a tick and "Healthy, with notes" while every change was blocked.
  expect(healthState(summary({})).label).toBe('Healthy');
  const failing = healthState(summary({ passed: false, processFailures: ["This ontology's process treats imports that can't be loaded as failures: https://x.example (not hosted on Concord)."] }));
  expect(failing.label).toBe('Needs fixing');
  expect(failing.tone).toBe('danger');
});
