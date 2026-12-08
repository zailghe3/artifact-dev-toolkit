# Three-reviewer quality loop

Save the [Workflow](quality-review.workflow.json) in the artifact repository's `workflows/` folder and the four `*.agent.json` definitions in `agents/`. Bind the Agent definitions to available read-only capable Connections, keeping separate reviewer identities and selecting the appropriate models and read-only grants for each. Attach supporting evidence when starting the Run.

Each reviewer receives the current audit and has the same frozen original request and attachment selection. The three reviewer blocks share the JSON Schema embedded in the Workflow. The schema allows agreement, disagreement, or abstention and requires bounded evidence and objections.

The majority rule requires at least two agreements and no critical objection. Successful review returns the exact audit. An unsuccessful review passes every current response back to the Primary Agent with its last published audit. On the third unsuccessful vote, the Workflow asks a human to enter the unresolved outcome or an approved audit.

See [Condition authoring](../../workflow-conditions.md) for syntax, validation and recovery.
