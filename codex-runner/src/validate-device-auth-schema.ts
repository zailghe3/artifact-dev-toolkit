import {execFile} from "node:child_process";
import {mkdtemp,readdir,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {promisify} from "node:util";

const execute=promisify(execFile);
type Schema=Record<string,unknown>;
export interface SchemaDocument {filename:string;schema:unknown}

function object(value:unknown):value is Schema{return typeof value==="object"&&value!==null&&!Array.isArray(value)}
function normalize(documents:unknown[]):SchemaDocument[]{return documents.map((value,index)=>object(value)&&typeof value.filename==="string"&&"schema" in value?{filename:value.filename,schema:value.schema}:{filename:`document-${index}.json`,schema:value})}
function documentWithTitle(documents:SchemaDocument[],title:string){const matches=documents.filter(document=>object(document.schema)&&document.schema.title===title);return matches.find(document=>document.filename.startsWith("v2/"))??matches[0]}
function properties(schema:unknown){return object(schema)&&object(schema.properties)?schema.properties:undefined}
function required(schema:unknown,name:string){return object(schema)&&Array.isArray(schema.required)&&schema.required.includes(name)}

export function hasType(schema:unknown,type:string):boolean{
 if(!object(schema))return false;
 if(schema.type===type||(Array.isArray(schema.type)&&schema.type.includes(type)))return true;
 return [schema.anyOf,schema.oneOf].some(variants=>Array.isArray(variants)&&variants.some(variant=>hasType(variant,type)));
}

function pointerSegment(value:string):string|undefined{
 if(/~(?![01])/u.test(value))return undefined;
 return value.replaceAll("~1","/").replaceAll("~0","~");
}
function resolveSchema(document:SchemaDocument,value:unknown):Schema|undefined{
 let current=value;
 const visited=new Set<string>();
 for(let depth=0;depth<16;depth++){
  if(!object(current))return undefined;
  if(typeof current.$ref!=="string")return current;
  const reference=current.$ref;
  if(!reference.startsWith("#/")||visited.has(reference))return undefined;
  visited.add(reference);
  let pointed:unknown=document.schema;
  for(const encoded of reference.slice(2).split("/")){
   const segment=pointerSegment(encoded);
   if(segment===undefined||!object(pointed)||!(segment in pointed))return undefined;
   pointed=pointed[segment];
  }
  current=pointed;
 }
 return undefined;
}
/** Proves that this schema node accepts a primitive type, following only local refs and type combinators. */
export function schemaAcceptsType(document:SchemaDocument,schema:unknown,type:string):boolean{
 const visited=new Set<Schema>();
 const accepts=(value:unknown,depth:number):boolean=>{
  if(depth>=16)return false;
  const resolved=resolveSchema(document,value);
  if(!resolved||visited.has(resolved))return false;
  visited.add(resolved);
  if(resolved.type===type||(Array.isArray(resolved.type)&&resolved.type.includes(type)))return true;
  for(const key of ["anyOf","oneOf"] as const){
   const variants=resolved[key];
   if(Array.isArray(variants)&&variants.some(variant=>accepts(variant,depth+1)))return true;
  }
  if(Array.isArray(resolved.allOf)&&resolved.allOf.length>0&&resolved.allOf.every(variant=>accepts(variant,depth+1)))return true;
  return false;
 };
 return accepts(schema,0);
}
function resolvedVariants(document:SchemaDocument,schema:unknown):Schema[]{
 const resolved=resolveSchema(document,schema);
 if(!resolved)return [];
 const variants=[resolved.oneOf,resolved.anyOf].find(Array.isArray);
 if(!variants)return [resolved];
 return variants.map(variant=>resolveSchema(document,variant)).filter((variant):variant is Schema=>variant!==undefined);
}
function discriminatorVariant(document:SchemaDocument,schema:unknown,key:string,value:string){
 return resolvedVariants(document,schema).find(variant=>{
  const discriminator=properties(variant)?.[key];
  return object(discriminator)&&Array.isArray(discriminator.enum)&&discriminator.enum.includes(value);
 });
}
function requestBranch(document:SchemaDocument,method:string){return discriminatorVariant(document,document.schema,"method",method)}
function branchParams(document:SchemaDocument,branch:Schema){return resolveSchema(document,properties(branch)?.params)}
function supportsProperties(schema:unknown,names:string[]){const values=properties(schema);return values!==undefined&&names.every(name=>name in values)}
function loginRequestVariant(document:SchemaDocument,schema:unknown){return discriminatorVariant(document,schema,"type","chatgptDeviceCode")}

export function validateDeviceAuthSchemas(input:unknown[]){
 const documents=normalize(input);
 const clientRequest=documentWithTitle(documents,"ClientRequest");
 if(!clientRequest)throw new Error("device_auth_schema_missing_initialize_contract");

 const initializeBranch=requestBranch(clientRequest,"initialize");
 const initialize=initializeBranch&&branchParams(clientRequest,initializeBranch);
 const clientInfoReference=properties(initialize)?.clientInfo;
 const clientInfo=resolveSchema(clientRequest,clientInfoReference);
 const clientInfoProperties=properties(clientInfo);
 if(!initialize||!supportsProperties(initialize,["clientInfo"])||!required(initialize,"clientInfo")||!clientInfoProperties||
    !required(clientInfo,"name")||!required(clientInfo,"version")||!hasType(clientInfoProperties.name,"string")||
    !hasType(clientInfoProperties.version,"string")||("title" in clientInfoProperties&&!hasType(clientInfoProperties.title,"string")))
  throw new Error("device_auth_schema_missing_initialize_contract");

 const accountReadBranch=requestBranch(clientRequest,"account/read");
 const accountRead=accountReadBranch&&branchParams(clientRequest,accountReadBranch);
 if(!accountRead||!supportsProperties(accountRead,["refreshToken"])||!hasType(properties(accountRead)?.refreshToken,"boolean"))
  throw new Error("device_auth_schema_missing_account_read_contract");

 const logoutBranch=requestBranch(clientRequest,"account/logout");
 if(!logoutBranch)throw new Error("device_auth_schema_missing_account_logout_contract");
 const logoutProperty=properties(logoutBranch)?.params;
 const logoutParams=resolveSchema(clientRequest,logoutProperty);
 if(logoutProperty===undefined||!logoutParams||!hasType(logoutParams,"null")||required(logoutBranch,"params"))throw new Error("device_auth_schema_missing_account_logout_contract");

 const loginBranch=requestBranch(clientRequest,"account/login/start");
 const loginBranchSchema=loginBranch&&branchParams(clientRequest,loginBranch);
 if(!loginBranchSchema||!loginRequestVariant(clientRequest,loginBranchSchema)||!required(loginRequestVariant(clientRequest,loginBranchSchema),"type"))
  throw new Error("device_auth_schema_missing_request_contract");
 const loginParams=documentWithTitle(documents,"LoginAccountParams");
 const requestVariant=loginParams&&loginRequestVariant(loginParams,loginParams.schema);
 if(!requestVariant||!required(requestVariant,"type"))throw new Error("device_auth_schema_missing_request_contract");

 const loginResponse=documentWithTitle(documents,"LoginAccountResponse");
 const responseVariant=loginResponse&&discriminatorVariant(loginResponse,loginResponse.schema,"type","chatgptDeviceCode");
 if(!responseVariant||!required(responseVariant,"type"))throw new Error("device_auth_schema_missing_response_contract");
 const responseProperties=properties(responseVariant);
 for(const field of ["loginId","verificationUrl","userCode"] as const){
  if(!responseProperties||!hasType(responseProperties[field],"string")||!required(responseVariant,field))throw new Error(`device_auth_schema_missing_${field}`);
 }
 return true;
}

/** Build-time guard for the narrow Codex 0.159.3 health-turn wire contract. */
export function validateCodexTestSchemas(input:unknown[]){
 const documents=normalize(input),client=documentWithTitle(documents,"ClientRequest"),notifications=documentWithTitle(documents,"ServerNotification");
 if(!client||!notifications)throw new Error("codex_test_schema_missing_routes");
 const routed=(document:SchemaDocument,method:string)=>{const branch=requestBranch(document,method),params=branch&&branchParams(document,branch);if(!params)throw new Error(`codex_test_schema_missing_route_${method}`);return params};
 const accepts=(document:SchemaDocument,schema:unknown,value:string,depth=0):boolean=>depth<4&&resolvedVariants(document,schema).some(variant=>{const resolved=resolveSchema(document,variant);return Boolean(resolved&&(Array.isArray(resolved.enum)&&resolved.enum.includes(value)||accepts(document,resolved,value,depth+1)))});
 const thread=routed(client,"thread/start"),threadProps=properties(thread);
 if(!threadProps||!supportsProperties(thread,["cwd","approvalPolicy","sandbox","ephemeral","model"])||!schemaAcceptsType(client,threadProps.cwd,"string")||!accepts(client,threadProps.approvalPolicy,"never")||!accepts(client,threadProps.sandbox,"read-only")||!accepts(client,threadProps.sandbox,"workspace-write")||!accepts(client,threadProps.sandbox,"danger-full-access")||!schemaAcceptsType(client,threadProps.ephemeral,"boolean")||required(thread,"model"))throw new Error("codex_test_schema_missing_thread_contract");
 const turn=routed(client,"turn/start"),turnProps=properties(turn),inputSchema=turnProps&&resolveSchema(client,turnProps.input),textInput=inputSchema&&inputSchema.items,textVariant=textInput&&discriminatorVariant(client,textInput,"type","text"),textProps=(textVariant&&properties(textVariant)) as Record<string,unknown>|undefined;
 if(!turnProps||!required(turn,"threadId")||!schemaAcceptsType(client,turnProps.threadId,"string")||!required(turn,"input")||!inputSchema||!schemaAcceptsType(client,inputSchema,"array")||!textVariant||!required(textVariant,"text")||!textProps||!schemaAcceptsType(client,textProps["text"],"string")||!schemaAcceptsType(client,turnProps.effort,"string"))throw new Error("codex_test_schema_missing_turn_contract");
 const modelList=routed(client,"model/list"),modelListProps=properties(modelList);
 if(!modelListProps||!schemaAcceptsType(client,modelListProps.includeHidden,"boolean")||!schemaAcceptsType(client,modelListProps.limit,"integer")||!schemaAcceptsType(client,modelListProps.cursor,"string"))throw new Error("codex_test_schema_missing_model_list_request");
 const modelResponse=documentWithTitle(documents,"ModelListResponse");if(!modelResponse)throw new Error("codex_test_schema_missing_model_list_response");const responseProps=properties(modelResponse.schema),data=responseProps&&resolveSchema(modelResponse,responseProps.data),model=data&&resolveSchema(modelResponse,data.items),modelProps=properties(model),efforts=modelProps&&resolveSchema(modelResponse,modelProps.supportedReasoningEfforts),effort=efforts&&resolveSchema(modelResponse,efforts.items),effortProps=properties(effort);
 if(!responseProps||!required(modelResponse.schema,"data")||!data||!schemaAcceptsType(modelResponse,data,"array")||!model||!modelProps||!["id","model","displayName","isDefault","defaultReasoningEffort","supportedReasoningEfforts"].every(field=>required(model,field))||!["id","model","displayName","defaultReasoningEffort"].every(field=>schemaAcceptsType(modelResponse,modelProps[field],"string"))||!schemaAcceptsType(modelResponse,modelProps.isDefault,"boolean")||!efforts||!schemaAcceptsType(modelResponse,efforts,"array")||!effort||!effortProps||!required(effort,"reasoningEffort")||!required(effort,"description")||!schemaAcceptsType(modelResponse,effortProps.reasoningEffort,"string")||!schemaAcceptsType(modelResponse,effortProps.description,"string")||!schemaAcceptsType(modelResponse,responseProps.nextCursor,"string"))throw new Error("codex_test_schema_missing_model_list_response");
 const interrupt=routed(client,"turn/interrupt"),interruptProps=properties(interrupt);if(!interruptProps||!required(interrupt,"threadId")||!required(interrupt,"turnId")||!schemaAcceptsType(client,interruptProps.threadId,"string")||!schemaAcceptsType(client,interruptProps.turnId,"string"))throw new Error("codex_test_schema_missing_interrupt_contract");
 const itemTypes=["agentMessage","commandExecution","fileChange","mcpToolCall"];
 for(const method of ["item/started","item/completed"]){const params=routed(notifications,method),props=properties(params),item=props&&props.item;if(!props||!required(params,"threadId")||!required(params,"turnId")||!required(params,"item")||!schemaAcceptsType(notifications,props.threadId,"string")||!schemaAcceptsType(notifications,props.turnId,"string")||itemTypes.some(type=>!discriminatorVariant(notifications,item,"type",type)))throw new Error("codex_test_schema_missing_item_notification");const agent=discriminatorVariant(notifications,item,"type","agentMessage"),agentProps=(agent&&properties(agent)) as Record<string,unknown>|undefined;if(method==="item/completed"&&(!agent||!agentProps||!required(agent,"text")||!schemaAcceptsType(notifications,agentProps["text"],"string")))throw new Error("codex_test_schema_missing_agent_text")}
 const completed=routed(notifications,"turn/completed"),completedProps=properties(completed),completedTurn=completedProps&&resolveSchema(notifications,completedProps.turn),completedTurnProps=properties(completedTurn);if(!completedProps||!required(completed,"threadId")||!required(completed,"turn")||!schemaAcceptsType(notifications,completedProps.threadId,"string")||!completedTurn||!completedTurnProps||!required(completedTurn,"id")||!required(completedTurn,"status")||!schemaAcceptsType(notifications,completedTurnProps.id,"string"))throw new Error("codex_test_schema_missing_completion_contract");
 return true;
}

export function validateCodexResourceSchemas(documents:SchemaDocument[]){
 const client=documentWithTitle(documents,"ClientRequest"),server=documentWithTitle(documents,"ServerRequest");
 const legacyReply=documentWithTitle(documents,"DynamicToolCallResponse");
 const reply=legacyReply??documents.find(document=>document.filename==="DynamicToolCallResponse.json"&&
  object(document.schema)&&document.schema.title==="DynamicToolCallResult");
 if(!client||!server||!reply)throw new Error("codex_resource_schema_missing_protocol");
 const route=(document:SchemaDocument,method:string)=>{
  const branch=requestBranch(document,method);
  return branch&&branchParams(document,branch);
 };
 const thread=route(client,"thread/start"),threadProps=thread&&properties(thread);
 const tools=threadProps&&resolvedVariants(client,threadProps.dynamicTools).map(variant=>resolveSchema(client,variant))
   .find(variant=>variant&&hasType(variant,"array"));
 const functionSpec=tools&&discriminatorVariant(client,tools.items,"type","function");
 if(!functionSpec||!supportsProperties(functionSpec,["name","description","inputSchema"]))
  throw new Error("codex_resource_schema_missing_dynamic_tool");
 const roots=route(client,"skills/extraRoots/set");
 const turn=route(client,"turn/start"),turnProps=turn&&properties(turn),
  inputs=turnProps&&resolveSchema(client,turnProps.input),skill=inputs&&discriminatorVariant(client,inputs.items,"type","skill");
 if(!roots||!supportsProperties(roots,["extraRoots"])||!skill||!supportsProperties(skill,["name","path"]))
  throw new Error("codex_resource_schema_missing_skill_contract");
 // The exported result union keeps the content-items reply under its typed anyOf.
 const replySchema=legacyReply?reply.schema:object(reply.schema)&&Array.isArray(reply.schema.anyOf)
  ?reply.schema.anyOf.map(variant=>resolveSchema(reply,variant)).find(variant=>required(variant,"contentItems"))
  :undefined;
 const call=route(server,"item/tool/call"),response=properties(replySchema),
   content=response&&resolveSchema(reply,response.contentItems),text=content&&discriminatorVariant(reply,content.items,"type","inputText");
 if(!call||!supportsProperties(call,["threadId","turnId","callId","namespace","tool","arguments"])||
    !response||!required(replySchema,"contentItems")||!required(replySchema,"success")||!hasType(response.success,"boolean")||
    !content||!hasType(content,"array")||!text||!required(text,"text")||!hasType(properties(text)?.text,"string"))
  throw new Error("codex_resource_schema_missing_call_contract");
 return true;
}

export function validateCodexPlanningSchemas(documents:SchemaDocument[]){
 const notifications=documentWithTitle(documents,"ServerNotification");
 const branch=notifications&&requestBranch(notifications,"turn/plan/updated");
 const params=notifications&&branch&&branchParams(notifications,branch);
 const props=properties(params);
 const list=notifications&&resolveSchema(notifications,props?.plan);
 const step=notifications&&list&&resolveSchema(notifications,list.items);
 const fields=properties(step);
 const status=notifications&&resolveSchema(notifications,fields?.status);
 if(!notifications||!params||!props||!list||!step||!fields||!status||
  !["threadId","turnId","plan"].every(field=>required(params,field))||
  !schemaAcceptsType(notifications,props.threadId,"string")||!schemaAcceptsType(notifications,props.turnId,"string")||
  !hasType(list,"array")||!required(step,"step")||!hasType(fields.step,"string")||!required(step,"status")||
  !Array.isArray(status.enum)||!["pending","inProgress","completed"].every(value=>(status.enum as unknown[]).includes(value)))
  throw new Error("codex_planning_schema_incompatible");
 return true;
}

async function generateAndValidate(command:string){
 const directory=await mkdtemp(join(tmpdir(),"codex-app-server-schema-"));
 try{
  await execute(command,["app-server","generate-json-schema","--experimental","--out",directory],{maxBuffer:4*1024*1024,timeout:30_000});
  const files=await readdir(directory,{recursive:true});
  const jsonFiles=files.filter(file=>file.endsWith(".json"));
  if(jsonFiles.length===0)throw new Error("device_auth_schema_not_generated");
  const documents=await Promise.all(jsonFiles.map(async filename=>({filename,schema:JSON.parse(await readFile(join(directory,filename),"utf8")) as unknown})));
  validateDeviceAuthSchemas(documents);
  validateCodexTestSchemas(documents);
  validateCodexResourceSchemas(documents);
  validateCodexPlanningSchemas(documents);
 }finally{await rm(directory,{recursive:true,force:true})}
}

if(process.argv[1]===new URL(import.meta.url).pathname)await generateAndValidate(process.argv[2]??"codex");
