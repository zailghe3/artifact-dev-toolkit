import { notFound } from "next/navigation";
import { SkillPackageEditor } from "@/components/SkillPackageEditor";
import { PageHeader, Panel } from "@/components/Ui";
import { requireRepositoryAccess } from "@/lib/auth";
import { SkillError } from "@/lib/skill-package";
import { createSkillRepository } from "@/lib/skill-repository";

export default async function SkillPage({ params }: { params: Promise<{ skillId: string }> }) {
  const { skillId } = await params;
  const { access } = await requireRepositoryAccess(`/artifacts/skills/${encodeURIComponent(skillId)}`);
  let skill;
  try { skill = await createSkillRepository(access).read(skillId); }
  catch (error) {
    if (error instanceof SkillError && error.code === "skill_missing") notFound();
    return <Panel><p role="alert">The Skill package is invalid or unavailable.</p></Panel>;
  }
  return <div className="grid max-w-4xl gap-4"><PageHeader title={skill.id} description={skill.metadata.description} meta="Skill" />
    {skill.metadata.compatibility && <Panel><strong>Compatibility</strong><p>{skill.metadata.compatibility}</p></Panel>}
    <SkillPackageEditor initial={{ id: skill.id, revision: skill.revision, files: skill.files.map(({ path, bytes, executable }) => ({
      path, executable, contents: Buffer.from(bytes).toString("base64"),
    })) }} />
  </div>;
}
