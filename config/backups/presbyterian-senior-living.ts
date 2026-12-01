import type { BackupPlan } from "../backup";

/**
 * Presbyterian Senior Living — cross-region backup.
 *
 * Decisions, made by the client and recorded in `docs/backup-and-dr.md`:
 *
 * - **Which buckets:** the three portal buckets. `connectedliving-backup` is
 *   deliberately out of scope.
 * - **Where:** us-west-2 (Oregon), in the **same AWS account** as the sources.
 *   Oregon is ~3,900 km from the us-east-1 sources, on a different power
 *   interconnect with different seismic, flood and hurricane exposure.
 * - **Lock:** compliance mode, 180 days. Every replica is physically
 *   undeletable by anyone — including the account root — for its first 180
 *   days, then falls back to the deny-deletion bucket policy. Nothing expires.
 * - **Alerts:** recorded below, **not yet subscribed**. Nobody is emailed until
 *   that is switched on deliberately.
 *
 * Bucket names are global across every AWS account, which is why they carry a
 * `psl-backup-` prefix: an unqualified name is likely to be taken already.
 */
export const backupPlan: BackupPlan = {
  clientId: "presbyterian-senior-living",
  region: "us-west-2",
  objectLock: { mode: "COMPLIANCE", retentionDays: 180 },
  alertEmails: ["GDay@psl.org"], // Gregory Day — the only recipient, per PSL
  buckets: [
    { sourceBucketId: "amazon-psl-bucket", backupBucketName: "psl-backup-amazon-psl-bucket" },
    {
      sourceBucketId: "connectedliving-to-goicon",
      backupBucketName: "psl-backup-connectedliving-to-goicon",
    },
    { sourceBucketId: "intellichief-legacy-data", backupBucketName: "psl-backup-ic-legacy-data" },
  ],
};
