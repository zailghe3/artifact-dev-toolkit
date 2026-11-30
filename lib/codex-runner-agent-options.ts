import {codexRunnerOptionsSchema} from "./workflow-adapter.ts";
import type {CodexRunnerSnapshot} from "./workflow-services.ts";
import type { ObservationFailure } from "./diagnostic-observations.ts";

export class CodexRunnerCatalogueError extends Error {
 readonly diagnostic?: ObservationFailure;
 constructor(code: string, diagnostic?: ObservationFailure) {
  super(code);
  this.diagnostic=diagnostic;
 }
}

export function validateCodexRunnerOptionsAgainstSnapshot(options:unknown,catalog:CodexRunnerSnapshot){
 const parsed=codexRunnerOptionsSchema.parse(options);
 const observed=catalog.observations;
 if(!catalog.configured||!catalog.reachable)throw new CodexRunnerCatalogueError("connection_unavailable",observed?.configuration??observed?.capabilities??observed?.environments??observed?.authentication);
 if(!catalog.capabilitiesAvailable)throw new CodexRunnerCatalogueError("codex_capabilities_unavailable",observed?.capabilities);
 if(!catalog.codexAvailable)throw new Error("codex_unavailable");
 if(!catalog.jobExecution)throw new Error("codex_job_execution_unavailable");
 if(!catalog.environmentCatalogAvailable)throw new CodexRunnerCatalogueError("codex_environment_catalog_unavailable",observed?.environments);
 const environment=catalog.environments.find(item=>item.key===parsed.environmentKey);
 if(!environment?.enabled||!environment.ready)throw new Error("codex_environment_unavailable");
 if(!catalog.authStatusAvailable)throw new CodexRunnerCatalogueError("codex_auth_status_unavailable",observed?.authentication);
 if(!catalog.authenticated)throw new Error("codex_authentication_unavailable");
 if(!catalog.modelCatalogAvailable)throw new CodexRunnerCatalogueError("codex_model_catalog_unavailable",observed?.models);
 const model=parsed.model?catalog.models.find(item=>item.id===parsed.model):catalog.models.find(item=>item.isDefault);
 if(parsed.model&&!model)throw new Error("codex_model_unavailable");
 if(parsed.reasoningEffort&&(!model||!model.supportedReasoningEfforts.some(item=>item.reasoningEffort===parsed.reasoningEffort)))throw new Error("codex_reasoning_effort_unavailable");
 return parsed;
}
