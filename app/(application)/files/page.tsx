import { FileLibrary } from "@/components/FileLibrary";
import { PageHeader } from "@/components/Ui";
import { requireRepositoryAccess } from "@/lib/auth";

export default async function FilesPage({ searchParams }: { searchParams: Promise<{ file?: string }> }) {
  const { access } = await requireRepositoryAccess("/files");
  const { file } = await searchParams;
  return <><PageHeader title="Files" description="Upload, organise and reuse files in this repository." />
    <FileLibrary actorId={access.githubId} initialId={file} /></>;
}
