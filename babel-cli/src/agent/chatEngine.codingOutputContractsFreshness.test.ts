import { describe } from 'node:test'
import { registerFreshnessContracts } from './chatEngine.codingOutputContracts.cases.js'

describe('Chat coding output contracts (freshness)', { concurrency: false }, registerFreshnessContracts)
