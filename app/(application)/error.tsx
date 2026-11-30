"use client";

import { useContext } from "react";
import { AuthorizedApplicationContext } from "@/components/ApplicationShell";
import { buttonStyles, PageHeader, Panel } from "@/components/Ui";

export default function ApplicationPageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const authorized = useContext(AuthorizedApplicationContext);
  const reference = authorized && /^[0-9]{1,20}$/.test(error.digest ?? "") ? error.digest : undefined;
  return (
    <Panel className="max-w-2xl">
      <PageHeader title="This page could not be loaded." description="Try again or open another page from the sidebar." />
      {reference && <p className="mb-3 text-sm">Incident reference <code>{reference}</code></p>}
      <button type="button" onClick={reset} className={buttonStyles.secondary}>Try again</button>
    </Panel>
  );
}
