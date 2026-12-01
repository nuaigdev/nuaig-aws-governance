# Cross-region backup and disaster recovery

Every file in Presbyterian Senior Living's three portal buckets is copied,
automatically and continuously, to a second set of buckets in **us-west-2
(Oregon)**. Each copy is physically undeletable by anyone — including the AWS
account root — for its first **180 days**, and is protected by the same
deny-deletion bucket policy as the live buckets after that. Nothing expires.

This document records the decisions behind that, how it works, how to set it
up and check it, and what to do if the backup is ever needed.

- Configuration: `config/backups/presbyterian-senior-living.ts`
- Logic: `amplify/shared/backup.ts` (unit-tested)
- Setup: `npm run backup:setup` · Check: `npm run backup:verify`

---

## Decisions

Made by the client on 2026-12-01. These are PSL's decisions, not Nuaig's; the
reasoning is recorded so they can be revisited knowingly rather than
re-derived.

| Decision | Choice | Notes |
|---|---|---|
| What is backed up | The three portal buckets: `amazon-psl-bucket`, `connectedliving-to-goicon`, `ic-legacy-data-918409590479-us-east-1-an` | `connectedliving-backup` is out of scope. It has no versioning and no bucket policy. |
| Where | us-west-2 (Oregon) | ~3,900 km from the us-east-1 sources. Different power interconnect, different seismic, flood and hurricane exposure. Stays in the US, under the existing AWS BAA. |
| Which account | The same account as the sources (918409590479) | It is PSL's own account. Consequence: see [Limits](#limits). |
| Lock | S3 Object Lock, **compliance** mode, **180 days** | A protection window, not an expiry. See below. |
| Record retention | Not configured here | Record retention is PSL's own obligation. Nothing in this backup ever deletes anything, so it can never undercut it. |
| Restore testing | Not performed | A recorded decision. `backup:verify` is the substitute evidence. See [HIPAA mapping](#hipaa-mapping). |
| Portal connection | None | The portal never reads from or writes to the backup. |
| Failure alerts | `GDay@psl.org`, `SFiadewornu@psl.org`: **recorded, not active** | Nobody is emailed until this is switched on. See [Activating alerts](#activating-alerts). |
| AWS BAA | Signed | Confirmed by the client. |

### What "180 days" means

It is how long each copy is **frozen**, not how long it is kept.

```
copy lands in Oregon
  │
  ├── day 0 ─────────────── day 180 ───────────────────▶ kept indefinitely
  │   cannot be deleted     lock ends. The copy is still there; it is now
  │   by anyone, however    protected by the deny-deletion bucket policy,
  │   much access they      exactly as the live buckets are.
  │   hold
```

It is sized to the realistic threat: a compromised account or a bad script that
goes unnoticed for weeks or months. In compliance mode the period **can be
raised later but never lowered**, so 180 days is the safe starting point.

---

## How it works

1. **Live replication.** Each source bucket has a replication rule. Every new
   object version is copied to its backup bucket by S3 itself, usually within
   minutes. Nobody runs anything, and there is no schedule.
2. **One-time backfill.** Live replication only copies objects written *after*
   it is switched on. The ~211,000 objects already in the buckets are copied
   once by an S3 Batch Replication job.
3. **Deletions are never copied.** The rule disables delete-marker replication,
   and the IAM role that replicates holds **no** `s3:ReplicateDelete`
   permission. A deletion therefore cannot reach the backup, even if someone
   later reconfigured the rule to try. The backup is "everything that has ever
   been in the source", which is what the source holds as long as nothing is
   deleted from it.
4. **The lock applies on arrival.** The backup buckets carry a default retention
   of 180 days in compliance mode. A replica of a source object that has no lock
   of its own receives that default. `backup:verify` samples real replicas to
   confirm it.

```
us-east-1 (live)                           us-west-2 (backup)
amazon-psl-bucket          ── replicate ──▶ psl-backup-amazon-psl-bucket
connectedliving-to-goicon  ── replicate ──▶ psl-backup-connectedliving-to-goicon
ic-legacy-data-...-an      ── replicate ──▶ psl-backup-ic-legacy-data
                             (no deletes)    versioned · Object Lock COMPLIANCE 180d
                                             deny-deletion policy · public access blocked
```

**The portal cannot see the backup.** The backup buckets are deliberately absent
from the client config, which is what every portal IAM policy and the
permissions boundary are generated from. `npm run verify:stack` fails if a
backup bucket name appears anywhere in the portal's infrastructure. The backup
config itself is kept out of `ClientConfig` because that object is bundled into
the browser and served before sign-in; a test fails if app code ever imports it.

### Pre-versioning objects

Both large buckets ran unversioned for months, so nearly every existing object
has the version ID `null`. AWS documentation does not state plainly how Batch
Replication treats these. The backfill therefore runs first on
`connectedliving-to-goicon` (1,915 objects) as a pilot, and `backup:verify` must
pass on it before `amazon-psl-bucket` (~209,000 objects) is started.
`backup:verify` matches these objects on key, checksum and size rather than
version ID. If the pilot shows they do not replicate, the fallback is an S3
Batch Operations copy straight into the backup buckets, which writes nothing to
PSL's buckets.

---

## Setup

Run in this order. Every command takes `--dry-run`, which changes nothing.
Every step is safe to re-run. Use the client's AWS profile.

```bash
export NEXT_PUBLIC_CLIENT_ID=presbyterian-senior-living
ARGS="--account 918409590479 --profile psl"

# 1. Backup buckets. ⚠ Object Lock can never be removed from these buckets.
npm run backup:setup -- $ARGS --step buckets --dry-run
npm run backup:setup -- $ARGS --step buckets

# 2. Replication, IAM roles, alert topic (no subscribers) and failure alarms.
npm run backup:setup -- $ARGS --step replication --dry-run
npm run backup:setup -- $ARGS --step replication

# 3. Backfill: pilot on the small bucket, check it, then the rest.
npm run backup:setup -- $ARGS --step backfill --bucket connectedliving-to-goicon
npm run backup:verify -- $ARGS        # once the job reports Complete
npm run backup:setup -- $ARGS --step backfill --bucket amazon-psl-bucket
npm run backup:setup -- $ARGS --step backfill --bucket intellichief-legacy-data

# 4. Final check.
npm run backup:verify -- $ARGS
```

`--step buckets` refuses to touch an existing bucket whose lock does not match
the plan. Object Lock changes are permanent, so a person decides. `--step
replication` refuses to overwrite a replication rule it did not write.
`PutBucketReplication` replaces the whole configuration, just as
`PutBucketPolicy` does.

## Ongoing checks

- **Automatic:** a CloudWatch alarm per bucket fires if any file fails to
  replicate within a 5-minute window.
- **Monthly, suggested:** `npm run backup:verify -- $ARGS`. It is read-only. It
  re-checks every setting and confirms every source object is in the backup.
  This matters because the alarm counts *failures*. If replication were switched
  off entirely, nothing would fail and the alarm would stay quiet. Only
  `backup:verify` notices that.

## Activating alerts

Not done. The two addresses are recorded in the plan only. Subscribing an
address makes AWS email it a confirmation request **immediately**, so it is a
deliberate step for when PSL is ready:

```bash
TOPIC=arn:aws:sns:us-east-1:918409590479:presbyterian-senior-living-backup-alerts
aws sns subscribe --topic-arn $TOPIC --protocol email --notification-endpoint GDay@psl.org        --profile psl --region us-east-1
aws sns subscribe --topic-arn $TOPIC --protocol email --notification-endpoint SFiadewornu@psl.org --profile psl --region us-east-1
```

Each recipient must click the link in the confirmation email before alerts reach
them. `backup:verify` reports how many subscribers are confirmed.

---

## Restore procedure

The portal is not connected to the backup, so restoring is an administrator
operation in the AWS console or CLI. Nothing here is automated, and nothing
here deletes.

**A file is lost or wrong in a live bucket.** The live buckets are versioned and
deny deletion, so look there first: `aws s3api list-object-versions --bucket
<live> --prefix <key>`. If the version needed is not there, it is in the backup:

```bash
aws s3api list-object-versions --bucket psl-backup-<name> --prefix <key> --region us-west-2 --profile psl
aws s3api copy-object --copy-source "psl-backup-<name>/<key>?versionId=<id>" \
  --bucket <live bucket> --key <key> --profile psl
```

The copy becomes a new version in the live bucket. Nothing in the backup changes.

**us-east-1 is unavailable.** The data is readable in Oregon by an administrator
at once. Serving it through the portal would need the client config pointed at
the backup buckets and a deploy, and those buckets are locked against deletion,
not against reading. That is a deliberate future decision, not a switch. Until
it is made, recovery means reading from Oregon directly.

---

## HIPAA mapping

45 CFR 164.308(a)(7), the contingency plan standard, in force as written. The
January 2025 proposed overhaul of the Security Rule is **not final**, and its
anticipated date is July 2027. It would remove the "addressable" category and
add a 72-hour restoration requirement, so it should be reviewed when it lands.

| Specification | Status | How it is met |
|---|---|---|
| (A) Data backup plan | Required | This backup: retrievable exact copies of every object version, in a second region. |
| (B) Disaster recovery plan | Required | [Restore procedure](#restore-procedure) above. |
| (C) Emergency mode operation plan | Required | The portal is not connected to the backup. During a regional outage, data is read from Oregon directly, as above. A client decision. |
| (D) Testing and revision | Addressable | Client decision: no restore testing. Substitute evidence: `backup:verify` proves every setting and every object, read-only. Recorded here so the decision is documented, not silent. |
| (E) Applications and data criticality analysis | Addressable | All three buckets are treated as equally critical and backed up identically. |

Encryption at rest is SSE-S3 (AES-256), matching the source buckets. KMS was
previously ruled out of scope for this client.

## Limits

Stated plainly, so nobody assumes more than is there.

- **Same account.** The 180-day lock protects recent copies from anyone,
  including a compromised administrator. Copies older than 180 days are
  protected by the bucket policy, which an administrator could edit. A separate
  backup account would close this; the client chose the same account.
- **Replication can be switched off** by anyone with administrator access to the
  account. Copies already made stay put and stay locked, but new files would
  stop being backed up. The alarm would not notice; `backup:verify` would.
- **Corruption is copied.** If a file is overwritten with bad content, the bad
  version is replicated too, but so was every earlier version. Recovery is
  choosing the right version, as in the restore procedure.

## Cost

About 10.5 GB across ~211,000 objects. Estimates, to be confirmed against the
AWS calculator:

- **One-time:** about $2–5 (batch job, request charges and inter-region transfer).
- **Ongoing:** about $1–2 a month (Oregon storage, plus replication of new uploads).
- **Object Lock:** no charge.

The IntelliChief legacy migration will add to storage in proportion to its size.
