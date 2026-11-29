import { requireRepositoryAccess } from "@/lib/auth";
import { PageHeader } from "@/components/Ui";
import { AdvisorImprovements } from "@/components/AdvisorImprovements";

export default async function ImprovementsPage({ searchParams }: { searchParams: Promise<{ proposal?: string }> }) {
  await requireRepositoryAccess("/advisor/improvements");
  const { proposal } = await searchParams;
  return <>
    <PageHeader title="Improvements" description="Review proposals, implementation Runs and verification evidence." />
    <AdvisorImprovements initial={proposal} />
  </>;
}
