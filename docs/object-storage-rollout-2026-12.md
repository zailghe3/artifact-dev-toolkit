# December 2026 Files/object-storage rollout record

**Status:** Historical rollout record; not current operating guidance.

The first Files rollout used the Runtime migration path that introduced the original file schema and subsequent recovery/context upgrade. Runtime release revision 31 applied `0021_files.sql` and `0022_file_recovery_and_context.sql` during that transition.

During mixed-version rollout, the Worker could temporarily report Files as unavailable while the compatible Runtime image and schema were being established.

Current object-storage deployment, validation, and recovery are documented in [ADT object storage operations](object-storage.md). Current Runtime migration/release identity is authoritative in migrations, `adt-runtime/release.json`, and delivery workflows rather than this historical record.
