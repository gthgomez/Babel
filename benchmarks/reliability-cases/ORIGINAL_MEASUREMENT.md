# Original corpus measurement (preserved)

Measured on the unmodified baseline `ebd4b9b1ebfce50e1852a28cec1c933f50fb001d`
with `node --import tsx ../benchmarks/reliability-cases/run.mjs` from `babel-cli`
(deterministic scripted provider; no hosted inference):

**16/22 passed, 6 failed, 0 ungraded.**

The six failures were all correct-oracle patches that emitted
`UNVERIFIED_PATCH` (`completion_downgraded:acceptance_partial`):

- `L01-correct-relevant-witness`
- `L01-compound-preservation-clause`
- `L01-polite-preservation-clause`
- `L01-comma-result-preserved`
- `L01-multi-clause-correct-value`
- `L04-compatible-export-addition`

`L04-compatible-export-addition` was itself an over-claim in the original
fixture: the unchanged green `npm test` only asserts the pre-existing `value`
export, so it cannot observe the newly requested `doubled` export. The
corrected evaluation below keeps the original 22 rows plus a negative control
(`L04-wrong-export-under-green-test`) and changes `L04-compatible-export-addition`
to require the patch to land without a public-API refusal while withholding
certification until the added behavior is actually exercised. A separate
`round2-cases.mjs` corpus adds covered additive-export and ordinary-language
cases that must earn `VERIFIED_COMPLETE` only through an executed behavioral
witness.
