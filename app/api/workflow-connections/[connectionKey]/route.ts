import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { createWorkflowConnectionDefinitionRepository, getProviderCredentialVault,
  getProviderModelService, getWorkflowProviderConnectionStore, workflowRuntimeCommand } from "@/lib/workflow-services";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { PROVIDER_CONNECTION_TYPE_IDS, requireProviderConnectionType, normalizeConnectionModel,
  assertProviderCredentialContract } from "@/lib/provider-connection-types";
import { connectionDefinitionSchema } from "@/lib/workflow-connection-definitions";
import { buildProviderConnectionDefinition } from "@/lib/provider-connection-definition-policy";
import { assertCompatibleConnectionTypeChange } from "@/lib/provider-authentication-lifecycle";
import { providerConnectionDescriptor } from "@/lib/git-workflow-provider-connection-store";
import { compensateCredentialFailure } from "@/lib/provider-credential-vault";
import { requireOllamaBrowser } from "@/lib/ollama-browser-admission";

const input = z.object({ displayName: z.string().trim().min(1).max(120),
  adapter: z.enum(PROVIDER_CONNECTION_TYPE_IDS).optional(), model: z.string().trim().min(1).max(120).optional(),
  configuration: z.unknown().optional(), credential: z.string().min(1).max(8192).optional(),
  repositoryRevision: z.string().min(1).optional() }).strict();

export async function PUT(request: Request, { params }: { params: Promise<{ connectionKey: string }> }) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const { connectionKey } = await params;
    const body = input.parse(await readBoundedJson(request, 12288));
    const repository = createWorkflowConnectionDefinitionRepository(auth.access);
    const git = await repository.getConnection(connectionKey);
    if (!git) throw new Error("connection_unavailable");
    if (body.repositoryRevision !== git.fileSha) throw new Error("connection_revision_conflict");
    const type = requireProviderConnectionType(body.adapter ?? git.definition.runtime);
    assertCompatibleConnectionTypeChange(requireProviderConnectionType(git.definition.runtime), type);
    const model = type.model.required ? (body.model ?? git.definition.model) : undefined;
    const configuration = type.safeConfiguration.parse(body.configuration === undefined ? git.definition.configuration : body.configuration);
    normalizeConnectionModel(type, model);
    const changed = JSON.stringify(configuration) !== JSON.stringify(git.definition.configuration);
    const newOllamaDestination = type.id === "ollama-chat" && changed;
    if (newOllamaDestination) assertProviderCredentialContract(type, configuration, body.credential);
    else if (body.credential) throw new Error("credential_source_invalid");
    const providerModels = await getProviderModelService(auth.access.repositoryId);
    if (type.model.location === "browser") {
      await requireOllamaBrowser({ ...auth, request }, [model!]);
    } else if (type.authentication === "delegated-oauth") {
      if (changed) await workflowRuntimeCommand({ operation: "work-iq", method: "checkConfiguration",
        repositoryId: auth.access.repositoryId, arguments: [git.definition.credential!.secretRef] });
    } else if (newOllamaDestination) {
      await providerModels.validate(type.id, body.credential, model, configuration);
    } else {
      await providerModels.validateSaved(providerConnectionDescriptor(git, true), type.id, model, configuration);
    }
    if (!repository.updateConnection) throw new Error("connection_repository_unavailable");
    // A new endpoint receives only a freshly supplied bearer value. The prior
    // vault identity still belongs to any Runs that froze the previous URL.
    let credential = git.definition.credential;
    const vault = newOllamaDestination && body.credential ? await getProviderCredentialVault(auth.access.repositoryId) : undefined;
    const newSecret = vault && body.credential ? await vault.create(body.credential) : undefined;
    if (newOllamaDestination) {
      const secretRef = newSecret;
      credential = secretRef ? { source: "adt-vault", secretRef } : undefined;
    }
    const definition = connectionDefinitionSchema.parse(buildProviderConnectionDefinition(type,
      { schemaVersion: 1, id: git.definition.id, name: body.displayName, credential }, model, configuration));
    try { await repository.updateConnection(definition, git.fileSha); }
    catch (error) {
      if (newSecret && vault && error instanceof Error && error.message === "connection_revision_conflict")
        await compensateCredentialFailure(error, () => vault.delete(newSecret));
      throw error;
    }
    const store = await getWorkflowProviderConnectionStore(auth.access);
    return NextResponse.json({ connection: await store.getSafeDescriptor(connectionKey) }, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
