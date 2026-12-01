/**
 * Shared start-up for `backup-setup.ts` and `backup-verify.ts`.
 *
 * Every check that should stop a run before it touches anything lives here, so
 * both scripts refuse in exactly the same circumstances:
 *
 *  - the active client has no backup plan;
 *  - `--account` is missing, or the credentials in use belong to a different
 *    account (a wrong `--profile` fails here, before any read or write);
 *  - a source bucket cannot be reached in that account;
 *  - a source bucket already lives in the backup region, which would make the
 *    "second region" a copy in the same place.
 */
import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";

import { activeClient } from "../../config/index";
import { backupPlanFor, type BackupPlan } from "../../config/backup";

export interface BackupPair {
  readonly sourceBucketId: string;
  readonly source: string;
  readonly sourceRegion: string;
  readonly backup: string;
}

export interface BackupContext {
  readonly account: string;
  readonly plan: BackupPlan;
  readonly pairs: readonly BackupPair[];
  readonly args: readonly string[];
  flag(name: string): string | undefined;
  has(name: string): boolean;
}

export function fail(message: string): never {
  console.error(`\nERROR: ${message}`);
  process.exit(1);
}

export function errorName(error: unknown): string {
  return (error as { name?: string })?.name ?? "unknown";
}

export async function loadBackupContext(): Promise<BackupContext> {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? undefined : args[index + 1];
  };
  const has = (name: string) => args.includes(`--${name}`);

  const profile = flag("profile");
  if (profile) process.env.AWS_PROFILE = profile;

  const account = flag("account");
  if (!account || !/^\d{12}$/.test(account)) {
    fail("--account <12-digit AWS account id> is required, e.g. --account 123456789012.");
  }

  const plan = backupPlanFor(activeClient);
  if (!plan) fail(`Client "${activeClient.clientId}" has no backup plan in config/backups/.`);

  const caller = await new STSClient({ region: "us-east-1" }).send(new GetCallerIdentityCommand({}));
  if (caller.Account !== account) {
    fail(
      `These credentials belong to account ${caller.Account}, not ${account}. ` +
        `Check --profile. Nothing was read or changed.`,
    );
  }

  const pairs: BackupPair[] = [];
  for (const mapping of plan.buckets) {
    const source = activeClient.buckets.find((b) => b.id === mapping.sourceBucketId);
    // validateBackupPlan already guarantees this; the check keeps the type honest.
    if (!source) fail(`"${mapping.sourceBucketId}" is not a bucket in the client config.`);

    let sourceRegion: string;
    try {
      const head = await new S3Client({ region: "us-east-1" }).send(
        new HeadBucketCommand({ Bucket: source.bucketName, ExpectedBucketOwner: account }),
      );
      sourceRegion = head.BucketRegion ?? "us-east-1";
    } catch (error) {
      fail(`Cannot reach source bucket ${source.bucketName} in account ${account} (${errorName(error)}).`);
    }

    if (sourceRegion === plan.region) {
      fail(
        `${source.bucketName} is already in ${plan.region}. A backup in the same region ` +
          `does not survive a regional outage, which is what it is for.`,
      );
    }

    pairs.push({
      sourceBucketId: mapping.sourceBucketId,
      source: source.bucketName,
      sourceRegion,
      backup: mapping.backupBucketName,
    });
  }

  return { account, plan, pairs, args, flag, has };
}

/** Retries an action that can fail briefly while a just-created IAM role propagates. */
export async function withIamRetry<T>(label: string, action: () => Promise<T>): Promise<T> {
  const attempts = 8;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      const name = errorName(error);
      // Only a role S3 cannot yet see or assume is worth waiting for. Any other
      // InvalidArgument is a real validation error: retrying it just delays the
      // message (it once hid "Metrics cannot contain an event threshold" for 35s).
      const message = (error as { message?: string })?.message ?? "";
      const transient =
        name === "AccessDenied" ||
        ((name === "InvalidRequest" || name === "InvalidArgument") && /role|assume/i.test(message));
      if (!transient || attempt === attempts) throw error;
      console.log(`  · ${label}: ${name}, likely IAM propagation — retrying (${attempt}/${attempts - 1})`);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}
