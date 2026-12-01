/**
 * Proves the cross-region backup is configured as planned and complete.
 * Read-only: it changes nothing, anywhere.
 *
 *   NEXT_PUBLIC_CLIENT_ID=<client> npm run backup:verify -- \
 *     --account <12-digit-id> --profile <aws-profile> [--quick]
 *
 * ## Why this exists as a script
 *
 * "The backup works" is the kind of claim that is true on the day it is set up
 * and quietly stops being true — a rule edited in the console, a bucket that
 * never finished backfilling, a lock that was never applied to replicas. The
 * consequence only shows on the day the backup is needed. So each property is
 * read back from AWS and checked, rather than inferred from the setup having
 * once succeeded.
 *
 * For every bucket pair it checks:
 *
 *  1. the source's replication rule covers the whole bucket, targets the right
 *     backup, and does not replicate deletions;
 *  2. the backup is in the planned region, versioned, locked in compliance mode
 *     for the planned number of days, public access blocked, carries the
 *     deny-deletion policy, and has no lifecycle rule that could expire data;
 *  3. the failure alarm exists and points at the alert topic;
 *  4. every source object version is present in the backup (skipped with
 *     `--quick`);
 *  5. replicas really carry a compliance retain-until date — the default
 *     retention reaching replicas is documented AWS behaviour, and this turns
 *     it into an observed fact.
 *
 * Exits non-zero if anything is wrong, so it can gate a release or a handover.
 */
import { CloudWatchClient, DescribeAlarmsCommand } from "@aws-sdk/client-cloudwatch";
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketPolicyCommand,
  GetBucketReplicationCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  GetPublicAccessBlockCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { ListSubscriptionsByTopicCommand, SNSClient } from "@aws-sdk/client-sns";

import { activeClient } from "../config/index";
import {
  alertTopicName,
  failureAlarmName,
  objectLockProblems,
  reconcile,
  replicationRoleName,
  replicationRuleProblems,
  type ObjectLockConfiguration,
  type ObjectVersion,
  type ReplicationConfiguration,
} from "../amplify/shared/backup";
import { lifecycleExpiresData, planPolicy, type BucketPolicy } from "../amplify/shared/bucket-protection";
import { errorName, loadBackupContext, type BackupContext, type BackupPair } from "./lib/backup-context";

/** Objects newer than this may still be replicating; reported, not failed. */
const IN_FLIGHT_WINDOW_MS = 60 * 60 * 1000;
const LOCK_SAMPLE = 5;

const failures: string[] = [];
const warnings: string[] = [];

function bad(pair: BackupPair, message: string) {
  failures.push(`${pair.source}: ${message}`);
  console.error(`  ✗ ${message}`);
}

function ok(message: string) {
  console.log(`  ✓ ${message}`);
}

async function listVersions(s3: S3Client, bucket: string, account: string) {
  const versions: ObjectVersion[] = [];
  let deleteMarkers = 0;
  let KeyMarker: string | undefined;
  let VersionIdMarker: string | undefined;

  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({ Bucket: bucket, ExpectedBucketOwner: account, KeyMarker, VersionIdMarker }),
    );
    for (const v of page.Versions ?? []) {
      versions.push({
        key: v.Key ?? "",
        versionId: v.VersionId ?? "null",
        etag: (v.ETag ?? "").replaceAll('"', ""),
        size: v.Size ?? 0,
        lastModified: v.LastModified ?? new Date(0),
      });
    }
    deleteMarkers += page.DeleteMarkers?.length ?? 0;
    KeyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    VersionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (KeyMarker || VersionIdMarker);

  return { versions, deleteMarkers };
}

async function checkPair(ctx: BackupContext, pair: BackupPair, roleArn: string, topicArn: string) {
  const { plan, account } = ctx;
  const source = new S3Client({ region: pair.sourceRegion });
  const backup = new S3Client({ region: plan.region });
  const owner = { Bucket: pair.backup, ExpectedBucketOwner: account };

  console.log(`\n— ${pair.source} (${pair.sourceRegion}) → ${pair.backup} (${plan.region})`);

  /* 1. replication rule ------------------------------------------------ */
  let replication: ReplicationConfiguration | null = null;
  try {
    replication = (await source.send(new GetBucketReplicationCommand({ Bucket: pair.source, ExpectedBucketOwner: account })))
      .ReplicationConfiguration as ReplicationConfiguration;
  } catch (error) {
    if (errorName(error) !== "ReplicationConfigurationNotFoundError") throw error;
  }
  const ruleProblems = replicationRuleProblems(replication, roleArn, pair.backup);
  if (ruleProblems.length === 0) ok("replication: whole bucket, deletions not replicated, metrics on");
  for (const problem of ruleProblems) bad(pair, `replication: ${problem}`);

  /* 2. backup bucket ---------------------------------------------------- */
  try {
    const head = await backup.send(new HeadBucketCommand(owner));
    if ((head.BucketRegion ?? plan.region) !== plan.region) {
      bad(pair, `backup is in ${head.BucketRegion}, planned ${plan.region}`);
    } else {
      ok(`backup bucket exists in ${plan.region}, owned by ${account}`);
    }
  } catch (error) {
    bad(pair, `backup bucket not reachable (${errorName(error)})`);
    return;
  }

  const versioning = (await backup.send(new GetBucketVersioningCommand(owner))).Status;
  if (versioning === "Enabled") ok("versioning on");
  else bad(pair, `versioning is ${versioning ?? "off"}`);

  let lock: ObjectLockConfiguration | null = null;
  try {
    lock = (await backup.send(new GetObjectLockConfigurationCommand(owner))).ObjectLockConfiguration as ObjectLockConfiguration;
  } catch (error) {
    if (errorName(error) !== "ObjectLockConfigurationNotFoundError") throw error;
  }
  const lockProblems = objectLockProblems(lock, plan.objectLock.mode, plan.objectLock.retentionDays);
  if (lockProblems.length === 0) ok(`Object Lock ${plan.objectLock.mode}, ${plan.objectLock.retentionDays}-day default`);
  for (const problem of lockProblems) bad(pair, problem);

  try {
    const pab = (await backup.send(new GetPublicAccessBlockCommand(owner))).PublicAccessBlockConfiguration;
    const allBlocked = pab?.BlockPublicAcls && pab.IgnorePublicAcls && pab.BlockPublicPolicy && pab.RestrictPublicBuckets;
    if (allBlocked) ok("public access blocked");
    else bad(pair, "public access is not fully blocked");
  } catch (error) {
    bad(pair, `public access block missing (${errorName(error)})`);
  }

  let policy: BucketPolicy | null = null;
  try {
    const raw = (await backup.send(new GetBucketPolicyCommand(owner))).Policy;
    if (raw) policy = JSON.parse(raw) as BucketPolicy;
  } catch (error) {
    if (errorName(error) !== "NoSuchBucketPolicy") throw error;
  }
  if (planPolicy(policy, pair.backup).change === "none") ok("deny-deletion policy present");
  else bad(pair, "deny-deletion policy missing or out of date");

  try {
    const rules = (await backup.send(new GetBucketLifecycleConfigurationCommand(owner))).Rules;
    if (lifecycleExpiresData(rules as unknown as Record<string, unknown>[])) {
      bad(pair, "a lifecycle rule expires data — S3 runs it regardless of the bucket policy");
    } else {
      ok("no lifecycle rule expires data");
    }
  } catch (error) {
    if (errorName(error) !== "NoSuchLifecycleConfiguration") throw error;
    ok("no lifecycle rules");
  }

  /* 3. alarm ------------------------------------------------------------ */
  const alarmName = failureAlarmName(activeClient.clientId, pair.sourceBucketId);
  const alarm = (
    await new CloudWatchClient({ region: pair.sourceRegion }).send(new DescribeAlarmsCommand({ AlarmNames: [alarmName] }))
  ).MetricAlarms?.[0];
  if (!alarm) bad(pair, `failure alarm ${alarmName} missing`);
  else if (!alarm.AlarmActions?.includes(topicArn)) bad(pair, `alarm ${alarmName} does not notify ${topicArn}`);
  else {
    ok(`failure alarm present (currently ${alarm.StateValue})`);
    if (alarm.StateValue === "ALARM") warnings.push(`${pair.source}: failure alarm is in ALARM — files recently failed to copy`);
  }

  /* 4. completeness ----------------------------------------------------- */
  if (ctx.has("quick")) {
    console.log("  · completeness check skipped (--quick)");
    return;
  }

  console.log("  · listing every object version on both sides…");
  const [src, dst] = await Promise.all([
    listVersions(source, pair.source, account),
    listVersions(backup, pair.backup, account),
  ]);
  const result = reconcile(src.versions, dst.versions, new Date(), IN_FLIGHT_WINDOW_MS);

  console.log(
    `  · source ${result.sourceVersions} version(s), backup ${result.backupVersions}; ` +
      `${result.matched} matched` +
      (result.matchedBySizeOnly ? `, ${result.matchedBySizeOnly} by size only` : "") +
      (result.inFlight ? `, ${result.inFlight} still replicating (<1h old)` : ""),
  );

  if (result.missing === 0) ok(`every source object is in the backup`);
  else {
    bad(pair, `${result.missing} object version(s) missing from the backup`);
    for (const key of result.missingSample) console.error(`      ${key}`);
    if (result.missing > result.missingSample.length) console.error(`      …and ${result.missing - result.missingSample.length} more`);
  }
  if (result.matchedBySizeOnly > 0) {
    warnings.push(`${pair.source}: ${result.matchedBySizeOnly} object(s) matched on size but not checksum`);
  }
  if (result.onlyInBackup > 0) {
    warnings.push(
      `${pair.source}: ${result.onlyInBackup} version(s) are in the backup but no longer in the source ` +
        `(e.g. ${result.onlyInBackupSample[0]}) — the backup holding something the source lost`,
    );
  }
  if (src.deleteMarkers > 0) {
    warnings.push(`${pair.source}: ${src.deleteMarkers} delete marker(s) in the source — by design, none were copied`);
  }

  /* 5. replicas are actually locked ------------------------------------ */
  const sample = dst.versions.slice(0, LOCK_SAMPLE);
  if (sample.length === 0) {
    console.log("  · no replicas yet, so the lock on replicas cannot be sampled");
    return;
  }
  let locked = 0;
  for (const version of sample) {
    const head = await backup.send(
      new HeadObjectCommand({ ...owner, Key: version.key, VersionId: version.versionId }),
    );
    if (head.ObjectLockMode === plan.objectLock.mode && head.ObjectLockRetainUntilDate) locked += 1;
    else bad(pair, `replica ${version.key} is not locked (${head.ObjectLockMode ?? "no lock"})`);
  }
  if (locked === sample.length) ok(`sampled ${locked} replica(s): each carries a ${plan.objectLock.mode} retain-until date`);
}

async function main() {
  const ctx = await loadBackupContext();
  const roleArn = `arn:aws:iam::${ctx.account}:role/${replicationRoleName(activeClient.clientId)}`;
  const alertRegion = ctx.pairs[0].sourceRegion;
  const topicArn = `arn:aws:sns:${alertRegion}:${ctx.account}:${alertTopicName(activeClient.clientId)}`;

  console.log(
    `\nVerifying backup for ${activeClient.displayName} — read-only, nothing is changed.\n` +
      `Account: ${ctx.account}   Backup region: ${ctx.plan.region}`,
  );

  for (const pair of ctx.pairs) await checkPair(ctx, pair, roleArn, topicArn);

  /* alert recipients: expected to be dormant until deliberately activated */
  console.log(`\n— alerts`);
  try {
    const subs = (
      await new SNSClient({ region: alertRegion }).send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn }))
    ).Subscriptions ?? [];
    const confirmed = subs.filter((s) => s.SubscriptionArn && s.SubscriptionArn !== "PendingConfirmation");
    if (subs.length === 0) {
      console.log(`  · alert topic has no subscribers — failures raise the alarm but email nobody yet`);
      console.log(`    recorded for activation: ${ctx.plan.alertEmails.join(", ")}`);
    } else {
      ok(`${confirmed.length} confirmed subscriber(s), ${subs.length - confirmed.length} pending confirmation`);
    }
  } catch (error) {
    failures.push(`alert topic ${topicArn} not reachable (${errorName(error)})`);
    console.error(`  ✗ alert topic missing (${errorName(error)})`);
  }

  console.log();
  for (const warning of warnings) console.warn(`  ! ${warning}`);
  if (warnings.length) console.log();

  if (failures.length > 0) {
    console.error(`FAILED — ${failures.length} problem(s):`);
    for (const failure of failures) console.error(`  ✗ ${failure}`);
    console.error();
    process.exit(1);
  }

  console.log(
    ctx.has("quick")
      ? "PASSED (configuration only — run without --quick to check every object)\n"
      : "PASSED — configured as planned, and every source object is in the backup\n",
  );
}

main().catch((error: unknown) => {
  console.error("\nUnexpected failure:", error);
  process.exit(1);
});
