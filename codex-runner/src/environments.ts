import { filesystemFailure, SafeError } from "./errors.js";
import {access,mkdir,open,readFile,realpath,rm,stat} from "node:fs/promises";
import {constants} from "node:fs";
import {isAbsolute,join} from "node:path";
import {randomBytes} from "node:crypto";
import {execFile} from "node:child_process";

import type {RunnerFailureEvidence} from "./runner-failure-contract.js";

export type RunnerSandbox="read-only"|"workspace-write";
export interface ManagedRepositoryConfiguration{managed:true;owner:string;repo:string;baseBranch:string}
export interface RunnerEnvironment{key:string;name:string;cwd:string;enabled:boolean;sandbox:RunnerSandbox;ready:boolean;readinessFailure?:RunnerFailureEvidence;repository?:ManagedRepositoryConfiguration}
export interface PublicRunnerEnvironment{key:string;name:string;enabled:boolean;ready:boolean;sandbox:RunnerSandbox;managedRepository?:boolean;readinessFailure?:RunnerFailureEvidence}
export interface WorkspaceDiagnostics{environmentKey:string;filesystemReady:boolean;gitAvailable:boolean;gitRepository:boolean;headCommit:string|null;dirty:boolean|null}
const ID=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const exact=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).every(key=>keys.includes(key))&&keys.every(key=>Object.hasOwn(value,key));

export async function loadRunnerEnvironments(file:string|undefined,probeFilesystem=true):Promise<RunnerEnvironment[]>{
 if(!file)return[];
 let source:string;
 try{source=await readFile(file,"utf8")}
 catch(error){throw new SafeError("invalid_environments_configuration",503,{failureCause:filesystemFailure(error)??"environment_configuration_unreadable"})}
 let parsed:unknown;
 try{parsed=JSON.parse(source)}
 catch{throw new SafeError("invalid_environments_configuration",503,{failureCause:"environment_configuration_json_invalid"})}
 if(!parsed||typeof parsed!=="object"||Array.isArray(parsed)||!exact(parsed as Record<string,unknown>,["schemaVersion","environments"])||(parsed as Record<string,unknown>).schemaVersion!==1||!Array.isArray((parsed as Record<string,unknown>).environments)||(parsed as {environments:unknown[]}).environments.length>100)throw new SafeError("invalid_environments_configuration",503,{failureCause:"environment_configuration_schema_invalid"});
 const keys=new Set<string>(),result:RunnerEnvironment[]=[];
 for(const raw of (parsed as {environments:unknown[]}).environments){
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw as object).some(k=>!["key","name","cwd","enabled","sandbox","repository"].includes(k))||!["key","name","cwd","enabled","sandbox"].every(k=>Object.hasOwn(raw as object,k)))throw new SafeError("invalid_environments_configuration",503,{failureCause:"environment_configuration_schema_invalid"});
  const {key,name,cwd,enabled,sandbox,repository}=raw as Record<string,unknown>;
  if(typeof key!=="string"||key.length>80||!ID.test(key)||keys.has(key)||typeof name!=="string"||!name.trim()||name.length>120||typeof cwd!=="string"||!isAbsolute(cwd)||typeof enabled!=="boolean"||(sandbox!=="read-only"&&sandbox!=="workspace-write"))throw new SafeError("invalid_environments_configuration",503,{failureCause:"environment_configuration_schema_invalid"});
  let managed:ManagedRepositoryConfiguration|undefined;if(repository!==undefined){if(sandbox!=="workspace-write"||!repository||typeof repository!=="object"||Array.isArray(repository)||!exact(repository as Record<string,unknown>,["managed","owner","repo","baseBranch"]))throw new SafeError("invalid_environments_configuration",503,{failureCause:"environment_configuration_schema_invalid"});const r=repository as Record<string,unknown>;if(r.managed!==true||typeof r.owner!=="string"||!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(r.owner)||typeof r.repo!=="string"||!/^[A-Za-z0-9._-]{1,100}$/.test(r.repo)||r.repo==="."||r.repo===".."||typeof r.baseBranch!=="string"||!/^[A-Za-z0-9](?:[A-Za-z0-9._/-]{0,98}[A-Za-z0-9])?$/.test(r.baseBranch)||r.baseBranch.includes("..")||r.baseBranch.includes("//")||r.baseBranch.startsWith("adt/codex/"))throw new SafeError("invalid_environments_configuration",503,{failureCause:"environment_configuration_schema_invalid"});managed={managed:true,owner:r.owner,repo:r.repo,baseBranch:r.baseBranch}}
  keys.add(key);let canonical=cwd;if(probeFilesystem&&!managed)try{canonical=await realpath(cwd);if(!(await stat(canonical)).isDirectory())throw new Error()}catch(error){throw new SafeError("invalid_environments_configuration",503,{failureCause:filesystemFailure(error)??"workspace_validation_failed"})}
  const readiness=enabled&&!managed&&probeFilesystem?await observeWorkspaceReadiness(canonical,sandbox):{ready:false};
  result.push({key,name:name.trim(),cwd:canonical,enabled,sandbox,ready:readiness.ready,
   ...(readiness.failure?{readinessFailure:readiness.failure}:{}),...(managed?{repository:managed}:{})});
 }
 return result.sort((a,b)=>a.name.localeCompare(b.name)||a.key.localeCompare(b.key));
}
export async function observeWorkspaceReadiness(cwd:string,sandbox:RunnerSandbox):Promise<{ready:boolean;failure?:RunnerFailureEvidence}>{
 try{
  await access(cwd,constants.R_OK|constants.X_OK);
  if(sandbox==="workspace-write"){
   const probe=join(cwd,`.adt-runner-probe-${randomBytes(12).toString("hex")}`);
   const handle=await open(probe,"wx",0o600);
   try{await handle.close()}
   catch(error){await rm(probe,{force:true}).catch(()=>undefined);throw error}
   await rm(probe,{force:true});
  }
  return {ready:true};
 }catch(error){
  return {ready:false,failure:{origin:"runner",failureCause:filesystemFailure(error)??"workspace_probe_unavailable"}};
 }
}
export async function workspaceReadiness(cwd:string,sandbox:RunnerSandbox){return (await observeWorkspaceReadiness(cwd,sandbox)).ready}

export function publicEnvironment(value:RunnerEnvironment,includeEvidence=false):PublicRunnerEnvironment{return{key:value.key,name:value.name,enabled:value.enabled,ready:value.ready,sandbox:value.sandbox,...(value.repository?{managedRepository:true}:{}),...(includeEvidence&&value.readinessFailure?{readinessFailure:value.readinessFailure}:{})}}
function git(cwd:string,args:string[]):Promise<{ok:boolean;stdout:string}>{return new Promise(resolve=>execFile("git",args,{cwd,timeout:2_000,maxBuffer:8_192,encoding:"utf8"},(error,stdout)=>resolve({ok:!error,stdout:stdout.slice(0,4096)})))}
/** Read-only bounded diagnostics; paths, stderr, branches, remotes, and filenames never escape. */
export async function diagnoseWorkspace(environment:RunnerEnvironment):Promise<WorkspaceDiagnostics>{const base={environmentKey:environment.key,filesystemReady:environment.ready,gitAvailable:false,gitRepository:false,headCommit:null,dirty:null};const version=await git(environment.cwd,["--version"]);if(!version.ok)return base;const repository=await git(environment.cwd,["rev-parse","--is-inside-work-tree"]);if(!repository.ok||repository.stdout.trim()!=="true")return{...base,gitAvailable:true};const head=await git(environment.cwd,["rev-parse","--verify","HEAD"]),status=await git(environment.cwd,["status","--porcelain=v1","--untracked-files=normal"]);return{...base,gitAvailable:true,gitRepository:true,headCommit:head.ok&&/^[a-f0-9]{40}$/.test(head.stdout.trim())?head.stdout.trim():null,dirty:status.ok?status.stdout.length>0:null}}
export async function ensureStateDirectory(path:string){await mkdir(path,{recursive:true,mode:0o700});await access(path,constants.R_OK|constants.W_OK|constants.X_OK)}
