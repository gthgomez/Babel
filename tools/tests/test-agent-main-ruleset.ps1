[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot '../../scripts/agent-main-ruleset.psm1') -Force

function Assert-MainRulesetTest {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

$validRule = [pscustomobject]@{
  type = 'required_status_checks'; ruleset_id = 19597161
  ruleset_source = 'gthgomez/Babel'; ruleset_source_type = 'Repository'
  parameters = [pscustomobject]@{ strict_required_status_checks_policy = $true }
}
$valid = Resolve-AgentEffectiveMainRuleset -Rules @($validRule) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest ($valid.merge_eligible -and $valid.state -eq 'effective_main_strict_enabled') 'same configured ID, repository and effective strict=true may proceed'

$empty = Resolve-AgentEffectiveMainRuleset -Rules @() -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest (-not $empty.merge_eligible -and $empty.state -eq 'configured_ruleset_not_applied_to_main') 'an empty effective rule set must not be treated as configured protection'

$wrongIdRule = $validRule.PSObject.Copy(); $wrongIdRule.ruleset_id = 12
$wrongId = Resolve-AgentEffectiveMainRuleset -Rules @($wrongIdRule) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest (-not $wrongId.merge_eligible -and $wrongId.state -eq 'configured_ruleset_not_applied_to_main') 'a different effective ruleset cannot satisfy the configured policy'

$wrongSourceRule = $validRule.PSObject.Copy(); $wrongSourceRule.ruleset_source = 'other/repo'
$wrongSource = Resolve-AgentEffectiveMainRuleset -Rules @($wrongSourceRule) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest (-not $wrongSource.merge_eligible -and $wrongSource.state -eq 'effective_main_ruleset_identity_mismatch') 'same ID from another source must fail closed'

$duplicateSourceRule = $validRule.PSObject.Copy(); $duplicateSourceRule.ruleset_id = 12
$ambiguous = Resolve-AgentEffectiveMainRuleset -Rules @($validRule, $duplicateSourceRule) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest (-not $ambiguous.merge_eligible -and $ambiguous.state -eq 'effective_main_status_rule_ambiguous') 'multiple effective repository status rules must remain ambiguous even when one matches the configured ID'

$disabledRule = $validRule.PSObject.Copy(); $disabledRule.parameters = [pscustomobject]@{ strict_required_status_checks_policy = $false }
$disabled = Resolve-AgentEffectiveMainRuleset -Rules @($disabledRule) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest (-not $disabled.merge_eligible -and $disabled.state -eq 'effective_main_strict_disabled') 'effective strict=false must fail closed'

$configuredOff = Resolve-AgentEffectiveMainRuleset -Rules @($validRule) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $false
Assert-MainRulesetTest (-not $configuredOff.merge_eligible -and $configuredOff.state -eq 'configured_main_strict_disabled') 'effective strict=true cannot override configured strict=false'

$noStrict = $validRule.PSObject.Copy(); $noStrict.parameters = [pscustomobject]@{}
$unavailable = Resolve-AgentEffectiveMainRuleset -Rules @($noStrict) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest (-not $unavailable.merge_eligible -and $unavailable.state -eq 'effective_main_strict_unavailable') 'missing strict value must fail closed'

$notArray = Resolve-AgentEffectiveMainRuleset -Rules ([pscustomobject]@{ type = 'required_status_checks' }) -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId '19597161' -ConfiguredStrict $true
Assert-MainRulesetTest (-not $notArray.merge_eligible -and $notArray.state -eq 'effective_main_rules_malformed') 'malformed effective endpoint shape must fail closed'

Write-Output 'PASS: effective main ruleset binding tests'
