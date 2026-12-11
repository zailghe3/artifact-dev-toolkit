import type { LookupAddress, LookupAllOptions, LookupOneOptions } from "node:dns";

export function createPinnedLookup(hostname:string,addresses:LookupAddress[]){
 return (requested:string,options:LookupOneOptions|LookupAllOptions,callback:(error:NodeJS.ErrnoException|null,address:string|LookupAddress[],family?:number)=>void)=>{
  if(requested!==hostname)return callback(Object.assign(new Error("destination_changed"),{code:"EPERM"}),"",0);
  const family=typeof options==="object"&&typeof options.family==="number"?options.family:0,eligible=family?addresses.filter(item=>item.family===family):addresses;
  if(!eligible.length)return callback(Object.assign(new Error("address_family_unavailable"),{code:"ENOTFOUND"}),"",0);
  if(typeof options==="object"&&options.all)return callback(null,eligible);
  callback(null,eligible[0].address,eligible[0].family);
 };
}
