import { describe } from 'node:test';
import { registerOrdinaryLoopRecoveryCases } from './s07OrdinaryLoopScenarios.js';

// Give recovery its own file deadline while keeping the per-test timeout intact.
describe('S07 ordinary-loop recovery', { concurrency: false }, registerOrdinaryLoopRecoveryCases);
