# Set up Advisor

Advisor opens Conversations filtered to the Workflow selected for the current artifact repository. It uses the same execution, approval, and history experience as other conversations.

## Configure the Workflow

- Open **Settings → Advisor configuration**, select an existing Workflow by name and ID, and save. ADT uses `advisor` as the default until a selection is saved.
- Check the selected Workflow's graph, Agents, Connections and execution policy in Settings. If the selection goes missing, restore the definition or save a different Workflow. Settings links directly to the selected definition and editor.
- Changing the selection affects new Advisor conversations. Earlier conversations and their Runs keep their original Workflow and remain available in **Conversations**.

- Configure a compatible tool-capable provider Connection. The Agent selects the Connection, and the Connection supplies the model.
- Generate starter definitions in a checkout of the configured artifact repository using the setup command.

  ```sh
  npm run advisor:definitions -- /path/to/artifact-definitions tool-capable-connection-id
  ```

- The generator creates definitions only when the corresponding paths are absent. Review and commit the generated files through the normal Git-backed definition process.
- For an existing `advisor` Workflow that previously inherited read-only protection, set **Execution policy** to **Read-only** in the Workflow editor and save the definition. New Runs require either an explicit policy on the Workflow or inherited read-only protection from an Agent or reusable Workflow. This applies in both Advisor and Conversations.
- The current starter enables attached files on the read-only analysis Agent. To upgrade an existing Advisor, open the `advisor` Workflow in the authorised Workflow editor. Select its analysis Agent block and enable **Additional context → Attached file context**. The editor upgrades a version 1 block to version 2 when you enable the setting. Review and save the definition through the normal Git-backed process. Keep the read-only declarations, tool grants, and proposal and answer blocks. Check the configured model before attaching an image. [Conversation attachments](conversations.md#compose-reference-and-attach)
- Choose **Standard (ordinary grants)** on the Workflow only when you intend to use the ordinary authority of its Agents. Read-only declarations on Agents or reused Workflows still restrict the whole Run. Existing Runs keep their [admitted limits](../specs/agent-workflows.md#read-only-execution-policy) and remain subject to current authorisation and security checks.
- The starter recommends improvements and offers proposal review when the request calls for it. Generate starter definitions in a separate checkout to compare against an installed Advisor. Review and apply the Git changes explicitly for your repository.
- Add a **Knowledge Proposal** block to a selected analysis output when you want to offer it for knowledge review. [Advisor evidence and proposals](advisor-improvements.md)
- Explicitly granted native ADT reads use the usual ADT security controls from both entry points.

## Review and publish knowledge

- A **Knowledge Proposal** block offers **Review & save to knowledge** after successful execution. Other Workflows can use the same block.
- The action opens an editable proposal with the recorded source Run and revision. Review the claims, add the subject Workflow or Agent IDs where relevant, and remove sensitive content before saving.
- Review the saved proposal and confirm the exact document and Git target to publish. Changing the draft requires a fresh review.
- Publication rechecks current repository authority and Git revision. Detected secret material is rejected. If the outcome is uncertain, inspect Git before preparing another mutation.
- Existing proposals and published entries remain available under **Advisor → Knowledge**. Published content follows the [knowledge repository contract](external-artifact-repository-contract.md#advisor-knowledge).

## Commission and recover

- Configure the GitHub App Contents authority required for authenticated human knowledge publication. Use the repository validator to check the knowledge directory.
- Grant sensitive observability tools only where needed. They require exact-call human approval before a model receives the selected evidence.
- After a Runtime restore, reopen a conversation and run a representative Advisor question. Published knowledge remains recoverable from Git.
