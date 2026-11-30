const labels: Record<string, string> = {
  adt_runtime: "ADT Runtime",
  worker: "ADT Worker",
  codex_runner: "Codex Runner",
  runner: "Codex Runner",
  app_server: "Codex App Server",
  executor: "Codex Executor",
  repository_manager: "Repository Manager",
  github: "GitHub",
  replay_rejected: "Runtime rejected the signed request as a replay",
  http_rejected: "The upstream service rejected the request",
  response_body_unreadable: "The response body could not be read",
  response_json_invalid: "The service returned invalid JSON",
  response_schema_invalid: "The response did not match the expected format",
  response_too_large: "The response exceeded the permitted size",
  artifact_tree_truncated: "GitHub returned an incomplete repository tree",
  provider_response_invalid: "The model response did not match the expected format",
  provider_call_identity_reused: "The model reused a previous tool call identity",
  tool_proposal_unauthorized: "The model proposed a tool outside the Agent’s grants",
  tool_proposal_arguments_invalid: "The model proposed invalid tool arguments",
  model_result_persistence_failed: "ADT could not save the model result",
  model_outcome_unknown: "The model request outcome is unconfirmed",
  agent_connection_unavailable: "The frozen Agent connection is unavailable",
  agent_snapshot_invalid: "The frozen Agent configuration did not validate",
  agent_progression_failed: "ADT could not progress the Agent",
  adrian_invalid_verdict: "Adrian returned an invalid security verdict",
  adrian_policy_denied: "Adrian denied the tool call",
  adrian_verdict_timeout: "Adrian did not provide a verdict before the deadline",
};

/** Render codes that have already passed the corresponding service contract. */
export function failureCauseLabel(code: string) {
  return Object.hasOwn(labels, code) ? labels[code] : code.replaceAll("_", " ");
}
