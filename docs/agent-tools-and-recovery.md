# Agent tools, approval and recovery

ADT owns tool authority. Models may propose calls, but only ADT can admit and execute them. Tool calls are internal Agent events rather than authored Workflow blocks.

## Responsibilities

- Git owns Agent grants, Workflow restrictions, non-secret Tool definitions, frozen catalogues, and declarative policy text.
- PostgreSQL owns durable conversations, proposals, approvals, admissions, results, uncertainty, reconciliation evidence, and trusted policy attestations.
- Runtime owns model/tool progression, credential resolution, policy/security evaluation, and exact admitted execution.
- Model requests receive tool schemas but never MCP credentials or independent tool-execution authority.
- The explicit Workflow Approval block remains separate from per-tool approval.

## Authoring and maximum authority

- Tools are enabled explicitly on an Agent; tool-free Agents remain tool-free.
- Agent grants define maximum authority.
- A Workflow Agent block may inherit or narrow those grants, require approval, or lower execution budgets; it cannot expand authority.
- Tool discovery never changes an existing Agent's grants automatically.
- Runtime freezes the selected non-secret tool contract for a run. Normal Agent execution does not rediscover a broader catalogue.
- Exact grant identifiers, authoring schema, and numeric limits remain authoritative in source and the editor.

## Trusted policy and delegated roles

Tool-policy administration, human approval, and uncertainty reconciliation are separate operator-delegated roles. Current repository access is required in addition to the relevant role.

- Assign trusted policy administration, approval and rejection, and uncertain-work reconciliation separately in **Settings → Repository permissions**.
- GitHub identities and grants are current at the point of admission. Revoking approval authority prevents new admissions based on that user's past approvals.
- Permission administration and knowledge index maintenance are separate capabilities. [Permission bootstrap and recovery](adt-configuration.md#repository-permissions-and-recovery)
- One role never implies another, and per-tool reviewer restrictions may only narrow eligible approvers.
- Ordinary Git authorship or repository write access is not proof of policy-administrator authority.

Trusted policy is bound to the exact repository/tool/target/authentication identity by protected Runtime state. Direct or stale Git edits cannot create trusted execution authority by themselves.

- Trusted read-only work may execute automatically after mandatory checks.
- Unknown, mutating, or sensitive work requires approval unless trusted policy explicitly permits a narrower automatic case.
- Denial always wins over approval/automatic execution.
- Agent/Workflow restrictions, frozen policy, current mandatory policy, credential identity, and Security Profile checks can only narrow execution.
- Replacing relevant credentials or trust-boundary configuration invalidates authority that depended on the prior identity.
- Missing, stale, conflicting, or unverified policy state fails closed until an authorised administrator repairs/reviews it.

Exact policy JSON, digest construction, attestation representation, mutation sequencing, and conditional-rule schema remain authoritative in source/tests.

## Model and tool lifecycle

1. Runtime claims a bounded model turn and presents only the Agent's effective tool schemas.
2. The model returns text and zero or more proposals.
3. ADT durably records the proposals before any external tool call.
4. ADT validates the exact proposal against grants, schema, resource restrictions, credentials, trusted policy, and Security Profile.
5. If human approval is required, the exact invocation waits durably without holding an execution lease.
6. Approval/rejection is recorded against that immutable invocation; approval revalidates current mandatory authority before execution.
7. Runtime admits at most the exact authorised call and resolves only its scoped tool credential.
8. The external result, denial, known failure, or uncertainty is persisted before the Agent can continue.
9. A later model turn receives correlated tool results only after the relevant earlier calls have reached authoritative outcomes.

Rejection produces a correlated denial rather than executing the call. Calls within one Agent are ordered; separate Workflow branches may progress independently.

## Security Profiles

- A configured Security Profile evaluates an exact call after ADT grant/policy checks.
- Security Profiles never grant a tool or relax ADT policy.
- Required enforcement must be available and affirmative; missing, ambiguous, or negative evidence prevents execution.
- Human approval never overrides Security Profile denial.
- Security credentials remain Runtime-vault material and never enter model-visible tool definitions.

## Durable recovery

- Model turns and tool calls are durably bounded.
- A model request with an uncertain provider outcome is not automatically replayed.
- An admitted external tool call is never reassigned merely because time passed.
- Recorded successful/known outcomes are reused after Runtime replacement.
- Missing results, transport uncertainty, or inability to persist a returned outcome become explicit recovery states rather than fabricated success/failure.
- Cancellation prevents new admissions but does not claim that already-dispatched external work stopped.
- Exact deadlines, byte/token budgets, retry counters, transport cancellation, and persistence state transitions remain implementation details in source/tests.

### Codex-originated invocations

A compatible split Runner keeps the originating Codex turn open while Runtime advances the exact invocation through the shared Tool Inspector and journal. Runtime binds the result to the admitted job, thread, turn and call. Lost acknowledgements can be observed again with the same invocation identity.

If the originating turn is interrupted, inspect the journal for any admitted calls and reconcile uncertain outcomes before starting a fresh execution. A confirmed result can outlive the Codex turn that requested it.

## Operator reconciliation

Use the run inspector's **Agent tool activity** panel for an invocation whose external outcome is unknown. Only a delegated tool operator may reconcile it.

For a Skill invocation, the panel shows the action, frozen Skill and revision, and exact resource path where applicable, with the activation and invocation identities. The same scope is available when deciding a pending Skill approval. The panel keeps Skill instructions, resource contents, and model reasoning private.

1. Inspect the recorded invocation/admission identity, target, arguments, and audit history.
2. Investigate the target system's independent audit/idempotency evidence.
3. Record one of the supported conclusions: verified success with a result, confirmed non-execution, still unresolved, or terminate without asserting an external outcome.
4. Record the evidence/basis used for that conclusion.

Never infer non-execution from a timeout or missing response. Before confirming non-execution, ensure the prior executor can no longer dispatch the old admission and independently verify that the action did not occur.

A matching late result may still become authoritative until a competing authoritative reconciliation decision wins. Stale evidence cannot settle a replacement admission.

## Provider and schema compatibility

- Tool-capable provider paths use the common ADT grant, approval, Security Profile, journaling, and recovery contract.
- Provider/model availability and tool capability are separate observations; successful model discovery alone does not prove that a model will accept tools/settings.
- Provider-specific API restrictions, model-specific option rules, endpoint allowlists, JSON Schema subset, and exact size limits are validated by the current implementation and may evolve independently.
- Hosted provider tools, provider-managed handoffs, arbitrary reasoning persistence, and other provider features are unsupported unless ADT explicitly models them.

The provider registry, model-policy code, schemas, and tests are authoritative for the current capability matrix.

## Commissioning tools

Before enabling a tool/provider combination in production:

- commission Runtime and the provider connection separately;
- discover the intended Tool definition through the application and grant only the required tool;
- verify the intended trusted policy and delegated approver/operator roles;
- use a harmless operator-controlled tool with independent audit evidence to prove one exact proposal produces one exact external call and correlated result;
- verify approval blocks external execution until the exact decision is recorded;
- verify rejection produces no external effect;
- verify the configured Security Profile allows and denies known cases as intended;
- exercise uncertainty/reconciliation using an independently auditable non-production target;
- record the provider/model/tool/security identities tested without recording credentials or private reasoning.

Fixture/unit coverage does not certify a live provider, model, MCP server, or Security Profile deployment. A commissioning result applies only to the configuration that was actually tested.


## Review Agent teams

- Configure specialists and limits in the Agent editor. A Workflow block or an eligible Conversation setting can restrict the team for that activation.
- Expand **Agent plans and delegation** in the Run or Conversation activity. Each visit shows the reported plan revisions and the actual delegated executions, objectives and results.
- A specialist receives its own execution and tool budgets within the enclosing allowance. Explicit file selection carries the admitted version and mode. A document excerpt stays an excerpt.
- Review a delegated tool approval in the Agent tool inspector. It shows the specialist and parent activation alongside the exact tool call.
- Codex delegation uses the split Runner. A Codex ancestor holds the sole Runner slot, so a descendant requesting it receives a capacity denial. Native specialists under a Codex turn use the same tool approval and reconciliation controls. Actual human approval waits pause the corresponding Runner allowance.
- Runtime replacement resumes persisted child progression. Runner interruption can end the original Codex turn. Use the journal to reconcile external uncertainty and the Files controls to recover retained delivery receipts.
- Deploy the matching Worker and Runtime release with the PostgreSQL migration. Update the split Controller and Executor before enabling Codex plan reporting.
