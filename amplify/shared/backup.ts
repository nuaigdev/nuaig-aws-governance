/**
 * Pure logic behind `scripts/backup-setup.ts` and `scripts/backup-verify.ts`,
 * which replicate a client's buckets to a second region.
 *
 * Kept free of AWS calls so the properties that matter are unit-tested: that
 * nothing here can ever carry a deletion across, that the replication rule
 * covers the whole bucket, and that "the backup is complete" is decided by a
 * comparison rather than assumed.
 *
 * ## What the backup is, precisely
 *
 * Every object version that has ever been in a source bucket, copied to a
 * bucket in another region whose S3 Object Lock makes each copy undeletable by
 * anyone for its first N days. It is deliberately **not** an exact mirror: a
 * mirror faithfully copies a deletion, so one mistake or one attack would empty
 * both copies at once. Here, deletions are never replicated, and the role that
 * replicates holds no permission that could replicate one.
 *
 * ## Why Object Lock here, when `bucket-protection.ts` declined it
 *
 * That module declined compliance mode on the client's *live* buckets, holding
 * records nobody had sized, on a deployment deadline. The backup buckets are
 * new, empty and exist only to be immutable; the client chose the lock and its
 * length explicitly. Different bucket, different risk.
 */

import type { PolicyStatement } from "./bucket-protection";

/** Stable id, so re-running updates our rule in place instead of adding one. */
export const REPLICATION_RULE_ID = "nuaig-cross-region-backup";

/** Tag on everything this tool creates, so it is attributable in the console. */
export const MANAGED_BY_TAG = { Key: "managed-by", Value: "nuaig-backup-setup" } as const;

/* ------------------------------------------------------------------ names */

export function replicationRoleName(clientId: string): string {
  return `${clientId}-backup-replication`;
}

export function batchRoleName(clientId: string): string {
  return `${clientId}-backup-batch`;
}

export function alertTopicName(clientId: string): string {
  return `${clientId}-backup-alerts`;
}

export function failureAlarmName(clientId: string, sourceBucketId: string): string {
  return `${clientId}-backup-failed-${sourceBucketId}`;
}

/* ------------------------------------------------------------------- IAM */

export interface IamPolicyDocument {
  Version: "2012-10-17";
  Statement: PolicyStatement[];
}

function trustPolicy(service: string): IamPolicyDocument {
  return {
    Version: "2012-10-17",
    Statement: [
      { Effect: "Allow", Principal: { Service: service }, Action: "sts:AssumeRole" },
    ],
  };
}

/** S3 itself assumes this role to perform live replication. */
export function replicationTrustPolicy(): IamPolicyDocument {
  return trustPolicy("s3.amazonaws.com");
}

/** S3 Batch Operations assumes this role for the one-time backfill. */
export function batchTrustPolicy(): IamPolicyDocument {
  return trustPolicy("batchoperations.s3.amazonaws.com");
}

export interface BucketPair {
  readonly source: string;
  readonly backup: string;
}

/**
 * What live replication may do: read versions from the sources, write replicas
 * to the backups. Nothing else.
 *
 * **`s3:ReplicateDelete` is absent on purpose.** The rule also disables
 * delete-marker replication, but a setting can be flipped; a permission that
 * does not exist cannot. Without it, S3 is unable to carry a deletion into the
 * backup even if the rule were later reconfigured to try.
 *
 * `GetObjectRetention` / `GetObjectLegalHold` are needed only if a source
 * bucket ever gains Object Lock of its own; they are read-only, and including
 * them now means doing so later does not silently break replication.
 */
export function replicationRolePolicy(pairs: readonly BucketPair[]): IamPolicyDocument {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "ReadSourceBucketConfiguration",
        Effect: "Allow",
        Action: ["s3:GetReplicationConfiguration", "s3:ListBucket"],
        Resource: pairs.map((p) => `arn:aws:s3:::${p.source}`),
      },
      {
        Sid: "ReadSourceObjectVersions",
        Effect: "Allow",
        Action: [
          "s3:GetObjectVersionForReplication",
          "s3:GetObjectVersionAcl",
          "s3:GetObjectVersionTagging",
          "s3:GetObjectRetention",
          "s3:GetObjectLegalHold",
        ],
        Resource: pairs.map((p) => `arn:aws:s3:::${p.source}/*`),
      },
      {
        Sid: "WriteReplicasOnly",
        Effect: "Allow",
        Action: ["s3:ReplicateObject", "s3:ReplicateTags"],
        Resource: pairs.map((p) => `arn:aws:s3:::${p.backup}/*`),
      },
    ],
  };
}

/**
 * What the one-time backfill may do: generate a manifest of objects that have
 * never replicated, and ask S3 to replicate each one through the live rule.
 *
 * It never reads object contents itself and never touches the backup buckets —
 * the actual copy is performed by the live replication role above, so the
 * no-delete guarantee is the same one.
 */
export function batchRolePolicy(sourceBuckets: readonly string[]): IamPolicyDocument {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "GenerateManifest",
        Effect: "Allow",
        Action: ["s3:GetReplicationConfiguration", "s3:PutInventoryConfiguration"],
        Resource: sourceBuckets.map((b) => `arn:aws:s3:::${b}`),
      },
      {
        Sid: "InitiateReplication",
        Effect: "Allow",
        Action: ["s3:InitiateReplication"],
        Resource: sourceBuckets.map((b) => `arn:aws:s3:::${b}/*`),
      },
    ],
  };
}

/* ------------------------------------------------------- replication rule */

export interface ReplicationRule {
  ID?: string;
  Priority?: number;
  Status?: string;
  Filter?: Record<string, unknown>;
  Prefix?: string;
  DeleteMarkerReplication?: { Status?: string };
  Destination?: {
    Bucket?: string;
    StorageClass?: string;
    Metrics?: { Status?: string; EventThreshold?: { Minutes?: number } };
  };
}

export interface ReplicationConfiguration {
  Role?: string;
  Rules?: ReplicationRule[];
}

/**
 * The rule this tool writes, typed exactly. `ReplicationRule` above is loose
 * because it also describes configurations read back from AWS, which may hold
 * anything; this one is what is sent, so a typo in a status is a compile error.
 */
export interface DesiredReplicationRule extends ReplicationRule {
  ID: string;
  Priority: number;
  Status: "Enabled";
  Filter: Record<string, never>;
  DeleteMarkerReplication: { Status: "Disabled" };
  Destination: {
    Bucket: string;
    StorageClass: "STANDARD";
    Metrics: { Status: "Enabled" };
  };
}

export interface DesiredReplicationConfiguration {
  Role: string;
  Rules: [DesiredReplicationRule];
}

/**
 * The replication configuration for one source bucket.
 *
 * - An empty `Filter` is "the whole bucket". A prefix here would quietly leave
 *   everything outside it unprotected.
 * - Delete markers are not replicated (see `replicationRolePolicy`).
 * - Metrics are enabled so `OperationsFailedReplication` exists to alarm on.
 *   This does not need Replication Time Control, which would add a per-GB
 *   charge for a 15-minute SLA a backup does not need. Without it, S3 rejects
 *   any `EventThreshold` on the metrics ("Metrics cannot contain an event
 *   threshold when ReplicationTime is not specified"), so there is none.
 * - `STANDARD` storage: the sources' average object is ~41 KB, below the
 *   128 KB minimum billable size of the infrequent-access and Glacier classes,
 *   which would charge for more than is stored. No minimums, no retrieval fees.
 */
export function replicationConfiguration(
  roleArn: string,
  backupBucketName: string,
): DesiredReplicationConfiguration {
  return {
    Role: roleArn,
    Rules: [
      {
        ID: REPLICATION_RULE_ID,
        Priority: 1,
        Status: "Enabled",
        Filter: {},
        DeleteMarkerReplication: { Status: "Disabled" },
        Destination: {
          Bucket: `arn:aws:s3:::${backupBucketName}`,
          StorageClass: "STANDARD",
          Metrics: { Status: "Enabled" },
        },
      },
    ],
  };
}

export type ReplicationState =
  /** No replication configured. Safe to create. */
  | { kind: "absent" }
  /** Exactly our rule, as we would write it. */
  | { kind: "current" }
  /** Only our rule, but it differs. Safe to rewrite. */
  | { kind: "drifted"; differences: string[] }
  /** Someone else's rule is present. Never overwrite: `PutBucketReplication` replaces the whole configuration. */
  | { kind: "foreign"; ruleIds: string[] };

/**
 * Compares a bucket's current replication configuration with ours.
 *
 * `PutBucketReplication` **replaces** the configuration wholesale, exactly as
 * `PutBucketPolicy` does — so a rule this tool did not write is never merged
 * into or overwritten. It stops and shows a human.
 */
export function replicationState(
  existing: ReplicationConfiguration | null,
  roleArn: string,
  backupBucketName: string,
): ReplicationState {
  const rules = existing?.Rules ?? [];
  if (rules.length === 0) return { kind: "absent" };

  const foreign = rules.filter((rule) => rule.ID !== REPLICATION_RULE_ID);
  if (foreign.length > 0) {
    return { kind: "foreign", ruleIds: foreign.map((rule) => rule.ID ?? "(no id)") };
  }

  const differences = replicationRuleProblems(existing, roleArn, backupBucketName);
  return differences.length === 0 ? { kind: "current" } : { kind: "drifted", differences };
}

/** Every way a bucket's replication falls short of the plan. Empty means correct. */
export function replicationRuleProblems(
  existing: ReplicationConfiguration | null,
  roleArn: string,
  backupBucketName: string,
): string[] {
  const rule = existing?.Rules?.find((r) => r.ID === REPLICATION_RULE_ID);
  if (!rule) return ["no backup replication rule"];

  const problems: string[] = [];
  const destination = `arn:aws:s3:::${backupBucketName}`;

  if (existing?.Role !== roleArn) problems.push(`replicates as ${existing?.Role ?? "no role"}, expected ${roleArn}`);
  if (rule.Status !== "Enabled") problems.push(`rule is ${rule.Status ?? "not enabled"}`);
  if (rule.Destination?.Bucket !== destination) {
    problems.push(`replicates to ${rule.Destination?.Bucket ?? "nowhere"}, expected ${destination}`);
  }
  if (rule.DeleteMarkerReplication?.Status !== "Disabled") {
    problems.push("delete markers are replicated — a deletion in the source would carry into the backup");
  }

  const filter = rule.Filter ?? {};
  const scoped = Object.keys(filter).length > 0 || (rule.Prefix ?? "") !== "";
  if (scoped) problems.push("rule is filtered, so part of the bucket is not backed up");

  if (rule.Destination?.Metrics?.Status !== "Enabled") {
    problems.push("replication metrics are off, so failures cannot raise an alarm");
  }

  return problems;
}

/* ----------------------------------------------------------- object lock */

export interface ObjectLockConfiguration {
  ObjectLockEnabled?: string;
  Rule?: { DefaultRetention?: { Mode?: string; Days?: number; Years?: number } };
}

/**
 * Every way a backup bucket's Object Lock falls short of the plan.
 *
 * A *longer* retention than planned is still reported. It is not unsafe, but
 * it is not what the client decided — and in compliance mode it cannot be
 * brought back down, so it should never go unnoticed.
 */
export function objectLockProblems(
  existing: ObjectLockConfiguration | null,
  mode: string,
  retentionDays: number,
): string[] {
  if (existing?.ObjectLockEnabled !== "Enabled") return ["Object Lock is not enabled"];

  const retention = existing.Rule?.DefaultRetention;
  if (!retention) return ["Object Lock has no default retention, so replicas would arrive unlocked"];

  const problems: string[] = [];
  if (retention.Mode !== mode) problems.push(`lock mode is ${retention.Mode}, expected ${mode}`);
  if (retention.Years !== undefined) {
    problems.push(`retention is set in years (${retention.Years}), expected ${retentionDays} days`);
  } else if (retention.Days !== retentionDays) {
    problems.push(`retention is ${retention.Days} days, expected ${retentionDays}`);
  }
  return problems;
}

/* ------------------------------------------------------------ reconcile */

export interface ObjectVersion {
  readonly key: string;
  readonly versionId: string;
  readonly etag: string;
  readonly size: number;
  readonly lastModified: Date;
}

export interface Reconciliation {
  readonly sourceVersions: number;
  readonly backupVersions: number;
  /** Matched exactly: same version id, or (for pre-versioning objects) same key, checksum and size. */
  readonly matched: number;
  /** Same key and size, different checksum — e.g. copied by a method that re-chunks multipart uploads. */
  readonly matchedBySizeOnly: number;
  /** Absent from the backup and recent enough that replication may still be in progress. */
  readonly inFlight: number;
  /** Absent from the backup and old enough that it should have arrived. */
  readonly missing: number;
  readonly missingSample: readonly string[];
  /** In the backup with no counterpart in the source: the backup holding something the source lost. */
  readonly onlyInBackup: number;
  readonly onlyInBackupSample: readonly string[];
}

const SAMPLE = 10;

/**
 * Decides whether every source object version is present in the backup.
 *
 * ## Why versions without an id are matched differently
 *
 * Objects written before versioning was enabled carry the version id `"null"`
 * — and the client's buckets ran unversioned for months, so this is nearly
 * every object they hold. A replica of such an object is not guaranteed to
 * keep `"null"` as its id, so matching on id alone would report a complete
 * backup as almost entirely missing. Those are matched on key, ETag and size
 * instead, which is the content itself.
 *
 * Delete markers are not object versions and must be excluded by the caller.
 */
export function reconcile(
  source: readonly ObjectVersion[],
  backup: readonly ObjectVersion[],
  now: Date,
  inFlightWindowMs: number,
): Reconciliation {
  const byVersion = new Map<string, ObjectVersion>();
  const byKey = new Map<string, ObjectVersion[]>();

  for (const version of backup) {
    byVersion.set(`${version.key}\u0000${version.versionId}`, version);
    const list = byKey.get(version.key);
    if (list) list.push(version);
    else byKey.set(version.key, [version]);
  }

  const used = new Set<ObjectVersion>();
  let matched = 0;
  let matchedBySizeOnly = 0;
  let inFlight = 0;
  const missing: string[] = [];

  const claim = (candidates: ObjectVersion[] | undefined, test: (v: ObjectVersion) => boolean) => {
    const hit = candidates?.find((v) => !used.has(v) && test(v));
    if (hit) used.add(hit);
    return hit;
  };

  // Pass 1: exact version-id matches, before any content matching. Otherwise a
  // pre-versioning object could claim, by checksum, the replica that actually
  // belongs to a later version with the same content — and that version would
  // then be reported missing when it is not.
  const unmatched: ObjectVersion[] = [];
  for (const version of source) {
    const exact =
      version.versionId !== "null"
        ? byVersion.get(`${version.key}\u0000${version.versionId}`)
        : undefined;

    if (exact && !used.has(exact)) {
      used.add(exact);
      matched += 1;
    } else {
      unmatched.push(version);
    }
  }

  // Pass 2: content matches for everything left.
  for (const version of unmatched) {
    const candidates = byKey.get(version.key);
    if (claim(candidates, (v) => v.etag === version.etag && v.size === version.size)) {
      matched += 1;
      continue;
    }
    if (claim(candidates, (v) => v.size === version.size)) {
      matchedBySizeOnly += 1;
      continue;
    }

    if (now.getTime() - version.lastModified.getTime() < inFlightWindowMs) {
      inFlight += 1;
    } else {
      missing.push(version.versionId === "null" ? version.key : `${version.key} (${version.versionId})`);
    }
  }

  const onlyInBackup = backup.filter((v) => !used.has(v)).map((v) => v.key);

  return {
    sourceVersions: source.length,
    backupVersions: backup.length,
    matched,
    matchedBySizeOnly,
    inFlight,
    missing: missing.length,
    missingSample: missing.slice(0, SAMPLE),
    onlyInBackup: onlyInBackup.length,
    onlyInBackupSample: onlyInBackup.slice(0, SAMPLE),
  };
}
