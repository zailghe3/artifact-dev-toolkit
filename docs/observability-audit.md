# ADT failure propagation audit

The baseline is main at 1f563acf492066e85cd09812ad47a5205a9cde73. The scan covered 524 first-party application, Runtime, Runner, script and workflow files. It identified 5,317 candidate sites in 2,581 file, function and operation groups.

- The findings inventory traces the 33 reported error-collapse cases. Six are corrected at the identified boundary. The other 27 have partial corrections, with the remaining gaps and relevant tests recorded in each row. [Findings inventory](observability-audit.csv)
- The site inventory records baseline coordinates and related finding IDs. The scan flagged six sites as intentionally generic for security and 19 as best-effort cleanup. The other 5,292 sites retain a provisional classification that requires source and caller review. [Baseline site inventory](observability-sites.csv)

## Representative changes

| Earlier response | Current evidence |
| --- | --- |
| The Workflow API returned Runtime unavailable for transport failures. | A DNS lookup failure returns a distinct cause and HTTP 502. A request deadline returns HTTP 504. Both include a request reference and retain unknown dispatch when no service evidence arrived. |
| Workflow history could show the same recovery failure after separate scheduler faults. | Recovery records the latest cause and retains the first cause when it differs. The run page displays both observations. |
| MCP management showed a generic save or discovery failure. | The editor and action controls display the API’s safe feedback. A lost response prompts the user to check the catalogue before repeating a mutation. |
| Runner storage could report zero backups after enumeration failed. | The storage API reports that inventory is unavailable. The UI labels any previous observation and requires a current query before storage actions. |
| Runner job reporting used an internal failure when terminal persistence failed. | An operator can see that Codex completed and that the Runner failed to persist that result. This observation is available from the live Runner and correlated job logs. |

## Rollout

Use the standard release procedure after review. Management diagnostics add optional information to the existing protocol. Deploy Runtime release 29 and Runner release 23 through the normal component release channels to make the new service evidence available. Runner clients request the expanded error and job diagnostics explicitly. Previous Runner responses remain supported. Scheduler observations use the existing lease-fenced Workflow diagnostics field. The release requires no database migration.

The largest remaining areas are semantic review of the baseline site inventory, full cancellation and publication evidence in the durable driver, Repository Manager mutation diagnostics, provider and credential compensation, and persisted indexing and Runner failure evidence. The findings inventory gives the scope of each remaining case.
