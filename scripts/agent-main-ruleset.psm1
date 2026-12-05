Set-StrictMode -Version Latest

function Get-AgentEffectiveProperty {
  param([AllowNull()][object]$Object, [Parameter(Mandatory = $true)][string]$Name)
  if ($null -eq $Object) { return $null }
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property) { return $null }
  return $property.Value
}

function Resolve-AgentEffectiveMainRuleset {
  [CmdletBinding()]
  param(
    [AllowNull()][object]$Rules,
    [Parameter(Mandatory = $true)][string]$ExpectedRepository,
    [Parameter(Mandatory = $true)][string]$ConfiguredRulesetId,
    [Parameter(Mandatory = $true)][bool]$ConfiguredStrict
  )

  $result = [ordered]@{
    state = 'effective_main_rules_unavailable'
    applied = $false
    ruleset_id = $null
    strict = $null
    merge_eligible = $false
  }
  if ($null -eq $Rules) { return [pscustomobject]$result }
  if ($Rules -isnot [array]) {
    $result.state = 'effective_main_rules_malformed'
    return [pscustomobject]$result
  }

  $sameId = @($Rules | Where-Object {
    $null -ne $_ -and [string](Get-AgentEffectiveProperty -Object $_ -Name 'ruleset_id') -ceq $ConfiguredRulesetId
  })
  $sameIdentity = @($sameId | Where-Object {
    [string](Get-AgentEffectiveProperty -Object $_ -Name 'ruleset_source_type') -ceq 'Repository' -and
    [string](Get-AgentEffectiveProperty -Object $_ -Name 'ruleset_source') -ceq $ExpectedRepository
  })
  $repositoryRules = @($Rules | Where-Object {
    $null -ne $_ -and
    [string](Get-AgentEffectiveProperty -Object $_ -Name 'ruleset_source_type') -ceq 'Repository' -and
    [string](Get-AgentEffectiveProperty -Object $_ -Name 'ruleset_source') -ceq $ExpectedRepository
  })
  $statusRules = @($repositoryRules | Where-Object { [string](Get-AgentEffectiveProperty -Object $_ -Name 'type') -ceq 'required_status_checks' })
  if ($sameId.Count -gt 0 -and $sameIdentity.Count -eq 0) {
    $result.state = 'effective_main_ruleset_identity_mismatch'
    return [pscustomobject]$result
  }
  if ($statusRules.Count -ne 1) {
    if ($statusRules.Count -eq 0 -and $sameId.Count -eq 0) {
      $result.state = 'configured_ruleset_not_applied_to_main'
      return [pscustomobject]$result
    }
    $result.state = if ($statusRules.Count -eq 0) { 'effective_main_status_rule_missing' } else { 'effective_main_status_rule_ambiguous' }
    return [pscustomobject]$result
  }
  if ([string](Get-AgentEffectiveProperty -Object $statusRules[0] -Name 'ruleset_id') -cne $ConfiguredRulesetId) {
    $result.state = 'configured_ruleset_not_applied_to_main'
    return [pscustomobject]$result
  }
  $strict = Get-AgentEffectiveProperty -Object (Get-AgentEffectiveProperty -Object $statusRules[0] -Name 'parameters') -Name 'strict_required_status_checks_policy'
  $result.ruleset_id = $ConfiguredRulesetId
  $result.applied = $true
  if ($strict -isnot [bool]) {
    $result.state = 'effective_main_strict_unavailable'
    return [pscustomobject]$result
  }
  $result.strict = $strict
  if (-not $strict) {
    $result.state = 'effective_main_strict_disabled'
    return [pscustomobject]$result
  }
  if (-not $ConfiguredStrict) {
    $result.state = 'configured_main_strict_disabled'
    return [pscustomobject]$result
  }
  $result.state = 'effective_main_strict_enabled'
  $result.merge_eligible = $true
  return [pscustomobject]$result
}

Export-ModuleMember -Function Resolve-AgentEffectiveMainRuleset
