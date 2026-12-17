import { describe } from 'node:test'
import { registerDispatchContracts } from './chatEngine.codingOutputContracts.cases.js'

describe('Chat coding output contracts (executor dispatch)', { concurrency: false }, registerDispatchContracts)
