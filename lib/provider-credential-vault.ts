import {GitHubDefinitionFailure} from "./github-definition-response.ts";
import {
  decryptVaultCredential,
  encryptVaultCredential,
  type ProviderCredentialVaultKeyResolver,
  ProviderCredentialVaultError,
} from "./provider-credential-vault-crypto.ts";
import {executionFailureCauseSchema,recordedPostgresFailureCause,type ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import {DefinitionConflictError} from "./workflow-definition-repository.ts";

const SECRET_ID_PATTERN = /^sec_[A-Za-z0-9_-]{43}$/;
const MCP_BINDING_ID_PATTERN=/^mcpb_[A-Za-z0-9_-]{43}$/;
const SECURITY_BINDING_ID_PATTERN=/^spb_[A-Za-z0-9_-]{43}$/;

export type ProviderCredentialVaultDatabase = {
  dialect?: "postgres";
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T>(): Promise<T | null>;
      run(): Promise<{meta?: {changes?: number}}>;
    };
  };
};

type VaultRow = {
  secret_id: string;
  encrypted_credential: string;
  credential_iv: string;
  encryption_version: number;
  master_key_version: number;
  created_at: string;
  updated_at: string;
  revision: number;
};

export type ProviderCredentialVaultServiceErrorCode =
  | "vault_secret_id_invalid"
  | "vault_secret_exists"
  | "vault_secret_unavailable"
  | "vault_persistence_failed";

export class ProviderCredentialVaultServiceError extends Error {
  readonly code: ProviderCredentialVaultServiceErrorCode;
  readonly executionEvidence?:ExecutionFailureEvidence;
  constructor(code: ProviderCredentialVaultServiceErrorCode,executionEvidence?:ExecutionFailureEvidence) {
    super(code);
    this.code = code;
    this.executionEvidence=executionEvidence;
  }
}

export function vaultFailureEvidence(error:unknown,fallback:"vault_read_failed"|"vault_write_failed"|"vault_compensation_failed"):ExecutionFailureEvidence {
 if(error instanceof GitHubDefinitionFailure)return error.executionEvidence;
 const postgres=recordedPostgresFailureCause(error);
 const code=postgres??(error instanceof DefinitionConflictError?"connection_revision_conflict":error instanceof Error?("code" in error?error.code:error.message):undefined);
 const recognized=error instanceof ProviderCredentialVaultServiceError||error instanceof ProviderCredentialVaultError||
  error instanceof DefinitionConflictError||Boolean(postgres)||
  code==="connection_exists"||code==="connection_revision_conflict"||code==="definition_conflict"||code==="connection_repository_mutation_uncertain"||
  code==="oauth_state_invalid"||code==="oauth_binding_changed";
 return (error instanceof ProviderCredentialVaultServiceError?error.executionEvidence:undefined)??
  {cause:recognized?executionFailureCauseSchema.safeParse(code==="definition_conflict"?"connection_revision_conflict":code).data??fallback:fallback};
}

function invalidBinding(cause:"vault_binding_scope_invalid"|"vault_binding_target_invalid"){
 return new ProviderCredentialVaultServiceError("vault_persistence_failed",{component:"adt_runtime",cause,outcome:"not_started"});
}

function bindingConflict(){
 return new ProviderCredentialVaultServiceError("vault_persistence_failed",{component:"adt_runtime",cause:"vault_binding_conflict",outcome:"not_started"});
}

/** Only run compensation after the caller has established which revision can be safely restored. */
export async function compensateCredentialFailure(primary:unknown,compensate:()=>Promise<unknown>):Promise<never>{
 try{await compensate()}catch(error){
  const evidence=vaultFailureEvidence(primary,"vault_write_failed");
  throw new ProviderCredentialVaultServiceError("vault_persistence_failed",{
   ...evidence,secondaryCause:evidence.secondaryCause??vaultFailureEvidence(error,"vault_compensation_failed").cause,outcome:"unconfirmed",
  });
 }
 throw primary;
}

export function isProviderCredentialVaultSecretId(value: string) {
  return SECRET_ID_PATTERN.test(value);
}

export function generateProviderCredentialVaultSecretId() {
  return `sec_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}

function assertSecretId(secretId: string) {
  if (!isProviderCredentialVaultSecretId(secretId)) throw new ProviderCredentialVaultServiceError("vault_secret_id_invalid");
}

function changes(result: {meta?: {changes?: number}}) {
  return result.meta?.changes ?? 0;
}

/** Server-only credential storage. No safe descriptor or browser serialization is exposed here. */
export class D1ProviderCredentialVault {
  private readonly db: ProviderCredentialVaultDatabase;
  private readonly resolveKey: ProviderCredentialVaultKeyResolver;
  private readonly activeMasterKeyVersion: number;
  private readonly generateSecretId: () => string;
  private readonly generateBindingId:()=>string;
  private readonly repositoryId?: number;
  constructor(
    db: ProviderCredentialVaultDatabase,
    resolveKey: ProviderCredentialVaultKeyResolver,
    activeMasterKeyVersion = 1,
    generateSecretId: () => string = generateProviderCredentialVaultSecretId,
    generateBindingId:()=>string=()=>`mcpb_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`,
    repositoryId?: number,
  ) {
    if (db.dialect === "postgres" && (!Number.isSafeInteger(repositoryId) || (repositoryId ?? 0) < 1)) {
      throw invalidBinding("vault_binding_scope_invalid");
    }
    this.repositoryId = repositoryId;
    this.db = db;
    this.resolveKey = resolveKey;
    this.activeMasterKeyVersion = activeMasterKeyVersion;
    this.generateSecretId = generateSecretId;
    this.generateBindingId=generateBindingId;
  }

  private get repositoryFilter() {
    return this.repositoryId === undefined ? "" : " AND repository_id = ?";
  }

  private repositoryParameters() {
    return this.repositoryId === undefined ? [] : [this.repositoryId];
  }

  private async row(secretId: string) {
    try{return await this.db.prepare("SELECT * FROM provider_credential_vault WHERE secret_id = ?" + this.repositoryFilter).bind(secretId, ...this.repositoryParameters()).first<VaultRow>();}
    catch(error){throw new ProviderCredentialVaultServiceError("vault_persistence_failed",vaultFailureEvidence(error,"vault_read_failed"));}
  }

  private async insert(secretId: string, credential: string) {
    const encrypted = await encryptVaultCredential(credential, secretId, this.resolveKey, this.activeMasterKeyVersion);
    const now = new Date().toISOString();
    try {
      const sql = this.repositoryId === undefined
        ? "INSERT INTO provider_credential_vault(secret_id,encrypted_credential,credential_iv,encryption_version,master_key_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?)"
        : "INSERT INTO provider_credential_vault(secret_id,encrypted_credential,credential_iv,encryption_version,master_key_version,created_at,updated_at,repository_id) VALUES(?,?,?,?,?,?,?,?)";
      await this.db.prepare(sql)
        .bind(secretId, encrypted.ciphertext, encrypted.iv, encrypted.encryptionVersion, encrypted.masterKeyVersion, now, now, ...this.repositoryParameters()).run();
    } catch(error) {
      const evidence = vaultFailureEvidence(error,"vault_write_failed");
      let existing: VaultRow | null;
      try { existing = await this.row(secretId); }
      catch (failure) { throw new ProviderCredentialVaultServiceError("vault_persistence_failed", {
        ...evidence, secondaryCause: evidence.secondaryCause ?? vaultFailureEvidence(failure,"vault_read_failed").cause, outcome:"unconfirmed",
      }); }
      if (existing) throw new ProviderCredentialVaultServiceError("vault_secret_exists");
      throw new ProviderCredentialVaultServiceError("vault_persistence_failed",evidence);
    }
  }

  async create(credential: string) {
    const secretId = this.generateSecretId();
    assertSecretId(secretId);
    await this.insert(secretId, credential);
    return secretId;
  }

  async resolve(secretId: string) {
    assertSecretId(secretId);
    const row = await this.row(secretId);
    if (!row) throw new ProviderCredentialVaultServiceError("vault_secret_unavailable");
    return decryptVaultCredential({
      ciphertext: row.encrypted_credential,
      iv: row.credential_iv,
      encryptionVersion: row.encryption_version,
      masterKeyVersion: row.master_key_version,
    }, secretId, this.resolveKey);
  }

  private assertMcpIdentity(repositoryId:number,serverId:string,bindingId?:string){
    if(!Number.isSafeInteger(repositoryId)||repositoryId<1||(this.repositoryId!==undefined&&repositoryId!==this.repositoryId)||
       !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(serverId)||bindingId&&!MCP_BINDING_ID_PATTERN.test(bindingId))
      throw invalidBinding("vault_binding_scope_invalid");
  }
  private mcpTrustTarget(endpoint:string){try{const value=new URL(endpoint);if(value.protocol!=="https:")throw new Error();return value.href}catch{throw invalidBinding("vault_binding_target_invalid")}}
  private async mcpBinding(repositoryId:number,serverId:string){return this.db.prepare("SELECT binding_id,trust_target,secret_id FROM mcp_server_credentials WHERE repository_id=? AND server_id=?").bind(repositoryId,serverId).first<{binding_id:string;trust_target:string;secret_id:string}>();}
  async hasCredential(secretId: string): Promise<boolean> {
    try { await this.resolve(secretId); return true; }
    catch (error) {
      if (error instanceof ProviderCredentialVaultServiceError && error.code === "vault_secret_unavailable") return false;
      throw error;
    }
  }

  async currentMcpServerCredentialBinding(repositoryId:number,serverId:string,endpoint:string,secretId:string){this.assertMcpIdentity(repositoryId,serverId);const current=await this.mcpBinding(repositoryId,serverId);if(!current||current.trust_target!==this.mcpTrustTarget(endpoint)||current.secret_id!==secretId)throw new ProviderCredentialVaultServiceError("vault_secret_unavailable");return current.binding_id;}
  async ensureMcpServerCredentialBinding(repositoryId:number,serverId:string,endpoint:string,secretId:string){
    this.assertMcpIdentity(repositoryId,serverId);
    const trustTarget=this.mcpTrustTarget(endpoint);
    assertSecretId(secretId);
    const current=await this.mcpBinding(repositoryId,serverId);
    if(current){
      if(current.secret_id!==secretId||current.trust_target!==trustTarget)throw bindingConflict();
      return current.binding_id;
    }
    const bindingId=this.generateBindingId();
    this.assertMcpIdentity(repositoryId,serverId,bindingId);
    try{
      await this.db.prepare("INSERT INTO mcp_server_credentials(repository_id,server_id,binding_id,trust_target,secret_id,updated_at) VALUES(?,?,?,?,?,?)")
        .bind(repositoryId,serverId,bindingId,trustTarget,secretId,new Date().toISOString()).run();
    }catch(error){
      const evidence=vaultFailureEvidence(error,"vault_write_failed");
      let raced:Awaited<ReturnType<D1ProviderCredentialVault["mcpBinding"]>>;
      try{raced=await this.mcpBinding(repositoryId,serverId)}catch(failure){
        throw new ProviderCredentialVaultServiceError("vault_persistence_failed",{
          ...evidence,secondaryCause:evidence.secondaryCause??vaultFailureEvidence(failure,"vault_read_failed").cause,outcome:"unconfirmed",
        });
      }
      if(raced?.secret_id===secretId&&raced.trust_target===trustTarget)return raced.binding_id;
      if(raced)throw bindingConflict();
      throw new ProviderCredentialVaultServiceError("vault_persistence_failed",evidence);
    }
    return bindingId;
  }
  async rotateMcpServerCredential(repositoryId:number,serverId:string,bindingId:string,endpoint:string,secretId:string,expectedSecretId:string){this.assertMcpIdentity(repositoryId,serverId,bindingId);const trustTarget=this.mcpTrustTarget(endpoint);assertSecretId(secretId);assertSecretId(expectedSecretId);const result=await this.db.prepare("UPDATE mcp_server_credentials SET secret_id=?,updated_at=? WHERE repository_id=? AND server_id=? AND binding_id=? AND trust_target=? AND secret_id=?").bind(secretId,new Date().toISOString(),repositoryId,serverId,bindingId,trustTarget,expectedSecretId).run();if(changes(result)!==1)throw new ProviderCredentialVaultServiceError("vault_persistence_failed");}
  async replaceMcpServerCredentialBinding(repositoryId:number,serverId:string,oldBindingId:string,oldEndpoint:string,newEndpoint:string,secretId:string){this.assertMcpIdentity(repositoryId,serverId,oldBindingId);const oldTarget=this.mcpTrustTarget(oldEndpoint),newTarget=this.mcpTrustTarget(newEndpoint);assertSecretId(secretId);const bindingId=this.generateBindingId();this.assertMcpIdentity(repositoryId,serverId,bindingId);const result=await this.db.prepare("UPDATE mcp_server_credentials SET binding_id=?,trust_target=?,secret_id=?,updated_at=? WHERE repository_id=? AND server_id=? AND binding_id=? AND trust_target=?").bind(bindingId,newTarget,secretId,new Date().toISOString(),repositoryId,serverId,oldBindingId,oldTarget).run();if(changes(result)!==1)throw new ProviderCredentialVaultServiceError("vault_persistence_failed");return bindingId;}
  async restoreMcpServerCredentialBinding(repositoryId:number,serverId:string,bindingId:string,endpoint:string,secretId:string){this.assertMcpIdentity(repositoryId,serverId,bindingId);const trustTarget=this.mcpTrustTarget(endpoint);assertSecretId(secretId);const current=await this.mcpBinding(repositoryId,serverId);if(current?.binding_id===bindingId&&current.trust_target===trustTarget&&current.secret_id===secretId)return;if(current)await this.db.prepare("UPDATE mcp_server_credentials SET binding_id=?,trust_target=?,secret_id=?,updated_at=? WHERE repository_id=? AND server_id=?").bind(bindingId,trustTarget,secretId,new Date().toISOString(),repositoryId,serverId).run();else await this.db.prepare("INSERT INTO mcp_server_credentials(repository_id,server_id,binding_id,trust_target,secret_id,updated_at) VALUES(?,?,?,?,?,?)").bind(repositoryId,serverId,bindingId,trustTarget,secretId,new Date().toISOString()).run();}
  // Pin the verified identity even if a same-binding rotation races this lookup.
  async resolveMcpServerCredential(repositoryId:number,bindingId:string,expectedSecretId:string){
    this.assertMcpIdentity(repositoryId,"binding",bindingId);const row=await this.db.prepare("SELECT secret_id FROM mcp_server_credentials WHERE repository_id=? AND binding_id=?").bind(repositoryId,bindingId).first<{secret_id:string}>();
    if(!row||row.secret_id!==expectedSecretId)throw new ProviderCredentialVaultServiceError("vault_secret_unavailable");
    return this.resolve(row.secret_id);
  }

  async revokeMcpServerCredentialBinding(repositoryId:number,serverId:string,bindingId:string){this.assertMcpIdentity(repositoryId,serverId,bindingId);const result=await this.db.prepare("DELETE FROM mcp_server_credentials WHERE repository_id=? AND server_id=? AND binding_id=?").bind(repositoryId,serverId,bindingId).run();if(changes(result)!==1)throw new ProviderCredentialVaultServiceError("vault_persistence_failed");}

  private assertSecurityIdentity(repositoryId:number,profileId:string,bindingId?:string){if(!Number.isSafeInteger(repositoryId)||repositoryId<1||(this.repositoryId!==undefined&&repositoryId!==this.repositoryId)||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profileId)||bindingId&&!SECURITY_BINDING_ID_PATTERN.test(bindingId))throw invalidBinding("vault_binding_scope_invalid")}
  private securityTrustTarget(endpoint:string){try{const value=new URL(endpoint);if(value.protocol!=="wss:"||value.username||value.password||value.search)throw new Error();value.hash="";value.hostname=value.hostname.toLowerCase();if(value.port==="443")value.port="";return value.href}catch{throw invalidBinding("vault_binding_target_invalid")}}
  private async securityBinding(repositoryId:number,profileId:string){return this.db.prepare("SELECT binding_id,trust_target,secret_id FROM security_profile_credentials WHERE repository_id=? AND security_profile_id=?").bind(repositoryId,profileId).first<{binding_id:string;trust_target:string;secret_id:string}>()}
  async createSecurityProfileCredentialBinding(repositoryId:number,profileId:string,endpoint:string,credential:string){this.assertSecurityIdentity(repositoryId,profileId);const target=this.securityTrustTarget(endpoint),secretId=await this.create(credential),bindingId=`spb_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;this.assertSecurityIdentity(repositoryId,profileId,bindingId);try{await this.db.prepare("INSERT INTO security_profile_credentials(repository_id,security_profile_id,binding_id,trust_target,secret_id,updated_at) VALUES(?,?,?,?,?,?)").bind(repositoryId,profileId,bindingId,target,secretId,new Date().toISOString()).run();return bindingId}catch(error){return compensateCredentialFailure(error,()=>this.delete(secretId))}}
  async recoverSecurityProfileCredentialBinding(repositoryId:number,profileId:string,endpoint:string,credential:string){this.assertSecurityIdentity(repositoryId,profileId);const target=this.securityTrustTarget(endpoint),observed=await this.securityBinding(repositoryId,profileId),secretId=await this.create(credential),bindingId=`spb_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;this.assertSecurityIdentity(repositoryId,profileId,bindingId);try{if(observed){const result=await this.db.prepare("UPDATE security_profile_credentials SET binding_id=?,trust_target=?,secret_id=?,updated_at=? WHERE repository_id=? AND security_profile_id=? AND binding_id=? AND trust_target=? AND secret_id=?").bind(bindingId,target,secretId,new Date().toISOString(),repositoryId,profileId,observed.binding_id,observed.trust_target,observed.secret_id).run();if(changes(result)!==1)throw new ProviderCredentialVaultServiceError("vault_persistence_failed",{cause:"vault_binding_conflict"})}else await this.db.prepare("INSERT INTO security_profile_credentials(repository_id,security_profile_id,binding_id,trust_target,secret_id,updated_at) VALUES(?,?,?,?,?,?)").bind(repositoryId,profileId,bindingId,target,secretId,new Date().toISOString()).run()}catch(error){return compensateCredentialFailure(
 new ProviderCredentialVaultServiceError("vault_persistence_failed",vaultFailureEvidence(error,"vault_write_failed")),()=>this.delete(secretId));
 }if(observed)await this.delete(observed.secret_id).catch(()=>undefined);return bindingId}
  async rotateSecurityProfileCredential(repositoryId:number,profileId:string,bindingId:string,endpoint:string,credential:string){this.assertSecurityIdentity(repositoryId,profileId,bindingId);const row=await this.securityBinding(repositoryId,profileId);if(!row||row.binding_id!==bindingId||row.trust_target!==this.securityTrustTarget(endpoint))throw new ProviderCredentialVaultServiceError("vault_persistence_failed");await this.replace(row.secret_id,credential)}
  async replaceSecurityProfileCredentialBinding(repositoryId:number,profileId:string,oldBindingId:string,oldEndpoint:string,newEndpoint:string,credential:string){this.assertSecurityIdentity(repositoryId,profileId,oldBindingId);const old=await this.securityBinding(repositoryId,profileId);if(!old||old.binding_id!==oldBindingId||old.trust_target!==this.securityTrustTarget(oldEndpoint))throw new ProviderCredentialVaultServiceError("vault_persistence_failed");const secretId=await this.create(credential),bindingId=`spb_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;try{const result=await this.db.prepare("UPDATE security_profile_credentials SET binding_id=?,trust_target=?,secret_id=?,updated_at=? WHERE repository_id=? AND security_profile_id=? AND binding_id=? AND trust_target=?").bind(bindingId,this.securityTrustTarget(newEndpoint),secretId,new Date().toISOString(),repositoryId,profileId,oldBindingId,old.trust_target).run();if(changes(result)!==1)throw new ProviderCredentialVaultServiceError("vault_persistence_failed",{cause:"vault_binding_conflict"});await this.delete(old.secret_id).catch(()=>undefined);return bindingId}catch(error){return compensateCredentialFailure(
 new ProviderCredentialVaultServiceError("vault_persistence_failed",vaultFailureEvidence(error,"vault_write_failed")),()=>this.delete(secretId));
 }}
  async currentSecurityProfileCredentialBinding(repositoryId:number,profileId:string,endpoint:string){this.assertSecurityIdentity(repositoryId,profileId);const row=await this.securityBinding(repositoryId,profileId);if(!row||row.trust_target!==this.securityTrustTarget(endpoint))throw new ProviderCredentialVaultServiceError("vault_secret_unavailable");return{bindingId:row.binding_id,credentialConfigured:true}}
  async resolveSecurityProfileCredential(repositoryId:number,bindingId:string,endpoint:string){this.assertSecurityIdentity(repositoryId,"binding",bindingId);const row=await this.db.prepare("SELECT trust_target,secret_id FROM security_profile_credentials WHERE repository_id=? AND binding_id=?").bind(repositoryId,bindingId).first<{trust_target:string;secret_id:string}>();if(!row||row.trust_target!==this.securityTrustTarget(endpoint))throw new ProviderCredentialVaultServiceError("vault_secret_unavailable");return this.resolve(row.secret_id)}
  async revokeSecurityProfileCredentialBinding(repositoryId:number,profileId:string,bindingId:string){this.assertSecurityIdentity(repositoryId,profileId,bindingId);const row=await this.securityBinding(repositoryId,profileId);if(!row||row.binding_id!==bindingId)throw new ProviderCredentialVaultServiceError("vault_persistence_failed");await this.delete(row.secret_id)}

  async resolveWithRevision(secretId: string) {
    assertSecretId(secretId);
    const row = await this.row(secretId);
    if (!row) throw new ProviderCredentialVaultServiceError("vault_secret_unavailable");
    const value = await decryptVaultCredential({ ciphertext: row.encrypted_credential, iv: row.credential_iv, encryptionVersion: row.encryption_version, masterKeyVersion: row.master_key_version }, secretId, this.resolveKey);
    return { value, revision: row.revision ?? 1 };
  }

  async replaceIfRevision(secretId: string, expectedRevision: number, credential: string) {
    assertSecretId(secretId);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ProviderCredentialVaultServiceError("vault_persistence_failed");
    const encrypted = await encryptVaultCredential(credential, secretId, this.resolveKey, this.activeMasterKeyVersion);
    const result = await this.db.prepare("UPDATE provider_credential_vault SET encrypted_credential = ?, credential_iv = ?, encryption_version = ?, master_key_version = ?, revision = revision + 1, updated_at = ? WHERE secret_id = ? AND revision = ?" + this.repositoryFilter)
      .bind(encrypted.ciphertext, encrypted.iv, encrypted.encryptionVersion, encrypted.masterKeyVersion, new Date().toISOString(), secretId, expectedRevision, ...this.repositoryParameters()).run();
    return changes(result) === 1;
  }

  async replace(secretId: string, credential: string) {
    assertSecretId(secretId);
    const encrypted = await encryptVaultCredential(credential, secretId, this.resolveKey, this.activeMasterKeyVersion);
    const revisionUpdate = this.repositoryId === undefined ? "" : "revision = revision + 1, ";
    const result = await this.db.prepare("UPDATE provider_credential_vault SET encrypted_credential = ?, credential_iv = ?, encryption_version = ?, master_key_version = ?, " + revisionUpdate + "updated_at = ? WHERE secret_id = ?" + this.repositoryFilter)
      .bind(encrypted.ciphertext, encrypted.iv, encrypted.encryptionVersion, encrypted.masterKeyVersion, new Date().toISOString(), secretId, ...this.repositoryParameters()).run();
    if (changes(result) !== 1) throw new ProviderCredentialVaultServiceError("vault_secret_unavailable");
  }

  async delete(secretId: string) {
    assertSecretId(secretId);
    try{await this.db.prepare("DELETE FROM provider_credential_vault WHERE secret_id = ?" + this.repositoryFilter).bind(secretId, ...this.repositoryParameters()).run();}
    catch(error){throw new ProviderCredentialVaultServiceError("vault_persistence_failed",vaultFailureEvidence(error,"vault_write_failed"));}
  }

  async recover(secretId: string, credential: string) {
    assertSecretId(secretId);
    await this.insert(secretId, credential);
  }
}
