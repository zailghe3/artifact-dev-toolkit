"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { apiRequest } from "@/lib/api-request";
import type { SkillSummary } from "@/lib/skill-repository";
import type { Artifact } from "@/lib/artifacts";
import { searchArtifacts } from "@/lib/search";
import { ArtifactDeleteButton } from "@/components/ArtifactDeleteButton";
import { CopyButton } from "@/components/CopyButton";
import { reconcileTombstones, tombstonesAfterResult, visibleArtifacts, type DeletionResult } from "@/lib/deletion-ui";
import { EmptyState, EntityActions, EntityCard } from "@/components/Ui";

export function catalogueCopyText(artifact: Pick<Artifact, "body">) { return artifact.body; }

export function ArtifactSearch({ artifacts, loadSkills = false }: { artifacts: Artifact[]; loadSkills?: boolean }) {
  const [query, setQuery] = useState("");
  const [skillCatalogue, setSkillCatalogue] = useState<{ skills: SkillSummary[]; invalid: number } | null>();
  useEffect(() => {
    if (!loadSkills) return;
    const controller = new AbortController();
    apiRequest<{ skills: SkillSummary[]; invalid: number }>("/api/skills", { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setSkillCatalogue(result); })
      .catch(() => { if (!controller.signal.aborted) setSkillCatalogue(null); });
    return () => controller.abort();
  }, [loadSkills, artifacts]);
  const skills = skillCatalogue?.skills ?? [];
  const router = useRouter();
  const [previousArtifacts, setPreviousArtifacts] = useState(artifacts);
  const [tombstones, setTombstones] = useState<Set<string>>(() => new Set());
  const [operationResult, setOperationResult] = useState<DeletionResult>();
  const currentArtifacts = useMemo(() => visibleArtifacts(artifacts, tombstones), [artifacts, tombstones]);
  const results = useMemo(() => searchArtifacts(currentArtifacts, query), [currentArtifacts, query]);
  const terms = query.toLowerCase().trim().split(/\s+/);
  const skillResults = skills.filter(skill => terms.every(term => `${skill.id} ${skill.description}`.toLowerCase().includes(term)));
  const found = results.length + skillResults.length;
  if (previousArtifacts !== artifacts) { setPreviousArtifacts(artifacts); setTombstones((current) => reconcileTombstones(artifacts, current)); }
  function handleDeletion(result: DeletionResult) { setOperationResult(result); setTombstones((current) => tombstonesAfterResult(current, result)); if (result.kind === "deleted") router.refresh(); }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full max-w-xl">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input type="search" aria-label="Search artifacts" value={query} onChange={event => setQuery(event.target.value)}
            placeholder="Search artifacts" className="adt-field pl-9" />
        </div>
        <p role="status" className="text-sm text-muted-foreground">{found} {found === 1 ? "artifact" : "artifacts"} found</p>
      </div>
      {skillCatalogue === null && <p role="status" className="text-sm text-muted-foreground">Skill catalogue unavailable.</p>}
      {!!skillCatalogue?.invalid && <p role="status" className="text-sm text-muted-foreground">{skillCatalogue.invalid} invalid Skill packages omitted.</p>}
      {(currentArtifacts.length > 0 || skills.length > 0) && found === 0 && <EmptyState title="No matching artifacts">Try a different search term.</EmptyState>}
      {currentArtifacts.length === 0 && !skills.length ? <EmptyState title="No artifacts yet">Create an artifact or import a Skill package.</EmptyState> : null}
      {operationResult ? <p className="rounded-xl bg-emerald-50 p-4 text-emerald-950">Deleted <strong>{operationResult.artifactId}</strong>. <a className="underline" href={operationResult.commitUrl} target="_blank" rel="noreferrer">View commit</a></p> : null}
      <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
        {skillResults.map(skill => <EntityCard key={`skill-${skill.id}`} href={`/artifacts/skills/${skill.id}`} label={`Open Skill ${skill.id}`}>
          <h2 className="text-base font-semibold text-foreground">{skill.id}</h2>
          <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{skill.description}</p>
          <span className="mt-4 inline-block rounded-md bg-accent px-2 py-0.5 text-xs font-medium text-accent-foreground">Skill</span>
        </EntityCard>)}
        {results.map((artifact) => (
          <EntityCard key={artifact.id} href={`/artifacts/${artifact.id}`} label={`Open artifact ${artifact.title}`} actions={<EntityActions danger={<ArtifactDeleteButton artifact={artifact} onResult={handleDeletion} onStart={() => setOperationResult(undefined)} />}><CopyButton text={catalogueCopyText(artifact)} compact label={`${artifact.title} body`} /></EntityActions>}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-foreground group-hover:text-primary">{artifact.title}</h2>
                <p className="mt-1 line-clamp-2 text-sm leading-6 text-muted-foreground">{artifact.description || artifact.excerpt}</p>
              </div>

            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <span className="rounded-md bg-accent px-2 py-0.5 text-xs font-medium text-accent-foreground">{artifact.type}</span>
              {artifact.tags.map((tag) => (
                <span key={tag} className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">#{tag}</span>
              ))}
            </div>
          </EntityCard>
        ))}
      </div>
    </div>
  );
}
