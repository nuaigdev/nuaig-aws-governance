/**
 * Sets up cross-region backup of a client's buckets, one step at a time.
 *
 *   NEXT_PUBLIC_CLIENT_ID=<client> npm run backup:setup -- \
 *     --account <12-digit-id> --profile <aws-profile> --step <step> [--dry-run]
 *
 * Steps, in the order they must run:
 *
 *   buckets      Create the backup buckets in the backup region: versioning,
 *                S3 Object Lock (compliance), public access blocked, SSE-S3,
 *                and the same deny-deletion policy as the live buckets.
 *                ⚠  Object Lock can never be removed from a bucket once created.
 *
 *   replication  Create the replication and batch IAM roles, the replication
 *                rule on each source bucket, an alert topic with **no
 *                subscribers**, and a failure alarm per bucket. From here on,
 *                every new upload is copied automatically.
 *
 *   backfill     Copy the objects that existed before replication was switched
 *                on, with an S3 Batch Replication job. Requires `--bucket <id>`
 *                for one bucket or `--all`, so a pilot on a small bucket is the
 *                natural first run rather than something to remember.
 *
 * `--dry-run` prints exactly what a step would do and changes nothing. Every
 * step is safe to re-run: it reads first and only writes what is missing.
 *
 * ## What this script will never do
 *
 * Delete anything; write to a source bucket's objects; replicate a deletion;
 * overwrite a replication rule or bucket policy it did not write; subscribe an
 * email address. Alert recipients are recorded in the plan and activated by a
 * separate, deliberate step (`docs/backup-and-dr.md`), because subscribing an
 * address makes AWS email it immediately.
 */
import { randomUUID } from "node:crypto";

import {
  CloudWatchClient,
  PutMetricAlarmCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  CreateRoleCommand,
  GetRoleCommand,
  IAMClient,
  PutRolePolicyCommand,
  UpdateAssumeRolePolicyCommand,
} from "@aws-sdk/client-iam";
import {
  CreateBucketCommand,
  GetBucketPolicyCommand,
  GetBucketReplicationCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  HeadBucketCommand,
  PutBucketEncryptionCommand,
  PutBucketPolicyCommand,
  PutBucketReplicationCommand,
  PutBucketTaggingCommand,
  PutObjectLockConfigurationCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import {
  CreateJobCommand,
  ListJobsCommand,
  S3ControlClient,
  type JobStatus,
} from "@aws-sdk/client-s3-control";
import { CreateTopicCommand, SNSClient } from "@aws-sdk/client-sns";

import { activeClient } from "../config/index";
import {
  MANAGED_BY_TAG,
  REPLICATION_RULE_ID,
  alertTopicName,
  batchRoleName,
  batchRolePolicy,
  batchTrustPolicy,
  failureAlarmName,
  objectLockProblems,
  replicationConfiguration,
  replicationRoleName,
  replicationRolePolicy,
  replicationRuleProblems,
  replicationState,
  replicationTrustPolicy,
  type IamPolicyDocument,
  type ObjectLockConfiguration,
  type ReplicationConfiguration,
} from "../amplify/shared/backup";
import { planPolicy, type BucketPolicy } from "../amplify/shared/bucket-protection";
import {
  errorName,
  fail,
  loadBackupContext,
  withIamRetry,
  type BackupContext,
  type BackupPair,
} from "./lib/backup-context";

const STEPS = ["buckets", "replication", "backfill"] as const;
type Step = (typeof STEPS)[number];

/* ===================================================================== */
/* step: buckets                                                          */
/* ===================================================================== */

type BackupBucketStatus =
  | { kind: "absent" }
  | { kind: "ours"; lockProblems: string[]; versioning: string | undefined }
  | { kind: "taken" };

async function backupBucketStatus(ctx: BackupContext, s3: S3Client, bucket: string): Promise<BackupBucketStatus> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket, ExpectedBucketOwner: ctx.account }));
  } catch (error) {
    const name = errorName(error);
    if (name === "NotFound" || name === "NoSuchBucket") return { kind: "absent" };
    // 403 with ExpectedBucketOwner set: the name exists, in someone else's account.
    if (name === "Forbidden" || name === "AccessDenied") return { kind: "taken" };
    throw error;
  }

  let lock: ObjectLockConfiguration | null = null;
  try {
    lock = (await s3.send(new GetObjectLockConfigurationCommand({ Bucket: bucket, ExpectedBucketOwner: ctx.account })))
      .ObjectLockConfiguration as ObjectLockConfiguration;
  } catch (error) {
    if (errorName(error) !== "ObjectLockConfigurationNotFoundError") throw error;
  }

  const versioning = (await s3.send(new GetBucketVersioningCommand({ Bucket: bucket, ExpectedBucketOwner: ctx.account })))
    .Status;

  return {
    kind: "ours",
    lockProblems: objectLockProblems(lock, ctx.plan.objectLock.mode, ctx.plan.objectLock.retentionDays),
    versioning,
  };
}

/**
 * Settings re-applied on every run. Each is an idempotent `Put` of the full
 * desired state, so a re-run repairs drift without needing to diff first.
 */
async function applyBucketSettings(ctx: BackupContext, s3: S3Client, pair: BackupPair) {
  const owner = { Bucket: pair.backup, ExpectedBucketOwner: ctx.account };

  await s3.send(
    new PutPublicAccessBlockCommand({
      ...owner,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      },
    }),
  );
  console.log("  ✓ public access blocked");

  await s3.send(
    new PutBucketEncryptionCommand({
      ...owner,
      ServerSideEncryptionConfiguration: {
        Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }],
      },
    }),
  );
  console.log("  ✓ encrypted at rest (SSE-S3, AES-256) — matches the source buckets");

  await s3.send(
    new PutBucketTaggingCommand({
      ...owner,
      Tagging: {
        TagSet: [
          { ...MANAGED_BY_TAG },
          { Key: "purpose", Value: "cross-region-backup" },
          { Key: "source-bucket", Value: pair.source },
          { Key: "client", Value: activeClient.clientId },
        ],
      },
    }),
  );
  console.log("  ✓ tagged as a backup of " + pair.source);

  let existing: BucketPolicy | null = null;
  try {
    const raw = (await s3.send(new GetBucketPolicyCommand(owner))).Policy;
    if (raw) existing = JSON.parse(raw) as BucketPolicy;
  } catch (error) {
    if (errorName(error) !== "NoSuchBucketPolicy") throw error;
  }
  const policy = planPolicy(existing, pair.backup);
  if (policy.change === "none") {
    console.log("  ✓ deny-deletion policy already present");
  } else {
    await s3.send(new PutBucketPolicyCommand({ ...owner, Policy: JSON.stringify(policy.policy) }));
    console.log("  ✓ deny-deletion policy applied (protects copies once their 180-day lock ends)");
  }
}

async function stepBuckets(ctx: BackupContext, dryRun: boolean) {
  const { plan } = ctx;
  const s3 = new S3Client({ region: plan.region });
  const lock = `${plan.objectLock.mode}, ${plan.objectLock.retentionDays} days`;
  let blocked = 0;

  for (const pair of ctx.pairs) {
    console.log(`— ${pair.backup}  (backup of ${pair.source}, ${pair.sourceRegion} → ${plan.region})`);
    const status = await backupBucketStatus(ctx, s3, pair.backup);

    if (status.kind === "taken") {
      blocked += 1;
      console.error(
        `  ✗ this name already exists in another AWS account. Bucket names are global — ` +
          `choose a different backupBucketName in config/backups/.`,
      );
      continue;
    }

    if (status.kind === "ours") {
      if (status.lockProblems.length > 0 || status.versioning !== "Enabled") {
        // Never "repair" Object Lock on an existing bucket automatically: in
        // compliance mode a change is permanent, so a human decides.
        blocked += 1;
        console.error(`  ✗ exists, but does not match the plan:`);
        for (const problem of status.lockProblems) console.error(`      ${problem}`);
        if (status.versioning !== "Enabled") console.error(`      versioning is ${status.versioning ?? "off"}`);
        console.error(`      Not changed automatically — Object Lock changes are permanent. Review by hand.`);
        continue;
      }
      console.log(`  ✓ exists, Object Lock ${lock}, versioning on`);
      if (dryRun) {
        console.log("  • would re-apply public access block, encryption, tags and deny-deletion policy");
      } else {
        await applyBucketSettings(ctx, s3, pair);
      }
      continue;
    }

    if (dryRun) {
      console.log(`  • would create in ${plan.region} with:`);
      console.log(`      Object Lock ${lock}  ⚠ permanent — cannot be removed from the bucket`);
      console.log(`      versioning on (implied by Object Lock), public access blocked, SSE-S3,`);
      console.log(`      bucket-owner-enforced ownership, deny-deletion bucket policy, tags`);
      continue;
    }

    await s3.send(
      new CreateBucketCommand({
        Bucket: pair.backup,
        CreateBucketConfiguration: { LocationConstraint: plan.region as BucketLocationConstraint },
        ObjectLockEnabledForBucket: true,
        ObjectOwnership: "BucketOwnerEnforced",
      }),
    );
    console.log(`  ✓ created in ${plan.region} with Object Lock enabled`);

    // Default retention before anything can land, so no replica ever arrives unlocked.
    await s3.send(
      new PutObjectLockConfigurationCommand({
        Bucket: pair.backup,
        ExpectedBucketOwner: ctx.account,
        ObjectLockConfiguration: {
          ObjectLockEnabled: "Enabled",
          Rule: { DefaultRetention: { Mode: plan.objectLock.mode, Days: plan.objectLock.retentionDays } },
        },
      }),
    );
    console.log(`  ✓ default retention: ${lock}`);

    await applyBucketSettings(ctx, s3, pair);
  }

  return blocked;
}

/* ===================================================================== */
/* step: replication                                                      */
/* ===================================================================== */

async function ensureRole(
  iam: IAMClient,
  name: string,
  description: string,
  trust: IamPolicyDocument,
  policy: IamPolicyDocument,
  dryRun: boolean,
): Promise<{ arn: string; created: boolean }> {
  let arn: string | undefined;
  try {
    arn = (await iam.send(new GetRoleCommand({ RoleName: name }))).Role?.Arn;
  } catch (error) {
    if (errorName(error) !== "NoSuchEntityException" && errorName(error) !== "NoSuchEntity") throw error;
  }

  if (dryRun) {
    console.log(`  • would ${arn ? "update" : "create"} IAM role ${name}`);
    console.log(`      ${description}`);
    for (const statement of policy.Statement) {
      console.log(`      ${statement.Sid}: ${[statement.Action].flat().join(", ")}`);
    }
    return { arn: arn ?? `arn:aws:iam::<account>:role/${name}`, created: !arn };
  }

  let created = false;
  if (!arn) {
    arn = (
      await iam.send(
        new CreateRoleCommand({
          RoleName: name,
          Description: description,
          AssumeRolePolicyDocument: JSON.stringify(trust),
          Tags: [{ ...MANAGED_BY_TAG }, { Key: "client", Value: activeClient.clientId }],
        }),
      )
    ).Role?.Arn;
    created = true;
    console.log(`  ✓ created IAM role ${name}`);
  } else {
    await iam.send(new UpdateAssumeRolePolicyCommand({ RoleName: name, PolicyDocument: JSON.stringify(trust) }));
    console.log(`  ✓ IAM role ${name} exists; trust policy refreshed`);
  }

  await iam.send(
    new PutRolePolicyCommand({ RoleName: name, PolicyName: "backup", PolicyDocument: JSON.stringify(policy) }),
  );
  console.log(`  ✓ ${name} permissions set`);

  if (!arn) fail(`IAM did not return an ARN for ${name}.`);
  return { arn, created };
}

async function stepReplication(ctx: BackupContext, dryRun: boolean) {
  const { plan, account } = ctx;
  let blocked = 0;

  // Backup buckets must exist and be locked first: replicating into an
  // unlocked bucket would land copies that are never protected.
  const backupS3 = new S3Client({ region: plan.region });
  const notReady: string[] = [];
  for (const pair of ctx.pairs) {
    const status = await backupBucketStatus(ctx, backupS3, pair.backup);
    if (status.kind !== "ours" || status.lockProblems.length > 0 || status.versioning !== "Enabled") {
      notReady.push(pair.backup);
    }
  }
  if (notReady.length > 0 && !dryRun) {
    fail(`${notReady.join(", ")} missing or not locked as planned. Run --step buckets first.`);
  }
  console.log(
    notReady.length === 0
      ? `✓ all ${ctx.pairs.length} backup buckets exist and are locked\n`
      : `· preview only: ${notReady.join(", ")} not created yet — --step buckets must run before this step can apply\n`,
  );

  console.log("— IAM");
  const iam = new IAMClient({ region: "us-east-1" });
  const replication = await ensureRole(
    iam,
    replicationRoleName(activeClient.clientId),
    "S3 live replication to the cross-region backup. Reads sources, writes replicas, cannot delete.",
    replicationTrustPolicy(),
    replicationRolePolicy(ctx.pairs),
    dryRun,
  );
  await ensureRole(
    iam,
    batchRoleName(activeClient.clientId),
    "One-time backfill of pre-existing objects into the cross-region backup. Cannot delete.",
    batchTrustPolicy(),
    batchRolePolicy(ctx.pairs.map((p) => p.source)),
    dryRun,
  );
  const replicationArn = dryRun ? `arn:aws:iam::${account}:role/${replicationRoleName(activeClient.clientId)}` : replication.arn;

  for (const pair of ctx.pairs) {
    console.log(`\n— ${pair.source} → ${pair.backup}`);
    const s3 = new S3Client({ region: pair.sourceRegion });

    let existing: ReplicationConfiguration | null = null;
    try {
      existing = (await s3.send(new GetBucketReplicationCommand({ Bucket: pair.source, ExpectedBucketOwner: account })))
        .ReplicationConfiguration as ReplicationConfiguration;
    } catch (error) {
      if (errorName(error) !== "ReplicationConfigurationNotFoundError") throw error;
    }

    const state = replicationState(existing, replicationArn, pair.backup);
    if (state.kind === "foreign") {
      // PutBucketReplication replaces the whole configuration.
      blocked += 1;
      console.error(
        `  ✗ already has replication rule(s) this tool did not write: ${state.ruleIds.join(", ")}. ` +
          `Writing ours would delete them. Not changed — review by hand.`,
      );
      continue;
    }

    if (state.kind === "current") {
      console.log("  ✓ replication rule already current");
    } else if (dryRun) {
      console.log(`  • would ${state.kind === "absent" ? "add" : "rewrite"} replication rule "${REPLICATION_RULE_ID}":`);
      console.log(`      whole bucket → ${pair.backup} (${plan.region}), STANDARD storage`);
      console.log(`      delete markers NOT replicated; replication metrics on`);
      if (state.kind === "drifted") for (const d of state.differences) console.log(`      fixes: ${d}`);
    } else {
      await withIamRetry("replication rule", () =>
        s3.send(
          new PutBucketReplicationCommand({
            Bucket: pair.source,
            ExpectedBucketOwner: account,
            ReplicationConfiguration: replicationConfiguration(replicationArn, pair.backup),
          }),
        ),
      );
      console.log("  ✓ replication on — new uploads are now copied automatically");
    }
  }

  /* --------------------------- alerts: topic with nobody subscribed ---- */
  // Metrics are published in the source region, so the topic and alarms live there too.
  const alertRegion = ctx.pairs[0].sourceRegion;
  console.log(`\n— alerts (${alertRegion})`);

  const topicName = alertTopicName(activeClient.clientId);
  let topicArn = `arn:aws:sns:${alertRegion}:${account}:${topicName}`;
  if (dryRun) {
    console.log(`  • would create SNS topic ${topicName} with NO subscribers`);
  } else {
    topicArn =
      (
        await new SNSClient({ region: alertRegion }).send(
          new CreateTopicCommand({ Name: topicName, Tags: [{ ...MANAGED_BY_TAG }] }),
        )
      ).TopicArn ?? topicArn;
    console.log(`  ✓ SNS topic ${topicName} — no subscribers, so nobody is emailed yet`);
  }
  console.log(`  · recorded for later activation: ${plan.alertEmails.join(", ")}`);

  const cloudwatch = new CloudWatchClient({ region: alertRegion });
  for (const pair of ctx.pairs) {
    const name = failureAlarmName(activeClient.clientId, pair.sourceBucketId);
    if (dryRun) {
      console.log(`  • would create alarm ${name}: any failed replication in 5 min → topic`);
      continue;
    }
    await cloudwatch.send(
      new PutMetricAlarmCommand({
        AlarmName: name,
        AlarmDescription: `A file in ${pair.source} failed to copy to the backup bucket ${pair.backup}.`,
        Namespace: "AWS/S3",
        MetricName: "OperationsFailedReplication",
        Dimensions: [
          { Name: "SourceBucket", Value: pair.source },
          { Name: "DestinationBucket", Value: pair.backup },
          { Name: "RuleId", Value: REPLICATION_RULE_ID },
        ],
        Statistic: "Sum",
        Period: 300,
        EvaluationPeriods: 1,
        Threshold: 0,
        ComparisonOperator: "GreaterThanThreshold",
        // No data means nothing was uploaded, not that something broke.
        TreatMissingData: "notBreaching",
        AlarmActions: [topicArn],
        Tags: [{ ...MANAGED_BY_TAG }],
      }),
    );
    console.log(`  ✓ alarm ${name}`);
  }

  return blocked;
}

/* ===================================================================== */
/* step: backfill                                                         */
/* ===================================================================== */

/** Job states in which a backfill is still underway, and starting another would duplicate it. */
const UNFINISHED: JobStatus[] = ["New", "Preparing", "Ready", "Active", "Pausing", "Paused", "Suspended", "Completing"];

async function stepBackfill(ctx: BackupContext, dryRun: boolean) {
  const only = ctx.flag("bucket");
  if (!only && !ctx.has("all")) {
    fail(
      "backfill needs --bucket <source bucket id> or --all. Run one small bucket first " +
        `(e.g. --bucket ${ctx.pairs.at(-1)?.sourceBucketId}), check it with backup:verify, then the rest.`,
    );
  }
  const pairs = only ? ctx.pairs.filter((p) => p.sourceBucketId === only) : ctx.pairs;
  if (pairs.length === 0) fail(`"${only}" is not a bucket in the backup plan.`);

  const iam = new IAMClient({ region: "us-east-1" });
  let batchArn: string | undefined;
  let replicationArn: string | undefined;
  try {
    batchArn = (await iam.send(new GetRoleCommand({ RoleName: batchRoleName(activeClient.clientId) }))).Role?.Arn;
    replicationArn = (await iam.send(new GetRoleCommand({ RoleName: replicationRoleName(activeClient.clientId) })))
      .Role?.Arn;
  } catch {
    fail("The backup IAM roles do not exist yet. Run --step replication first.");
  }
  if (!batchArn || !replicationArn) fail("The backup IAM roles do not exist yet. Run --step replication first.");

  let blocked = 0;
  for (const pair of pairs) {
    console.log(`— ${pair.source} → ${pair.backup}`);
    const s3 = new S3Client({ region: pair.sourceRegion });

    // The backfill replicates *through* the live rule, so it must be correct first.
    let existing: ReplicationConfiguration | null = null;
    try {
      existing = (await s3.send(new GetBucketReplicationCommand({ Bucket: pair.source, ExpectedBucketOwner: ctx.account })))
        .ReplicationConfiguration as ReplicationConfiguration;
    } catch (error) {
      if (errorName(error) !== "ReplicationConfigurationNotFoundError") throw error;
    }
    const problems = replicationRuleProblems(existing, replicationArn, pair.backup);
    if (problems.length > 0) {
      blocked += 1;
      console.error(`  ✗ live replication is not ready: ${problems.join("; ")}. Run --step replication first.`);
      continue;
    }

    const control = new S3ControlClient({ region: pair.sourceRegion });
    const description = `backup backfill ${pair.source} -> ${pair.backup}`;
    const running = (
      await control.send(new ListJobsCommand({ AccountId: ctx.account, JobStatuses: UNFINISHED }))
    ).Jobs?.filter((job) => job.Description === description);

    if (running && running.length > 0) {
      console.log(`  ✓ a backfill is already underway (job ${running[0].JobId}, ${running[0].Status}) — not starting another`);
      continue;
    }

    if (dryRun) {
      console.log(`  • would start an S3 Batch Replication job for every object that has never replicated`);
      console.log(`      (replication status NONE or FAILED), copied through the live rule above`);
      continue;
    }

    const job = await withIamRetry("batch job", () =>
      control.send(
        new CreateJobCommand({
          AccountId: ctx.account,
          ClientRequestToken: randomUUID(),
          Description: description,
          Priority: 10,
          RoleArn: batchArn,
          ConfirmationRequired: false,
          Operation: { S3ReplicateObject: {} },
          // backup:verify is the completeness check, so no report bucket is needed.
          Report: { Enabled: false },
          ManifestGenerator: {
            S3JobManifestGenerator: {
              ExpectedBucketOwner: ctx.account,
              SourceBucket: `arn:aws:s3:::${pair.source}`,
              EnableManifestOutput: false,
              Filter: { EligibleForReplication: true, ObjectReplicationStatuses: ["NONE", "FAILED"] },
            },
          },
        }),
      ),
    );

    console.log(`  ✓ backfill started: job ${job.JobId}`);
    console.log(
      `      progress: aws s3control describe-job --account-id ${ctx.account} ` +
        `--job-id ${job.JobId} --region ${pair.sourceRegion} --profile <profile>`,
    );
  }

  if (!dryRun && blocked === 0) {
    console.log(`\nWhen the job(s) report Complete, run: npm run backup:verify -- --account ${ctx.account}`);
  }
  return blocked;
}

/* ===================================================================== */

async function main() {
  const ctx = await loadBackupContext();
  const dryRun = ctx.has("dry-run");
  const step = ctx.flag("step") as Step | undefined;

  if (!step || !STEPS.includes(step)) {
    fail(`--step is required: one of ${STEPS.join(", ")}, run in that order.`);
  }

  console.log(
    `\n${dryRun ? "DRY RUN — nothing will be changed.\n" : ""}` +
      `Client:  ${activeClient.displayName} (${activeClient.clientId})\n` +
      `Account: ${ctx.account}\n` +
      `Backup:  ${ctx.plan.region}, Object Lock ${ctx.plan.objectLock.mode} ${ctx.plan.objectLock.retentionDays} days\n` +
      `Step:    ${step}\n`,
  );

  const blocked =
    step === "buckets"
      ? await stepBuckets(ctx, dryRun)
      : step === "replication"
        ? await stepReplication(ctx, dryRun)
        : await stepBackfill(ctx, dryRun);

  console.log();
  if (blocked > 0) {
    fail(`${blocked} item(s) were not processed. Nothing partial was left on those — fix the cause above and re-run.`);
  }
  console.log(dryRun ? "Dry run complete. Re-run without --dry-run to apply.\n" : `Step "${step}" complete.\n`);
}

main().catch((error: unknown) => {
  console.error("\nUnexpected failure:", error);
  process.exit(1);
});
