import { backupPlan as presbyterianSeniorLiving } from "./backups/presbyterian-senior-living";
import type { ClientConfig } from "./types";

/**
 * Cross-region backup plan for a client's buckets.
 *
 * ## Why this is not part of `ClientConfig`
 *
 * `ClientConfig` is bundled into the browser — it is how the portal knows what
 * to render — and it is served on the sign-in page, before anyone has
 * authenticated. Anything in it is public. This plan names the backup buckets
 * and the people alerted when replication fails, neither of which a visitor to
 * the sign-in page has any business reading.
 *
 * So it lives here, imported only by `scripts/backup-*.ts`.
 * `config/backup.test.ts` fails if anything under `src/` or the deployed parts
 * of `amplify/` ever imports it.
 *
 * ## Why the backup buckets must never appear in `ClientConfig.buckets`
 *
 * The portal derives every group's IAM policy and the permissions boundary from
 * that list. A backup bucket added there would become reachable by portal users
 * — the one property the backup must not have. Absence is the control, exactly
 * as with any bucket the portal is meant not to see. `verify:stack` asserts no
 * backup bucket name appears anywhere in the synthesized infrastructure.
 */

/**
 * S3 Object Lock mode for the backup copies.
 *
 * Only `COMPLIANCE` is offered. Governance mode can be bypassed by a principal
 * holding `s3:BypassGovernanceRetention`, which in a same-account design means
 * by the very credentials the lock exists to constrain.
 */
export type BackupLockMode = "COMPLIANCE";

export interface BackupBucketMapping {
  /** `BucketDefinition.id` of the source bucket in the client config. */
  readonly sourceBucketId: string;
  /** Physical name of the backup bucket. Globally unique across all of S3. */
  readonly backupBucketName: string;
}

export interface BackupPlan {
  readonly clientId: string;
  /** AWS region the backup buckets live in. Must differ from the sources'. */
  readonly region: string;
  readonly objectLock: {
    readonly mode: BackupLockMode;
    /**
     * Default retention applied to every replica as it lands.
     *
     * **This is a protection window, not an expiry.** Nothing is deleted when
     * it ends; the replica simply stops being physically undeletable and falls
     * back to the bucket policy. Can be raised later, never lowered — compliance
     * mode forbids shortening an existing lock.
     */
    readonly retentionDays: number;
  };
  /**
   * Who is emailed when a file fails to replicate.
   *
   * **Recorded, not subscribed.** Subscribing an address makes AWS send it a
   * confirmation email immediately, so `backup:setup` never subscribes anyone.
   * The alert topic is created empty and activating these addresses is a
   * separate, deliberate step — see `docs/backup-and-dr.md`.
   */
  readonly alertEmails: readonly string[];
  readonly buckets: readonly BackupBucketMapping[];
}

export class BackupPlanError extends Error {
  constructor(clientId: string, problems: readonly string[]) {
    super(`Invalid backup plan for "${clientId}":\n` + problems.map((p) => `  - ${p}`).join("\n"));
    this.name = "BackupPlanError";
  }
}

const S3_BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const AWS_REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validates a plan against the client config it backs up, or throws. */
export function validateBackupPlan(plan: BackupPlan, client: ClientConfig): BackupPlan {
  const problems: string[] = [];

  if (plan.clientId !== client.clientId) {
    problems.push(`plan is for "${plan.clientId}" but the active client is "${client.clientId}"`);
  }

  if (!AWS_REGION.test(plan.region)) {
    problems.push(`"${plan.region}" is not an AWS region`);
  }

  if (!Number.isInteger(plan.objectLock.retentionDays) || plan.objectLock.retentionDays < 1) {
    problems.push(`retentionDays must be a whole number of days, at least 1`);
  }

  if (plan.buckets.length === 0) {
    problems.push("no buckets to back up");
  }

  const sourceIds = new Set(client.buckets.map((b) => b.id));
  const portalNames = new Set(client.buckets.map((b) => b.bucketName));
  const seenSources = new Set<string>();
  const seenNames = new Set<string>();

  for (const mapping of plan.buckets) {
    if (!sourceIds.has(mapping.sourceBucketId)) {
      problems.push(`"${mapping.sourceBucketId}" is not a bucket in the client config`);
    }
    if (seenSources.has(mapping.sourceBucketId)) {
      problems.push(`"${mapping.sourceBucketId}" is backed up twice`);
    }
    seenSources.add(mapping.sourceBucketId);

    if (!S3_BUCKET_NAME.test(mapping.backupBucketName)) {
      problems.push(`"${mapping.backupBucketName}" is not a legal S3 bucket name`);
    }
    if (seenNames.has(mapping.backupBucketName)) {
      problems.push(`backup bucket name "${mapping.backupBucketName}" is used twice`);
    }
    seenNames.add(mapping.backupBucketName);

    // A backup bucket that is also a portal bucket would be reachable by
    // portal users, and replicating a bucket into itself is meaningless.
    if (portalNames.has(mapping.backupBucketName)) {
      problems.push(
        `"${mapping.backupBucketName}" is a portal bucket; a backup bucket must never be one`,
      );
    }
  }

  for (const email of plan.alertEmails) {
    if (!EMAIL.test(email)) problems.push(`"${email}" is not an email address`);
  }

  if (problems.length > 0) throw new BackupPlanError(plan.clientId, problems);
  return plan;
}

/** The backup plan for a client, or `null` if that client has none. */
export function backupPlanFor(client: ClientConfig): BackupPlan | null {
  switch (client.clientId) {
    case "presbyterian-senior-living":
      return validateBackupPlan(presbyterianSeniorLiving, client);
    default:
      return null;
  }
}
