import { describe } from 'node:test';
import { registerOrdinaryLoopCases, registerParserOracleCases } from './s07OrdinaryLoopScenarios.js';

describe('S07 Scenario 3 — behavioral parser oracle', { concurrency: false }, registerParserOracleCases);
describe('S07 ordinary-loop qualification', { concurrency: false }, registerOrdinaryLoopCases);
