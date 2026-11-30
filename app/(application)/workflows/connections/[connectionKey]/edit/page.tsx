import {PageHeader} from "@/components/Ui";import {ProviderConnectionEditor} from "@/components/ProviderConnectionEditor";import {getWorkflowProviderConnectionStore} from "@/lib/workflow-services";import {requireRepositoryAccess} from "@/lib/auth";import {getProviderConnectionType} from "@/lib/provider-connection-types";import {notFound} from "next/navigation";
const workIqFeedback:Record<string,string>={
 connected:"The Microsoft account is connected.",
 "consent-denied":"Microsoft consent was denied.",
 "connection-changed":"The connection changed while authorization was in progress.",
 "client-rejected":"Microsoft rejected the client credential.",
 "grant-rejected":"Microsoft rejected the authorization grant.",
 "consent-required":"Microsoft requires additional consent.",
 expired:"The authorization session expired or could not be verified.",
 "storage-unavailable":"ADT could not complete the credential storage operation.",
 "timed-out":"The authentication request timed out.",
 "rate-limited":"Microsoft rate limited the authentication request.",
 "response-invalid":"ADT could not verify the Microsoft authentication response.",
 "access-denied":"The authentication request was denied.",
 "upstream-unavailable":"ADT could not reach the authentication service.",
 failed:"Work IQ authorization could not be completed.",
};
export default async function Page({params,searchParams}:{params:Promise<{connectionKey:string}>;searchParams:Promise<{workIq?:string|string[]}>}){const {access}=await requireRepositoryAccess("/workflows/connections"),connection=await(await getWorkflowProviderConnectionStore(access)).getSafeDescriptor((await params).connectionKey),type=connection&&getProviderConnectionType(connection.adapter);if(!connection||!type||connection.management!=="git"||!connection.repositoryRevision)notFound();const {workIq}=await searchParams;
 const notice=type.id==="work-iq-rest"&&typeof workIq==="string"&&Object.hasOwn(workIqFeedback,workIq)?workIqFeedback[workIq]:undefined;
 return <div className="max-w-4xl"><PageHeader title={`Edit ${connection.name}`} description="Update provider configuration and manage its credential."/>{notice&&<p role="status" className="mb-4 rounded border p-3">{notice}</p>}<ProviderConnectionEditor initial={{key:connection.key,name:connection.name,model:connection.defaultModel,runtime:type.id,repositoryRevision:connection.repositoryRevision,configured:connection.configured,connected:connection.enabled,credentialSource:connection.credentialSource,providerConfiguration:connection.providerConfiguration}}/></div>}
