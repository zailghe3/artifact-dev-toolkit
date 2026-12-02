import { MAX_FILE_BYTES, type AttachmentSelection, type FileCommand, type FileReservation, type FileSelection, type FileVersion } from "../adt-runtime/src/file-contract.ts";

export async function fileRequest<T>(query: string, command?: FileCommand, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/files" + query, { cache: "no-store", signal, ...(command ? {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command),
  } : {}) });
  const value = await response.json() as { error?: unknown };
  if (!response.ok) throw new Error(typeof value?.error === "string" ? value.error : "The file request failed.");
  return value as unknown as T;
}
export function fileHref({ id, versionId }: FileSelection, preview = false) {
  return `/api/files/${id}/${versionId}${preview ? "?preview=1" : ""}`;
}
export function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

export async function uploadLibraryFile(file: File, requestId: string, source: "conversation" | "library",
  progress: (value: number) => void, fileId?: string, reserved?: (selection: FileReservation) => void): Promise<FileVersion> {
  if (file.size > MAX_FILE_BYTES) throw new Error("Files must be 25 MiB or smaller.");
  // Web Crypto hashes the browser's File. The Worker and Runtime never buffer the request body.
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  const reservation = await fileRequest<FileReservation>("", { action: "reserve", upload: { requestId, fileId,
    filename: file.name, size: file.size, sha256, source } });
  reserved?.(reservation);
  return new Promise((resolve, reject) => {
    const upload = new XMLHttpRequest();
    upload.open("PUT", fileHref(reservation));
    upload.responseType = "json";
    upload.timeout = 125_000;
    upload.setRequestHeader("content-type", "application/octet-stream");
    upload.setRequestHeader("x-adt-file-sha256", sha256);
    upload.upload.onprogress = event => progress(event.lengthComputable ? Math.round(100 * event.loaded / event.total) : 0);
    upload.onload = () => upload.status === 200 && upload.response?.id ? resolve(upload.response as FileVersion) :
      reject(new Error(upload.response?.error ?? "The upload was not confirmed. Retry this file."));
    upload.onerror = upload.ontimeout = () => reject(new Error("The upload was not confirmed. Retry this file."));
    upload.send(file);
  });
}

export type SelectedFile = AttachmentSelection & { filename: string; size: number; mediaType: string; image: boolean; extracted?: boolean; historical?: boolean };
export function selectVersion(version: FileVersion): SelectedFile {
  return { id: version.fileId, versionId: version.id, filename: version.filename, size: version.size, mediaType: version.mediaType,
    image: version.image, extracted: version.hasText };
}
