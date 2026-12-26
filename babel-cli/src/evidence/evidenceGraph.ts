import {
  RevisionBoundReceipt,
  RevisionManager,
  validateRevisionBoundReceipt,
} from "./revisionBoundReceipt.js";
import {
  validateTaskContractV1ForCompletion,
  type TaskContractV1,
  type AcceptanceRequirementV1,
} from "../agent/taskContract.js";
import {
  validateAcceptanceBundleForContractV1,
  type AcceptanceBundleV1,
} from "../acceptance/escrow.js";
import { canonicalJson, sha256Canonical } from "../acceptance/canonical.js";
import { redactEvidenceValue } from "../utils/redaction.js";
import {
  isTrustedExecutionReadPort,
  requiredCapabilityForAcceptanceType,
  type TrustedExecutionReadPortV1,
} from "./trustedExecutionIdentity.js";

export const EVIDENCE_GRAPH_SCHEMA_VERSION = 1 as const;
export const EVIDENCE_GRAPH_MAX_BYTES = 256 * 1024;

export type EvidenceNodeType =
  | "claim"
  | "patch"
  | "verifier_receipt"
  | "env_state"
  | "critic_approval"
  | "test_result"
  | "build_result"
  | "command_result"
  | "source_reference"
  | "artifact"
  | "review_finding"
  | "challenge"
  | "runtime_observation"
  | "ci_result"
  | "security_result"
  | "policy_result"
  | "contract_requirement";

export type EvidenceRelation =
  | "supports"
  | "contradicts"
  | "verifies"
  | "challenges"
  | "satisfies"
  | "produced_by"
  | "applies_to"
  | "derived_from";

export interface EvidenceBindingV1 {
  run_id: string;
  task_id: string;
  contract_hash: string;
  repository: string;
  base_sha: string | null;
  candidate_sha: string;
  requirement_id?: string;
  artifact_hash?: string;
}

export interface EvidenceNode {
  id: string;
  type: EvidenceNodeType;
  data: unknown;
  parents: string[];
  binding?: EvidenceBindingV1;
  producer_role?:
    | "builder"
    | "reviewer"
    | "breaker"
    | "verifier"
    | "observer"
    | "system";
  /** Structured identity; producer_role alone is never a certification credential. */
  producer_identity?: EvidenceProducerIdentityV1;
}

export type EvidenceProducerRole =
  | "builder"
  | "reviewer"
  | "breaker"
  | "verifier"
  | "observer"
  | "system";

export interface EvidenceProducerIdentityV1 {
  kind: "agent_endpoint" | "execution_identity";
  endpoint_id: string;
  role: EvidenceProducerRole;
  execution_domain: string;
}

export interface EvidenceEdge {
  id: string;
  from: string;
  to: string;
  relation: EvidenceRelation;
}

export type CompletionStatusV1 =
  | "UNVERIFIED"
  | "PARTIAL"
  | "FAILED"
  | "BLOCKED"
  | "VERIFIED"
  | "UNKNOWN";

export interface CompletionEvaluationV1 {
  status: CompletionStatusV1;
  verified: boolean;
  satisfied_requirements: string[];
  missing_requirements: string[];
  errors: string[];
  /** Host-evaluated per-criterion evidence; proof plans are advisory only. */
  criterion_results?: CriterionEvidenceResultV1[];
}

export interface CriterionEvidenceResultV1 {
  requirement_id: string;
  description: string;
  required: boolean;
  status: "satisfied" | "missing" | "unknown" | "failed" | "not_required";
  evidence_refs: string[];
  proof_plan:
    | "none"
    | "run_frozen_verifier"
    | "propose_focused_check"
    | "unsupported_witness"
    | "repair_failing_verifier"
    | "resolve_evidence_integrity";
}

function criterionProofPlan(
  requirement: AcceptanceRequirementV1,
  status: CriterionEvidenceResultV1["status"],
  cannotProduceProofTarget?: (target: string) => boolean,
): CriterionEvidenceResultV1["proof_plan"] {
  if (status === "not_required" || status === "satisfied") return "none";
  if (status === "failed") return "repair_failing_verifier";
  if (status === "unknown") return "resolve_evidence_integrity";
  const verification = requirement.verification;
  if (verification.target && cannotProduceProofTarget?.(verification.target)) return "unsupported_witness";
  return !verification.verifier_id.startsWith("meaning:") &&
    typeof verification.executable_id === "string" &&
    Array.isArray(verification.argv) && verification.argv.length > 0
    ? "run_frozen_verifier"
    : "propose_focused_check";
}

function criterionResults(
  contract: TaskContractV1,
  statuses: ReadonlyMap<string, CriterionEvidenceResultV1["status"]>,
  refs: ReadonlyMap<string, readonly string[]> = new Map(),
  cannotProduceProofTarget?: (target: string) => boolean,
): CriterionEvidenceResultV1[] {
  return contract.acceptance.map((requirement) => {
    const status = requirement.required
      ? statuses.get(requirement.id) ?? "unknown"
      : "not_required";
    return {
      requirement_id: requirement.id,
      description: requirement.description,
      required: requirement.required,
      status,
      evidence_refs: [...(refs.get(requirement.id) ?? [])],
      proof_plan: criterionProofPlan(requirement, status, cannotProduceProofTarget),
    };
  });
}

function unknownCriterionResults(contract: TaskContractV1): CriterionEvidenceResultV1[] {
  return criterionResults(contract, new Map());
}

export interface EvidenceGraphDocumentV1 {
  schema_version: typeof EVIDENCE_GRAPH_SCHEMA_VERSION;
  task_id: string;
  contract_hash: string;
  nodes: EvidenceNode[];
  edges: EvidenceEdge[];
}

const CERTIFYING_TYPES: ReadonlySet<EvidenceNodeType> = new Set([
  "test_result",
  "build_result",
  "command_result",
  "verifier_receipt",
  "runtime_observation",
  "ci_result",
  "security_result",
  "policy_result",
]);

function producerIdentityError(node: EvidenceNode): string | undefined {
  const identity = node.producer_identity;
  if (!identity || typeof identity !== "object")
    return "certifying evidence requires a structured producer identity";
  if (
    !["agent_endpoint", "execution_identity"].includes(identity.kind) ||
    typeof identity.endpoint_id !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9:_./-]{2,127}$/.test(identity.endpoint_id) ||
    typeof identity.execution_domain !== "string" ||
    identity.execution_domain.trim().length === 0 ||
    !["verifier", "observer", "system"].includes(identity.role)
  ) {
    return "certifying evidence producer identity is malformed or not independent";
  }
  if (node.producer_role !== undefined && node.producer_role !== identity.role)
    return "producer_role does not match producer_identity";
  return undefined;
}

function requirementAcceptsNode(
  type: EvidenceNodeType,
  requirementType: string,
): boolean {
  const matrix: Record<string, EvidenceNodeType[]> = {
    unit_test: ["test_result", "ci_result", "verifier_receipt"],
    integration_test: ["test_result", "ci_result", "verifier_receipt"],
    e2e: ["test_result", "ci_result", "verifier_receipt"],
    build: ["build_result", "ci_result", "verifier_receipt"],
    lint: ["command_result", "ci_result", "verifier_receipt"],
    typecheck: ["command_result", "ci_result", "verifier_receipt"],
    security: ["security_result", "ci_result", "verifier_receipt"],
    policy: ["policy_result", "ci_result", "verifier_receipt"],
    runtime: ["runtime_observation"],
    custom: ["command_result", "test_result", "ci_result", "verifier_receipt", "policy_result"],
    manual: [],
  };
  return matrix[requirementType]?.includes(type) ?? false;
}

function verificationSpecHash(requirement: AcceptanceRequirementV1): string {
  return sha256Canonical(requirement.verification);
}

function verifierSpecError(
  node: EvidenceNode,
  requirement: AcceptanceRequirementV1,
): string | undefined {
  if (!node.data || typeof node.data !== "object" || Array.isArray(node.data))
    return "certifying evidence data is malformed";
  const data = node.data as Record<string, unknown>;
  if (data["verifier_spec_hash"] !== verificationSpecHash(requirement))
    return "evidence verifier specification is stale or mismatched";
  if (data["verifier_id"] !== requirement.verification.verifier_id)
    return "evidence verifier_id does not match the frozen requirement";
  if (
    requirement.verification.command_hash !== undefined &&
    data["command_hash"] !== requirement.verification.command_hash
  )
    return "evidence command_hash does not match the frozen verifier";
  if (
    requirement.verification.target !== undefined &&
    data["target"] !== requirement.verification.target
  )
    return "evidence target does not match the frozen verifier";
  for (const field of [
    "executable_id",
    "working_directory",
    "environment_policy",
  ] as const) {
    if (
      requirement.verification[field] !== undefined &&
      data[field] !== requirement.verification[field]
    )
      return `evidence ${field} does not match the frozen verifier`;
  }
  if (requirement.verification.argv !== undefined) {
    if (
      !Array.isArray(data["argv"]) ||
      canonicalJson(data["argv"]) !==
        canonicalJson(requirement.verification.argv)
    )
      return "evidence argv does not match the frozen verifier";
    if (
      data["command_hash"] !==
      sha256Canonical({
        executable_id: requirement.verification.executable_id,
        argv: requirement.verification.argv,
      })
    )
      return "evidence command_hash is not bound to the executable argv";
  }
  return undefined;
}

function certifyingEvidenceError(
  node: EvidenceNode,
  requirement: AcceptanceRequirementV1,
): string | undefined {
  if (!CERTIFYING_TYPES.has(node.type))
    return `${node.type} is not a certifying evidence type`;
  const identityError = producerIdentityError(node);
  if (identityError) return identityError;
  if (!requirementAcceptsNode(node.type, requirement.type))
    return `${node.type} is incompatible with ${requirement.type}`;
  const verifierError = verifierSpecError(node, requirement);
  if (verifierError) return verifierError;
  if (!node.data || typeof node.data !== "object" || Array.isArray(node.data))
    return "certifying evidence data is malformed";
  const data = node.data as Record<string, unknown>;
  if (node.type === "verifier_receipt") {
    return undefined;
  }
  if (node.type !== "runtime_observation" && data["exit_code"] !== 0)
    return "certifying evidence has a non-zero exit_code";
  if (node.type === "runtime_observation") {
    if (
      String(data["status"] ?? "").toLowerCase() !== "observed" ||
      data["passed"] !== true
    )
      return "runtime observation is not a passing observation";
    if (requirement.verification.kind === 'requested_local_execution' &&
        (node.producer_identity?.endpoint_id !== 'observer:chat-governed-foreground' ||
          node.producer_identity.execution_domain !== 'governed-foreground-observation' ||
          data['exit_code'] !== 0 || !Array.isArray(data['argv']) ||
          data['argv'].length === 0 || !data['argv'].every(value => typeof value === 'string') ||
          data['command_digest'] !== sha256Canonical(data['argv'])))
      return 'foreground observation has no exact governed command receipt';
    return undefined;
  }
  const status = String(data["status"] ?? "").toLowerCase();
  const passingStatus =
    node.type === "ci_result"
      ? status === "success" || status === "passed"
      : status === "passed" || status === "success";
  if (!passingStatus && data["passed"] !== true)
    return "certifying evidence does not contain a typed passing result";
  if (
    node.type === "command_result" &&
    typeof data["verifier_kind"] !== "string"
  )
    return "command_result requires an explicit verifier_kind";
  return undefined;
}

function bindingError(
  binding: EvidenceBindingV1 | undefined,
  input: {
    taskId: string;
    runId: string;
    contractHash: string;
    repository: string;
    baseSha: string | null;
    candidateSha: string;
  },
): string | undefined {
  if (!binding) return "evidence is missing content provenance";
  if (binding.task_id !== input.taskId)
    return "evidence task_id does not match";
  if (binding.contract_hash !== input.contractHash)
    return "evidence contract_hash does not match";
  if (binding.repository !== input.repository)
    return "evidence repository does not match";
  if (binding.base_sha !== input.baseSha)
    return "evidence base_sha does not match";
  if (binding.candidate_sha !== input.candidateSha)
    return "evidence candidate_sha is stale";
  if (binding.run_id !== input.runId) return "evidence run_id does not match";
  return undefined;
}

export class EvidenceGraph {
  private readonly nodes: Map<string, EvidenceNode> = new Map();
  private readonly edges: Map<string, EvidenceEdge> = new Map();
  private sealed = false;

  addNode(node: EvidenceNode): void {
    if (this.sealed) throw new Error("Evidence graph is sealed and immutable.");
    if (this.nodes.has(node.id))
      throw new Error(`Evidence node already exists: ${node.id}`);
    this.nodes.set(node.id, { ...node, parents: [...node.parents] });
  }

  addEdge(edge: EvidenceEdge): void {
    if (this.sealed) throw new Error("Evidence graph is sealed and immutable.");
    if (this.edges.has(edge.id))
      throw new Error(`Evidence edge already exists: ${edge.id}`);
    this.edges.set(edge.id, { ...edge });
  }

  getNode(id: string): EvidenceNode | undefined {
    const node = this.nodes.get(id);
    return node && this.sealed ? { ...node, parents: [...node.parents] } : node;
  }
  getNodesByType(type: EvidenceNodeType): EvidenceNode[] {
    const nodes = Array.from(this.nodes.values()).filter(
      (node) => node.type === type,
    );
    return this.sealed
      ? nodes.map((node) => ({ ...node, parents: [...node.parents] }))
      : nodes;
  }
  getNodesMap(): ReadonlyMap<string, EvidenceNode> {
    return new Map(
      Array.from(this.nodes.entries()).map(([id, node]) => [
        id,
        this.sealed ? { ...node, parents: [...node.parents] } : node,
      ]),
    );
  }
  getEdges(): EvidenceEdge[] {
    return Array.from(this.edges.values()).map((edge) => ({ ...edge }));
  }

  /** Seal an admitted graph so later evidence is represented by a new graph. */
  seal(): void {
    this.sealed = true;
  }

  /** Validate graph references without converting malformed data into success. */
  validate(): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    for (const node of this.nodes.values()) {
      if (
        !node.id ||
        (!CERTIFYING_TYPES.has(node.type) &&
          ![
            "claim",
            "patch",
            "env_state",
            "critic_approval",
            "source_reference",
            "artifact",
            "review_finding",
            "challenge",
            "contract_requirement",
          ].includes(node.type))
      ) {
        errors.push(`Invalid evidence node: ${node.id}`);
      }
      for (const parentId of node.parents) {
        if (!this.nodes.has(parentId))
          errors.push(`Dangling parent: ${node.id} -> ${parentId}`);
      }
    }
    for (const edge of this.edges.values()) {
      if (!this.nodes.has(edge.from))
        errors.push(`Dangling edge source: ${edge.id}`);
      if (!this.nodes.has(edge.to))
        errors.push(`Dangling edge target: ${edge.id}`);
    }
    return { valid: errors.length === 0, errors };
  }

  /** Existing Chat completion validation, retained for compatibility. */
  evaluateGraphSync(projectRoot: string): { valid: boolean; errors: string[] } {
    const errors = [...this.validate().errors];
    const receipts = this.getNodesByType("verifier_receipt");
    for (const receiptNode of receipts) {
      const receipt = receiptNode.data as RevisionBoundReceipt;
      if (!receipt?.boundRevision) {
        errors.push(
          `Verifier receipt ${receiptNode.id} missing boundRevision for H7 recheck`,
        );
        continue;
      }
      const { stale, reason } = RevisionManager.isReceiptStaleSync(
        {
          receiptId: receipt.receiptId ?? receiptNode.id,
          command: receipt.command ?? "",
          exitCode: receipt.exitCode ?? 1,
          boundRevision: receipt.boundRevision,
          stale: receipt.stale === true,
          ...(receipt.staleReason ? { staleReason: receipt.staleReason } : {}),
        },
        projectRoot,
      );
      if (stale)
        errors.push(
          `Stale receipt ${receipt.receiptId ?? receiptNode.id}: ${reason}`,
        );
    }
    for (const claim of this.getNodesByType("claim")) {
      const hasReceipt = receipts.some((receipt) =>
        receipt.parents.includes(claim.id),
      );
      if (!hasReceipt) errors.push(`Unverified claim: ${claim.id}`);
    }
    return { valid: errors.length === 0, errors };
  }

  async evaluateGraph(
    projectRoot: string,
  ): Promise<{ valid: boolean; errors: string[] }> {
    return this.evaluateGraphSync(projectRoot);
  }
}

export function serializeEvidenceGraphV1(input: {
  graph: EvidenceGraph;
  task_id: string;
  contract_hash: string;
}): string {
  const validation = input.graph.validate();
  if (!validation.valid)
    throw new Error(`Invalid evidence graph: ${validation.errors.join(", ")}`);
  const document: EvidenceGraphDocumentV1 = {
    schema_version: EVIDENCE_GRAPH_SCHEMA_VERSION,
    task_id: input.task_id,
    contract_hash: input.contract_hash,
    nodes: redactEvidenceValue(Array.from(input.graph.getNodesMap().values())),
    edges: input.graph.getEdges(),
  };
  input.graph.seal();
  const serialized = `${canonicalJson(document)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > EVIDENCE_GRAPH_MAX_BYTES)
    throw new Error(
      `Evidence graph exceeds ${EVIDENCE_GRAPH_MAX_BYTES} bytes.`,
    );
  return serialized;
}

export function parseEvidenceGraphV1(raw: string): EvidenceGraphDocumentV1 {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid evidence graph JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid evidence graph document.");
  const document = value as Partial<EvidenceGraphDocumentV1>;
  if (canonicalJson(redactEvidenceValue(value)) !== canonicalJson(value))
    throw new Error("Evidence graph contains durable secret-like content.");
  if (
    document.schema_version !== EVIDENCE_GRAPH_SCHEMA_VERSION ||
    typeof document.task_id !== "string" ||
    typeof document.contract_hash !== "string" ||
    !Array.isArray(document.nodes) ||
    !Array.isArray(document.edges)
  ) {
    throw new Error("Invalid evidence graph schema.");
  }
  const graph = new EvidenceGraph();
  for (const node of document.nodes) graph.addNode(node);
  for (const edge of document.edges) graph.addEdge(edge);
  const validation = graph.validate();
  if (!validation.valid)
    throw new Error(`Invalid evidence graph: ${validation.errors.join(", ")}`);
  return document as EvidenceGraphDocumentV1;
}

/** Deterministic V1 gate: required acceptance needs current, independent evidence. */
export function evaluateCompletionGateV1(input: {
  contract: TaskContractV1;
  graph: EvidenceGraph;
  repository: string;
  candidate_sha: string;
  run_id: string;
  trusted_execution: TrustedExecutionReadPortV1;
  project_root?: string;
  acceptance_bundle?: AcceptanceBundleV1;
  /** Publisher-specific capability used only to choose advisory proof plans. */
  cannotProduceProofTarget?: (target: string) => boolean;
}): CompletionEvaluationV1 {
  if (!isTrustedExecutionReadPort(input.trusted_execution)) {
    return {
      status: "UNKNOWN",
      verified: false,
      satisfied_requirements: [],
      missing_requirements: input.contract.acceptance
        .filter((requirement) => requirement.required)
        .map((requirement) => requirement.id),
      errors: ["trusted_execution: unbranded or caller-fabricated read port"],
      criterion_results: unknownCriterionResults(input.contract),
    };
  }
  const contractErrors = validateTaskContractV1ForCompletion(input.contract);
  if (contractErrors.length > 0) {
    return {
      status: "UNKNOWN",
      verified: false,
      satisfied_requirements: [],
      missing_requirements: [],
      errors: contractErrors.map((error) => `contract:${error}`),
      criterion_results: unknownCriterionResults(input.contract),
    };
  }
  const bundleErrors = input.acceptance_bundle
    ? validateAcceptanceBundleForContractV1(
        input.acceptance_bundle,
        input.contract,
      )
    : [];
  if (bundleErrors.length > 0) {
    return {
      status: "UNKNOWN",
      verified: false,
      satisfied_requirements: [],
      missing_requirements: input.contract.acceptance
        .filter((requirement) => requirement.required)
        .map((requirement) => requirement.id),
      errors: bundleErrors.map((error) => `acceptance_bundle:${error}`),
      criterion_results: unknownCriterionResults(input.contract),
    };
  }
  const graphValidation = input.graph.validate();
  const errors = [...graphValidation.errors];
  const required = input.contract.acceptance.filter(
    (requirement) => requirement.required,
  );
  const satisfied: string[] = [];
  const missing: string[] = [];
  const criterionStatuses = new Map<string, CriterionEvidenceResultV1["status"]>();
  const criterionEvidenceRefs = new Map<string, string[]>();
  let hasUnknown = false;
  let hasContradiction = false;

  const currentBreakerBlockers = Array.from(
    input.graph.getNodesMap().values(),
  ).filter((node) => {
    if (
      node.type !== "review_finding" ||
      node.producer_identity?.role !== "breaker"
    )
      return false;
    if (
      bindingError(node.binding, {
        taskId: input.contract.task_id,
        runId: input.run_id,
        contractHash: input.contract.contract_hash,
        repository: input.repository,
        baseSha: input.contract.base_sha,
        candidateSha: input.candidate_sha,
      })
    )
      return false;
    const data = node.data as Record<string, unknown> | null;
    const severity = String(data?.["severity"] ?? "").toLowerCase();
    const status = String(data?.["status"] ?? "").toLowerCase();
    return (
      (severity === "high" || severity === "critical") &&
      !["resolved", "dismissed"].includes(status)
    );
  });
  if (currentBreakerBlockers.length > 0) {
    return {
      status: "BLOCKED",
      verified: false,
      satisfied_requirements: [],
      missing_requirements: input.contract.acceptance
        .filter((requirement) => requirement.required)
        .map((requirement) => requirement.id),
      errors: currentBreakerBlockers.map(
        (node) => `${node.id}: unresolved high-severity Breaker finding`,
      ),
      criterion_results: unknownCriterionResults(input.contract),
    };
  }

  for (const requirement of required) {
    const candidates = Array.from(input.graph.getNodesMap().values()).filter(
      (node) => node.binding?.requirement_id === requirement.id,
    );
    if (candidates.length === 0) {
      missing.push(requirement.id);
      criterionStatuses.set(requirement.id, "missing");
      continue;
    }
    let supported = false;
    let criterionFailed = false;
    let criterionUnknown = false;
    for (const node of candidates) {
      const mismatch = bindingError(node.binding, {
        taskId: input.contract.task_id,
        runId: input.run_id,
        contractHash: input.contract.contract_hash,
        repository: input.repository,
        baseSha: input.contract.base_sha,
        candidateSha: input.candidate_sha,
      });
      if (mismatch) {
        hasUnknown = true;
        criterionUnknown = true;
        errors.push(`${node.id}: ${mismatch}`);
        continue;
      }
      const certificationError = certifyingEvidenceError(node, requirement);
      const requiredCapability = requirement.verification.kind === 'requested_local_execution' ? 'run_local_command' : requiredCapabilityForAcceptanceType(
        requirement.type,
      );
      const registryResult = certificationError
        ? null
        : input.trusted_execution.authorize({
            run_id: input.run_id,
            task_id: input.contract.task_id,
            contract_hash: input.contract.contract_hash,
            endpoint_id: node.producer_identity?.endpoint_id ?? "",
            role: node.producer_identity?.role ?? "system",
            execution_domain: node.producer_identity?.execution_domain ?? "",
            ...(requiredCapability
              ? { required_capability: requiredCapability }
              : {}),
          });
      const trustedError =
        registryResult && !registryResult.authorized
          ? `trusted producer rejected: ${registryResult.error}`
          : undefined;
      const receiptErrors =
        !certificationError && !trustedError && node.type === "verifier_receipt"
          ? validateRevisionBoundReceipt(node.data)
          : [];
      const staleReceipt =
        receiptErrors.length === 0 &&
        node.type === "verifier_receipt" &&
        input.project_root
          ? RevisionManager.isReceiptStaleSync(
              node.data as RevisionBoundReceipt,
              input.project_root,
            )
          : { stale: false };
      const effectiveCertificationError =
        certificationError ??
        trustedError ??
        (receiptErrors.length > 0
          ? `malformed revision-bound receipt: ${receiptErrors.join(", ")}`
          : staleReceipt.stale
            ? `stale revision-bound receipt: ${staleReceipt.reason ?? "unknown"}`
            : node.type === "verifier_receipt" && !input.project_root
              ? "revision-bound receipt cannot be rechecked without project_root"
              : node.type === "verifier_receipt" &&
                  (node.data as RevisionBoundReceipt).exitCode !== 0
                ? "verifier receipt has a non-zero exitCode"
                : undefined);
      if (effectiveCertificationError) {
        if (
          CERTIFYING_TYPES.has(node.type) &&
          typeof node.data === "object" &&
          node.data !== null &&
          !Array.isArray(node.data) &&
          (((node.data as Record<string, unknown>)["exit_code"] !== undefined &&
            (node.data as Record<string, unknown>)["exit_code"] !== 0) ||
            (node.type === "verifier_receipt" &&
              (node.data as Record<string, unknown>)["exitCode"] !==
                undefined &&
              (node.data as Record<string, unknown>)["exitCode"] !== 0) ||
            String(
              (node.data as Record<string, unknown>)["status"] ?? "",
            ).toLowerCase() === "failed")
        ) {
          hasContradiction = true;
          criterionFailed = true;
        } else {
          hasUnknown = true;
          criterionUnknown = true;
        }
        errors.push(`${node.id}: ${effectiveCertificationError}`);
        continue;
      }
      supported = true;
      const refs = criterionEvidenceRefs.get(requirement.id) ?? [];
      refs.push(node.id);
      criterionEvidenceRefs.set(requirement.id, refs);
    }
    if (supported && !criterionFailed && !criterionUnknown) {
      satisfied.push(requirement.id);
    }
    if (criterionFailed) {
      criterionStatuses.set(requirement.id, "failed");
      if (!missing.includes(requirement.id)) missing.push(requirement.id);
    } else if (criterionUnknown) {
      criterionStatuses.set(requirement.id, "unknown");
      if (!missing.includes(requirement.id)) missing.push(requirement.id);
    } else if (supported) {
      criterionStatuses.set(requirement.id, "satisfied");
    } else {
      criterionStatuses.set(requirement.id, "missing");
      if (!missing.includes(requirement.id)) missing.push(requirement.id);
    }
  }

  const perCriterion = criterionResults(input.contract, criterionStatuses, criterionEvidenceRefs, input.cannotProduceProofTarget);

  if (hasContradiction)
    return {
      status: "FAILED",
      verified: false,
      satisfied_requirements: satisfied,
      missing_requirements: missing,
      errors,
      criterion_results: perCriterion,
    };
  if (
    required.length > 0 &&
    satisfied.length === required.length &&
    !hasUnknown &&
    errors.length === 0
  ) {
    return {
      status: "VERIFIED",
      verified: true,
      satisfied_requirements: satisfied,
      missing_requirements: [],
      errors: [],
      criterion_results: perCriterion,
    };
  }
  if (hasUnknown && satisfied.length === 0)
    return {
      status: "UNKNOWN",
      verified: false,
      satisfied_requirements: satisfied,
      missing_requirements: missing,
      errors,
      criterion_results: perCriterion,
    };
  if (satisfied.length > 0)
    return {
      status: "PARTIAL",
      verified: false,
      satisfied_requirements: satisfied,
      missing_requirements: missing,
      errors,
      criterion_results: perCriterion,
    };
  return {
    status: "UNVERIFIED",
    verified: false,
    satisfied_requirements: satisfied,
    missing_requirements: missing,
    errors,
    criterion_results: perCriterion,
  };
}
