import {readFile} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {pathToFileURL} from "node:url";
import {releaseBaseline} from "./release-baseline.mjs";
import {isRuntimeImagePath} from "../lib/deployment-component-impact.js";

const keys=["protocolVersion","releaseRevision"],integer=value=>Number.isInteger(value)&&value>=1&&value<=1_000_000;
export function parseRelease(text){let value;try{value=JSON.parse(text)}catch{throw new Error("malformed release manifest")}if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).length!==keys.length||Object.keys(value).some(key=>!keys.includes(key))||!integer(value.protocolVersion)||!integer(value.releaseRevision))throw new Error("malformed release manifest");return value}
export const isRuntimeInput=path=>isRuntimeImagePath(path)&&!/(^|\/)test(s)?\//.test(path)&&!/(^|\/)fixtures?\//.test(path);
export function validateRuntimeRevision({base,current,changedPaths}){if(current.releaseRevision<base.releaseRevision)throw new Error("releaseRevision must not decrease");if(current.protocolVersion!==base.protocolVersion&&!changedPaths.some(path=>/^adt-runtime\/test\//.test(path)))throw new Error("protocolVersion changes require Runtime protocol tests");if(changedPaths.some(isRuntimeInput)&&current.releaseRevision<=base.releaseRevision)throw new Error("Runtime image inputs changed without a releaseRevision increase");return true}
export async function main(baseRef=process.argv[2]){const current=parseRelease(await readFile("adt-runtime/release.json","utf8"));if(!baseRef)throw new Error("usage: validate-runtime-revision.mjs <base-ref>");const {commit,manifest}=releaseBaseline(baseRef,"adt-runtime/release.json");if(manifest===null){console.log("Base has no Runtime release manifest; canonical initial revision is valid.");return}const changedPaths=execFileSync("git",["diff","--name-only",`${commit}...HEAD`],{encoding:"utf8"}).trim().split("\n").filter(Boolean);validateRuntimeRevision({base:parseRelease(manifest),current,changedPaths});console.log(`Runtime release revision ${current.releaseRevision} is valid for ${changedPaths.filter(isRuntimeInput).length} image input change(s).`)}
if(import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error.message);process.exitCode=1});
