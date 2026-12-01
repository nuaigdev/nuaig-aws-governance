import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { BackupPlanError, backupPlanFor, validateBackupPlan, type BackupPlan } from "./backup";
import { clientConfig as psl } from "./clients/presbyterian-senior-living";
import type { ClientConfig } from "./types";

const client = {
  clientId: "acme",
  displayName: "Acme",
  bucketProvisioning: "existing",
  portalUrl: "https://example.com",
  timeZone: "America/New_York",
  buckets: [
    { id: "docs", label: "Docs", bucketName: "acme-docs", description: "", sensitivity: "standard" },
    { id: "pii", label: "PII", bucketName: "acme-pii", description: "", sensitivity: "sensitive" },
  ],
  groups: [],
} satisfies ClientConfig;

const plan: BackupPlan = {
  clientId: "acme",
  region: "us-west-2",
  objectLock: { mode: "COMPLIANCE", retentionDays: 180 },
  alertEmails: ["ops@acme.example"],
  buckets: [
    { sourceBucketId: "docs", backupBucketName: "acme-backup-docs" },
    { sourceBucketId: "pii", backupBucketName: "acme-backup-pii" },
  ],
};

function problemsOf(candidate: BackupPlan): string {
  try {
    validateBackupPlan(candidate, client);
    return "";
  } catch (error) {
    assert.ok(error instanceof BackupPlanError);
    return error.message;
  }
}

describe("validateBackupPlan", () => {
  it("accepts a well-formed plan", () => {
    assert.equal(problemsOf(plan), "");
  });

  it("refuses a backup bucket that is also a portal bucket", () => {
    // It would sit inside the permissions boundary and be reachable by portal users.
    const leaky = { ...plan, buckets: [{ sourceBucketId: "docs", backupBucketName: "acme-pii" }] };
    assert.match(problemsOf(leaky), /is a portal bucket/);
  });

  it("refuses a source that is not in the client config", () => {
    const stray = { ...plan, buckets: [{ sourceBucketId: "ghost", backupBucketName: "acme-backup-ghost" }] };
    assert.match(problemsOf(stray), /not a bucket in the client config/);
  });

  it("refuses the same backup bucket for two sources", () => {
    const shared = {
      ...plan,
      buckets: [
        { sourceBucketId: "docs", backupBucketName: "acme-backup" },
        { sourceBucketId: "pii", backupBucketName: "acme-backup" },
      ],
    };
    assert.match(problemsOf(shared), /used twice/);
  });

  it("refuses an S3-illegal bucket name and a non-region", () => {
    const bad = {
      ...plan,
      region: "oregon",
      buckets: [{ sourceBucketId: "docs", backupBucketName: "Acme_Backup" }],
    };
    const message = problemsOf(bad);
    assert.match(message, /not a legal S3 bucket name/);
    assert.match(message, /not an AWS region/);
  });

  it("refuses a retention that is not a positive whole number of days", () => {
    assert.match(problemsOf({ ...plan, objectLock: { mode: "COMPLIANCE", retentionDays: 0 } }), /retentionDays/);
    assert.match(problemsOf({ ...plan, objectLock: { mode: "COMPLIANCE", retentionDays: 1.5 } }), /retentionDays/);
  });

  it("refuses a plan written for a different client", () => {
    assert.match(problemsOf({ ...plan, clientId: "someone-else" }), /active client is "acme"/);
  });
});

describe("Presbyterian Senior Living backup plan", () => {
  const pslPlan = backupPlanFor(psl);

  it("validates against the real client config", () => {
    assert.ok(pslPlan);
  });

  it("backs up exactly the three portal buckets, in Oregon, with a 180-day compliance lock", () => {
    assert.deepEqual(
      pslPlan?.buckets.map((b) => b.sourceBucketId).sort(),
      ["amazon-psl-bucket", "connectedliving-to-goicon", "intellichief-legacy-data"],
    );
    assert.equal(pslPlan?.region, "us-west-2");
    assert.deepEqual(pslPlan?.objectLock, { mode: "COMPLIANCE", retentionDays: 180 });
  });

  it("covers every bucket the portal exposes, so none is left without a backup", () => {
    const covered = new Set(pslPlan?.buckets.map((b) => b.sourceBucketId));
    for (const bucket of psl.buckets) {
      assert.ok(covered.has(bucket.id), `${bucket.id} is in the portal but not backed up`);
    }
  });
});

describe("backup config stays out of the deployed app", () => {
  /**
   * `ClientConfig` is bundled into the browser and served before sign-in. The
   * backup plan names the backup buckets and the client staff alerted on
   * failure — neither belongs on a public page. Only `scripts/` may load it.
   */
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (entry === "node_modules" || entry.startsWith(".")) return [];
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.(ts|tsx|js|mjs)$/.test(entry) ? [path] : [];
    });
  }

  it("is not imported anywhere under src/ or amplify/", () => {
    const offenders = [...sourceFiles("src"), ...sourceFiles("amplify")].filter((file) =>
      /from\s+["'][^"']*config\/(backup|backups\/)/.test(readFileSync(file, "utf8")),
    );
    assert.deepEqual(offenders, []);
  });
});
