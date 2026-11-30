import {createGitHubAppJwt,GitHubResponseShapeError,getConfiguredRepository,getRepositoryInstallation,InstallationCredentialError,mintInstallationTokenForRepositoryName,type GitHubAppIdentityConfig} from "./github-app.ts";
import {GitHubHttpError,GitHubRequestTimeoutError} from "./github-request.ts";
import {ResponseJsonError} from "./bounded-json.ts";
import {classifyTransportException} from "./safe-transport-exception.ts";
import type {ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";

export type ManagedRepositoryDescriptor={environmentKey:string;managed:true;owner:string;repository:string;baseBranch:string};
export type ManagedCodeRepositoryContext=ManagedRepositoryDescriptor&{repositoryId:number;installationId:number};
export class ManagedCodeRepositoryAuthorizationError extends Error{
 readonly name="ManagedCodeRepositoryAuthorizationError";
 readonly code:string;
 readonly reason:"app_access"|"identity_mismatch"|"temporary_unavailable";
 readonly executionEvidence:ExecutionFailureEvidence;
 constructor(reason:ManagedCodeRepositoryAuthorizationError["reason"],cause:ExecutionFailureEvidence["cause"],upstreamStatus?:number){
  super(`Managed code repository authorization failed: ${reason}`);
  this.reason=reason;
  this.code=`managed_code_repository_${reason}`;
  this.executionEvidence={component:"github",operation:"repository_authorization",cause,upstreamStatus,outcome:"not_started"};
 }
}

const same=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
export async function resolveManagedCodeRepositoryContext(descriptor:ManagedRepositoryDescriptor,app:GitHubAppIdentityConfig,fetchImpl:typeof fetch=fetch):Promise<ManagedCodeRepositoryContext>{
 let appJwt:string;
 try{appJwt=await createGitHubAppJwt(app.appId,app.privateKey)}catch{
  throw new ManagedCodeRepositoryAuthorizationError("temporary_unavailable","github_app_configuration_invalid");
 }
 try{
  const installation=await getRepositoryInstallation({owner:descriptor.owner,repo:descriptor.repository},appJwt,fetchImpl);
  const token=await mintInstallationTokenForRepositoryName(installation.id,descriptor.repository,appJwt,"read",fetchImpl);
  if(token.permissions.contents!=="read"&&token.permissions.contents!=="write")throw new ManagedCodeRepositoryAuthorizationError("app_access","github_credential_rejected");
  const repository=await getConfiguredRepository({owner:descriptor.owner,repo:descriptor.repository},token.token,fetchImpl);
  if(!Number.isSafeInteger(repository.id)||repository.id<1||!same(repository.owner.login,descriptor.owner)||!same(repository.name,descriptor.repository))throw new ManagedCodeRepositoryAuthorizationError("identity_mismatch","managed_repository_authority_denied");
  return{...descriptor,owner:repository.owner.login,repository:repository.name,repositoryId:repository.id,installationId:installation.id};
 }catch(error){
  if(error instanceof ManagedCodeRepositoryAuthorizationError)throw error;
  const status=error instanceof ResponseJsonError?error.upstreamStatus:error instanceof GitHubHttpError||error instanceof InstallationCredentialError?error.status:undefined;
  const transport=classifyTransportException(error).reason;
  const cause=error instanceof ResponseJsonError?error.causeCode:error instanceof GitHubResponseShapeError?"response_schema_invalid":
   error instanceof InstallationCredentialError&&error.causeCode?error.causeCode:error instanceof GitHubRequestTimeoutError?"timeout":
   status!==undefined?status>=300&&status<400?"unexpected_redirect":"http_rejected":transport==="unknown"?"github_unavailable":transport;
  throw new ManagedCodeRepositoryAuthorizationError(status===401||status===403||status===404?"app_access":"temporary_unavailable",cause,status);
 }
}
