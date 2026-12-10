import { SkillPackageEditor } from "@/components/SkillPackageEditor";
import { PageHeader } from "@/components/Ui";
import { requireRepositoryAccess } from "@/lib/auth";

export default async function NewSkill() {
  await requireRepositoryAccess("/artifacts/new/skill");
  return <div className="max-w-4xl"><PageHeader title="New Skill" description="Create an Agent Skill or import a complete package." /><SkillPackageEditor /></div>;
}
