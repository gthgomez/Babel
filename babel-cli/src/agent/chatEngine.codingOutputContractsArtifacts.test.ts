import { describe } from 'node:test'
import { registerArtifactsContracts } from './chatEngine.codingOutputContracts.cases.js'

describe('Chat coding output contracts (artifacts)', { concurrency: false }, registerArtifactsContracts)
