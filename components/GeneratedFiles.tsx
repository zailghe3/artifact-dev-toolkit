import type { GeneratedFile } from "../adt-runtime/src/file-contract";
import { fileHref, formatFileSize } from "@/lib/file-client";

export function GeneratedFiles({ files, collectionFailed }: { files?: GeneratedFile[]; collectionFailed?: boolean }) {
  if (!files?.length && !collectionFailed) return null;
  return <section className="my-3 space-y-1" aria-label="Generated deliverables">
    <h4 className="text-sm font-semibold">Deliverables</h4>
    {collectionFailed && <p role="status" className="text-sm">Codex completed its response. Some deliverables could not be registered. See the Run for delivery status.</p>}
    <ul className="grid gap-1">
      {files?.map(file => <li key={file.versionId} className="text-sm">
        <a className="break-all underline" href={fileHref(file)}>{file.filename}</a>
        <span className="text-muted-foreground"> · {formatFileSize(file.size)}</span>
      </li>)}
    </ul>
  </section>;
}
