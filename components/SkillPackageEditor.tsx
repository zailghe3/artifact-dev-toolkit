"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { importSkillArchive, MAX_SKILL_ARCHIVE_BYTES } from "@/lib/skill-archive";
import { MAX_SKILL_FILES, MAX_SKILL_FILE_BYTES, MAX_SKILL_PACKAGE_BYTES, SKILL_ENTRY, skillFileKind, validateSkillPackage, type SkillPackageFile } from "@/lib/skill-package";
import { Panel, buttonStyles } from "@/components/Ui";
import { ApiRequestError, apiErrorMessage } from "@/lib/api-request";
import { conversationRequest } from "@/lib/conversation-client";

type BrowserFile = { path: string; contents: string; executable?: boolean };
type Initial = { id: string; revision: string; files: BrowserFile[] };
const defaultFile = "---\nname: my-skill\ndescription: Describe when to use this Skill.\n---\n\n# Instructions\n\nDescribe the steps here.\n";
const decode = (encoded: string) => Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0));
function encode(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}
const text = (value: string) => encode(new TextEncoder().encode(value));
const browserFile = (file: SkillPackageFile) => ({ path: file.path, contents: encode(file.bytes), executable: file.executable });

export function SkillPackageEditor({ initial }: { initial?: Initial }) {
  const [id, setId] = useState(initial?.id ?? "my-skill");
  const [revision, setRevision] = useState(initial?.revision ?? null);
  const [files, setFiles] = useState<BrowserFile[]>(initial?.files ?? [{ path: SKILL_ENTRY, contents: text(defaultFile) }]);
  const [active, setActive] = useState(SKILL_ENTRY);
  const [newPath, setNewPath] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const router = useRouter();
  const resource = files.find(file => file.path === active);
  const isText = resource && skillFileKind(resource.path) === "text";

  function replaceFile(file: BrowserFile) {
    setFiles(current => [...current.filter(item => item.path !== file.path),
      { ...file, executable: file.executable ?? current.find(item => item.path === file.path)?.executable }]);
    setActive(file.path);
  }

  function updateId(next: string) {
    setId(next);
    const manifest = files.find(file => file.path === SKILL_ENTRY);
    if (!manifest) return;
    const current = new TextDecoder().decode(decode(manifest.contents));
    const opening = `---\nname: ${id}\n`;
    if (current.startsWith(opening)) setFiles(existing => existing.map(file => file.path === SKILL_ENTRY ?
      { ...file, contents: text(`---\nname: ${next}\n${current.slice(opening.length)}`) } : file));
  }

  async function upload(file: File, path: string) {
    try {
      skillFileKind(path);
      if (file.size > MAX_SKILL_FILE_BYTES || !files.some(item => item.path === path) && files.length >= MAX_SKILL_FILES)
        throw new Error();
      replaceFile({ path, contents: encode(new Uint8Array(await file.arrayBuffer())) });
      setNewPath("");
      setMessage("");
    } catch { setMessage("Choose a supported resource path and a file within the size limit."); }
  }

  function loadPackage(skill: ReturnType<typeof importSkillArchive>) {
    if (initial && skill.id !== initial.id) throw new Error();
    setId(skill.id);
    setFiles(skill.files.map(browserFile));
    setActive(SKILL_ENTRY);
    setMessage(`Loaded ${skill.files.length} files. Save to publish this package.`);
  }

  async function importTar(file: File) {
    try {
      if (file.size > MAX_SKILL_ARCHIVE_BYTES) throw new Error();
      loadPackage(importSkillArchive(new Uint8Array(await file.arrayBuffer())));
    } catch { setMessage("Choose a valid uncompressed ustar archive with one Skill directory."); }
  }

  async function importDirectory(entries: File[]) {
    try {
      if (!entries.length || entries.length > MAX_SKILL_FILES || entries.reduce((size, file) => size + file.size, 0) > MAX_SKILL_PACKAGE_BYTES) throw new Error();
      const folder = entries[0].webkitRelativePath.split("/")[0];
      const resources = await Promise.all(entries.map(async entry => {
        if (!entry.webkitRelativePath.startsWith(`${folder}/`) || entry.size > MAX_SKILL_FILE_BYTES) throw new Error();
        const path = entry.webkitRelativePath.slice(folder.length + 1);
        return { path, bytes: new Uint8Array(await entry.arrayBuffer()), executable: files.find(file => file.path === path)?.executable };
      }));
      loadPackage(validateSkillPackage(folder, resources));
    } catch { setMessage("Choose a valid Skill directory containing SKILL.md, with no unsupported or oversized files."); }
  }

  async function save(remove = false) {
    if (!remove) {
      try { validateSkillPackage(id, files.map(file => ({ path: file.path, bytes: decode(file.contents), executable: file.executable }))); }
      catch { setMessage("Check the Skill ID, required SKILL.md metadata, and package paths and limits."); return; }
    }
    setBusy(true);
    setMessage("");
    try {
      const result = await conversationRequest<{ revision: string | null }>(`/api/skills/${encodeURIComponent(id)}`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision,
          files: remove ? null : files }),
      });
      setRevision(result.revision);
      if (remove) router.push("/");
      else if (!initial) router.replace(`/artifacts/skills/${id}`);
      else { setMessage("Skill package saved."); router.refresh(); }
    } catch (error) {
      setMessage(apiErrorMessage(error, "Could not save the Skill."));
      if (error instanceof ApiRequestError && (error.code === "skill_mutation_uncertain" || error.outcome === "unconfirmed")) setRefreshRequired(true);
    } finally { setBusy(false); setConfirm(false); }
  }

  return <Panel className="grid gap-5">
    <fieldset disabled={busy || refreshRequired} className="grid gap-5">
      <label>Skill ID<input className="adt-field" value={id} readOnly={Boolean(initial)} maxLength={64} onChange={event => updateId(event.target.value.replace(/[^a-z0-9-]/g, ""))} /></label>
      {revision && <p className="break-all text-sm text-muted-foreground">Package revision {revision}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <label>Import Skill folder<input className="adt-field" type="file" {...{ webkitdirectory: "" }} onChange={event => {
          const entries = Array.from(event.target.files ?? []); event.target.value = ""; void importDirectory(entries);
        }} /></label>
        <label>Import Skill archive<input className="adt-field" type="file" accept=".tar" onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ""; if (file) void importTar(file);
        }} /></label>
      </div>
      <p className="text-sm text-muted-foreground">Git preserves the executable bit. Import a TAR archive to supply it, or set it on text resources below.</p>
      <label>Package resource<select value={active} className="adt-field" onChange={event => setActive(event.target.value)}>
        {[...files].sort((a, b) => a.path.localeCompare(b.path)).map(file => <option key={file.path}>{file.path}</option>)}
      </select></label>
      {resource && <>
        {isText ? <label>{resource.path}<textarea className="adt-field min-h-64 font-mono" value={new TextDecoder().decode(decode(resource.contents))} maxLength={MAX_SKILL_FILE_BYTES}
          onChange={event => replaceFile({ ...resource, contents: text(event.target.value) })} /></label> : <p>Binary resource · {decode(resource.contents).length} bytes</p>}
        {isText && active !== SKILL_ENTRY && <label className="flex items-center gap-2">
          <input type="checkbox" checked={resource.executable ?? false} onChange={event =>
            replaceFile({ ...resource, executable: event.target.checked })} /> Executable in Git
        </label>}
        <label>Replace {resource.path}<input type="file" className="adt-field" onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ""; if (file) void upload(file, resource.path);
        }} /></label>
        {active !== SKILL_ENTRY && <div><button type="button" className={buttonStyles.secondary} onClick={() => {
          setFiles(current => current.filter(file => file.path !== active)); setActive(SKILL_ENTRY);
        }}>Remove resource</button></div>}
      </>}
      <div className="grid items-end gap-3 sm:grid-cols-2">
        <label>New resource path<input className="adt-field" placeholder="references/example.md" value={newPath} onChange={event => setNewPath(event.target.value)} /></label>
        <label>Add resource file<input type="file" className="adt-field" onChange={event => {
          const file = event.target.files?.[0]; event.target.value = "";
          if (file) void upload(file, newPath || file.name);
        }} /></label>
      </div>
      {newPath && <div><button className={buttonStyles.subtle} type="button" onClick={() => {
        try {
          if (skillFileKind(newPath) !== "text" || files.length >= MAX_SKILL_FILES || files.some(file => file.path.toLowerCase() === newPath.toLowerCase())) throw new Error();
          replaceFile({ path: newPath, contents: "" }); setNewPath(""); setMessage("");
        } catch { setMessage("Choose a new path for a supported text file."); }
      }}>Create text resource</button></div>}
      <div className="flex flex-wrap gap-2">
        <button className={buttonStyles.primary} onClick={() => void save()} type="button">Save package</button>
        {revision && <>
          <a className={buttonStyles.secondary} href={`/api/skills/${id}?download=1&revision=${revision}`}>Export package</a>
          <button className={buttonStyles.secondary} type="button" onClick={() => setConfirm(!confirm)}>Delete Skill</button>
        </>}
        <Link href="/" className={buttonStyles.secondary}>Back to Artifacts</Link>
      </div>
      {confirm && <div role="alert" className="flex flex-wrap items-center gap-3"><p>Delete the complete package from the library?</p>
        <button className={buttonStyles.secondary} onClick={() => void save(true)} type="button">Confirm deletion</button>
      </div>}
    </fieldset>
    {message && <p role="status">{message}</p>}
    {refreshRequired && <button type="button" className={buttonStyles.secondary} onClick={() => initial ? window.location.reload() : router.push(`/artifacts/skills/${encodeURIComponent(id)}`)}>Check package</button>}
  </Panel>;
}
