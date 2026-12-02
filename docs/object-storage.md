# ADT object storage operations

Runtime uses a private, S3-compatible endpoint for original file bytes. PostgreSQL owns file IDs, versions, access, usage references, extracted text and operation state. The Worker authorises browser requests and relays signed transfers. Leave the Runtime S3 variables unset to run ADT without Files uploads or native image reads.

## Commission VersityGW v1.11.0

Use a trusted operator shell with access to the storage service's private endpoint and admin listener. The example commands assume the AWS CLI, the matching VersityGW CLI, and a root AWS CLI profile named `adt-storage-root`. Set up that profile securely for this session from the existing root Docker secrets. Keep the administrative credentials on the storage service or in the operator session. Turn off shell tracing. Use path-style S3 addressing for the operator and application CLI profiles.

```sh
aws configure set s3.addressing_style path --profile adt-storage-root
aws --profile adt-storage-root --region eu-west-2 \
  --endpoint-url http://adt-object-storage:7070 s3api create-bucket \
  --bucket adt-files --create-bucket-configuration LocationConstraint=eu-west-2
```

If the bucket already exists, verify ownership and inspect its policy before changing it. Choose a unique application access key, generate a strong secret, and keep both in an approved credential store. Set the following shell variables from that store and the existing root Docker secrets. Use the gateway's actual admin URL. When the service configures an admin path prefix, include it in the URL. With a loopback-only admin listener, run the CLI inside that service task.

```sh
ADMIN_ACCESS_KEY_ID="$root_access" ADMIN_SECRET_ACCESS_KEY="$root_secret" \
  ADMIN_REGION=eu-west-2 ADMIN_ENDPOINT_URL="$storage_admin_url" \
  versitygw admin create-user --access "$app_access" --secret "$app_secret" --role user
```

On a shared host, restrict access to the operator process while it runs because the VersityGW CLI accepts the new secret as an argument. The bucket stays root-owned. Its policy grants the plain `user` account only the operations ADT uses. Substitute the exact application access key for `APP_ACCESS_KEY_ID` in both principal entries. Retain any approved existing statements when updating an existing bucket.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": ["APP_ACCESS_KEY_ID"] },
      "Action": ["s3:ListBucket", "s3:ListBucketMultipartUploads"],
      "Resource": "arn:aws:s3:::adt-files"
    },
    {
      "Effect": "Allow",
      "Principal": { "AWS": ["APP_ACCESS_KEY_ID"] },
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      "Resource": ["arn:aws:s3:::adt-files/files/*", "arn:aws:s3:::adt-files/diagnostics/*"]
    }
  ]
}
```

```sh
aws --profile adt-storage-root --region eu-west-2 \
  --endpoint-url http://adt-object-storage:7070 s3api put-bucket-policy \
  --bucket adt-files --policy file://adt-files-policy.json
printf '%s' "$app_access" | docker secret create adt_runtime_s3_access_key_id -
printf '%s' "$app_secret" | docker secret create adt_runtime_s3_secret_access_key -
unset app_access app_secret root_access root_secret
```

`ListBucket` is required by S3 for `HeadBucket` and for distinguishing a missing key from a permission failure. `ListBucketMultipartUploads` allows recovery of orphaned multipart uploads by known immutable object key. The identity requires no bucket creation, deletion, policy mutation or user management authority.

## Runtime stack additions

Merge the following into the existing Runtime service and its top-level secret and network declarations. Keep the other networks and secrets already configured. Apply [the existing PostgreSQL deployment procedure](runtime-postgresql.md) for the Runtime upgrade. Release revision **31** applies the original `0021_files.sql` schema and the `0022_file_recovery_and_context.sql` upgrade automatically. The Worker may expose a temporary unavailable state for Files while the Runtime image is updating.

```yaml
services:
  adt-runtime:
    environment:
      ADT_RUNTIME_S3_ENDPOINT: http://adt-object-storage:7070
      ADT_RUNTIME_S3_REGION: eu-west-2
      ADT_RUNTIME_S3_BUCKET: adt-files
      ADT_RUNTIME_S3_PATH_STYLE: "true"
      ADT_RUNTIME_S3_ACCESS_KEY_ID_FILE: /run/secrets/adt_runtime_s3_access_key_id
      ADT_RUNTIME_S3_SECRET_ACCESS_KEY_FILE: /run/secrets/adt_runtime_s3_secret_access_key
      ADT_RUNTIME_S3_MAX_UPLOAD_BYTES: "26214400"
      ADT_RUNTIME_S3_CONNECTION_TIMEOUT_MS: "3000"
      ADT_RUNTIME_S3_OPERATION_TIMEOUT_MS: "30000"
    secrets:
      - source: adt_runtime_s3_access_key_id
        uid: "1000"
        gid: "1000"
        mode: 0400
      - source: adt_runtime_s3_secret_access_key
        uid: "1000"
        gid: "1000"
        mode: 0400
    networks:
      - adt-object-storage-overlay
secrets:
  adt_runtime_s3_access_key_id: { external: true }
  adt_runtime_s3_secret_access_key: { external: true }
networks:
  adt-object-storage-overlay: { external: true }
```

- For another compatible provider use its endpoint, region, bucket and addressing style. Credential settings accept direct values or the corresponding `_FILE` variables. Optional temporary credentials also accept `ADT_RUNTIME_S3_SESSION_TOKEN_FILE`.
- Runtime streams temporary transfer data through its local temp directory. Allow room for four concurrent files of the configured maximum size. The application verifies SHA-256 independently of ETags and uses multipart uploads above 5 MiB.
- File requests use the existing authenticated Worker-to-Runtime ingress. Ensure it forwards `/v1/files` and `/v1/file-content/*`, supports streaming request bodies up to 25 MiB, and allows a transfer window of up to 100 seconds. Runtime's inbound body deadline is 60 seconds. Publish no S3 or admin port on the public ingress.
- Enable validation and reconciliation for existing ADT operators using the Worker's `ADT_TOOL_OPERATORS` role list. Repository access is sufficient to run read-only readiness.

## Validate Swarm and NFS

1. Sign S3 requests as the application user from the private network. Check `HeadBucket` on `adt-files` and verify a denied write outside `files/` and `diagnostics/`. Verify denial for an operator-created control bucket and for an application `CreateBucket` request.
2. In **Diagnostics & maintenance → Object storage**, run **Check readiness**, then **Validate write, read and delete**. Readiness verifies authenticated bucket access. Validation writes an isolated temporary object, checks metadata and downloaded SHA-256, and deletes it.
3. In **Files**, upload a text document and a distinct disposable file larger than 5 MiB, then download both and compare their SHA-256 values with the originals. Attach the document to an authorised Conversation, complete a Run, and attach the same exact version to another Conversation. Check both Run details.
4. With an application CLI profile, use `s3api create-multipart-upload` on a disposable key under `diagnostics/`, confirm the upload appears in `list-multipart-uploads`, abort it, and confirm it disappears. Archive and permanently delete the disposable unreferenced library file.
5. Restart the gateway through the existing Swarm operation. Confirm the application identity, bucket policy, stored object metadata and bytes survived. Repeat download and checksum verification, diagnostics validation, and authorised reuse after restarting Runtime.
6. Confirm the three mounted paths are the intended NFS/ZFS exports and contain the expected data. Repeat the smoke test after a planned failover if the gateway can move nodes. The local and CI container integration tests use container-accessible filesystem directories.

## Recover and migrate

- In **Files → Version history**, an owner can recover or discard an expired, unpublished upload. Allow up to five minutes for an unconfirmed write before attempting recovery. A verified matching object is published. Missing or corrupt unpublished content marks the attempt failed and retires its key. Retry the original upload from its upload row, or upload a replacement. A retry uses a fresh S3 key and keeps the original reserved version ID. Publishing makes the version and its key immutable.
- A transient storage or access error leaves the version unconfirmed with another recovery time. Use **Reconcile file operations** in Diagnostics to check expired uploads, unused reservations older than 24 hours, and unfinished deletions. PostgreSQL leases fence recovery across Runtime replicas. The same bounded action aborts abandoned multipart uploads and removes retired attempt objects. Cleanup failures remain queued and visible in Diagnostics. Repeat reconciliation after storage has recovered to drain the queue.
- Correct endpoint or IAM failures before reconciling. If a referenced object is missing or corrupt, preserve its PostgreSQL version and restore the bytes and object metadata for the exact key from backup. Verify SHA-256 from the file version before resuming execution.
- Archived files remain downloadable by authorised repository users and available to admitted historical Runs. Restoring an archive re-enables ordinary selection. Permanent deletion requires explicit confirmation by the owning user. Admitted versions are protected for as long as their Runs are retained.
- Extraction revision 2 permits up to 128 KiB of text per version and preserves spreadsheet cells, presentation order and Word tables. Previously published versions keep their original extraction. Upload a replacement to use current extraction on newer Runs.
- For backup, quiesce file mutations and settle outstanding operations. Take a coordinated backup of PostgreSQL, Runtime keys, and object contents together with S3 metadata. With VersityGW POSIX backups, include sidecar metadata and IAM state. Restore them into an isolated environment and compare sample downloads, permissions and reference integrity before switching traffic.
- For a provider migration, quiesce writes and use a standard S3 copy tool that retains complete object keys and user metadata. Check expected objects against their stored sizes and SHA-256 values. Configure a new bucket-scoped identity and update Runtime. Keep the previous bucket available for recovery until the cutover is verified.
