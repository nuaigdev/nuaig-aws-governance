import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  REPLICATION_RULE_ID,
  alertTopicName,
  batchRoleName,
  batchRolePolicy,
  failureAlarmName,
  objectLockProblems,
  reconcile,
  replicationConfiguration,
  replicationRoleName,
  replicationRolePolicy,
  replicationRuleProblems,
  replicationState,
  type ObjectVersion,
} from "./backup";

const ROLE = "arn:aws:iam::123456789012:role/acme-backup-replication";
const PAIRS = [
  { source: "acme-documents", backup: "acme-backup-documents" },
  { source: "acme-clinical", backup: "acme-backup-clinical" },
];

function actionsIn(policy: { Statement: { Action?: string | string[] }[] }): string[] {
  return policy.Statement.flatMap((s) => (typeof s.Action === "string" ? [s.Action] : (s.Action ?? [])));
}

describe("replicationRolePolicy", () => {
  it("can never carry a deletion into the backup", () => {
    // The rule also disables delete-marker replication, but a setting can be
    // flipped. Without this permission S3 is unable to replicate a delete.
    const actions = actionsIn(replicationRolePolicy(PAIRS));
    assert.ok(!actions.includes("s3:ReplicateDelete"));
    assert.ok(!actions.some((a) => a.includes("Delete")), `found a delete action: ${actions.join(", ")}`);
  });

  it("grants no wildcard action", () => {
    for (const action of actionsIn(replicationRolePolicy(PAIRS))) {
      assert.ok(!action.includes("*"), `${action} is a wildcard`);
    }
  });

  it("writes only into the backup buckets and only reads from the sources", () => {
    const policy = replicationRolePolicy(PAIRS);
    const write = policy.Statement.find((s) => s.Sid === "WriteReplicasOnly");
    assert.deepEqual(write?.Resource, [
      "arn:aws:s3:::acme-backup-documents/*",
      "arn:aws:s3:::acme-backup-clinical/*",
    ]);

    for (const statement of policy.Statement.filter((s) => s.Sid !== "WriteReplicasOnly")) {
      const resources = [statement.Resource ?? []].flat();
      assert.ok(resources.every((r) => !r.includes("acme-backup-")), `${statement.Sid} touches a backup bucket`);
    }
  });
});

describe("batchRolePolicy", () => {
  it("never touches the backup buckets and grants no delete", () => {
    const policy = batchRolePolicy(["acme-documents"]);
    const blob = JSON.stringify(policy);
    assert.ok(!blob.includes("backup"));
    assert.ok(!actionsIn(policy).some((a) => a.includes("Delete")));
  });
});

describe("replicationConfiguration", () => {
  const config = replicationConfiguration(ROLE, "acme-backup-documents");
  const rule = config.Rules[0];

  it("does not replicate delete markers", () => {
    assert.equal(rule.DeleteMarkerReplication?.Status, "Disabled");
  });

  it("covers the whole bucket rather than a prefix", () => {
    assert.deepEqual(rule.Filter, {});
    assert.equal(rule.Prefix, undefined);
  });

  it("replicates into the named backup bucket as the given role", () => {
    assert.equal(config.Role, ROLE);
    assert.equal(rule.Destination?.Bucket, "arn:aws:s3:::acme-backup-documents");
    assert.equal(rule.Status, "Enabled");
  });

  it("enables metrics so failures can raise an alarm", () => {
    assert.equal(rule.Destination?.Metrics?.Status, "Enabled");
  });

  it("sets no event threshold, which S3 rejects without Replication Time Control", () => {
    assert.equal((rule.Destination?.Metrics as Record<string, unknown>).EventThreshold, undefined);
    assert.equal((rule.Destination as Record<string, unknown>).ReplicationTime, undefined);
  });

  it("is judged correct by its own checker", () => {
    assert.deepEqual(replicationRuleProblems(config, ROLE, "acme-backup-documents"), []);
  });
});

describe("replicationState", () => {
  it("treats a bucket with no replication as safe to configure", () => {
    assert.deepEqual(replicationState(null, ROLE, "acme-backup-documents"), { kind: "absent" });
    assert.deepEqual(replicationState({ Rules: [] }, ROLE, "acme-backup-documents"), { kind: "absent" });
  });

  it("recognises its own rule as current", () => {
    const ours = replicationConfiguration(ROLE, "acme-backup-documents");
    assert.deepEqual(replicationState(ours, ROLE, "acme-backup-documents"), { kind: "current" });
  });

  it("refuses to overwrite a rule it did not write", () => {
    // PutBucketReplication replaces the whole configuration; merging blind
    // would silently remove someone else's replication.
    const theirs = { Role: ROLE, Rules: [{ ID: "client-dr-to-ohio", Status: "Enabled" }] };
    const state = replicationState(theirs, ROLE, "acme-backup-documents");
    assert.equal(state.kind, "foreign");
    assert.deepEqual(state.kind === "foreign" && state.ruleIds, ["client-dr-to-ohio"]);
  });

  it("flags its own rule as drifted when deletes would be replicated", () => {
    const ours = replicationConfiguration(ROLE, "acme-backup-documents");
    const drifted = { ...ours, Rules: [{ ...ours.Rules[0], DeleteMarkerReplication: { Status: "Enabled" } }] };
    const state = replicationState(drifted, ROLE, "acme-backup-documents");
    assert.equal(state.kind, "drifted");
    assert.ok(state.kind === "drifted" && state.differences.some((d) => d.includes("delete markers")));
  });
});

describe("replicationRuleProblems", () => {
  it("reports a prefix filter, because part of the bucket would go unprotected", () => {
    const ours = replicationConfiguration(ROLE, "acme-backup-documents");
    const scoped = { ...ours, Rules: [{ ...ours.Rules[0], Filter: { Prefix: "2024/" } }] };
    assert.ok(
      replicationRuleProblems(scoped, ROLE, "acme-backup-documents").some((p) => p.includes("filtered")),
    );
  });

  it("reports a missing rule", () => {
    assert.deepEqual(replicationRuleProblems(null, ROLE, "acme-backup-documents"), [
      "no backup replication rule",
    ]);
  });

  it("reports the wrong destination", () => {
    const wrong = replicationConfiguration(ROLE, "somewhere-else");
    assert.ok(
      replicationRuleProblems(wrong, ROLE, "acme-backup-documents").some((p) => p.includes("replicates to")),
    );
  });
});

describe("objectLockProblems", () => {
  const good = {
    ObjectLockEnabled: "Enabled",
    Rule: { DefaultRetention: { Mode: "COMPLIANCE", Days: 180 } },
  };

  it("accepts exactly the planned lock", () => {
    assert.deepEqual(objectLockProblems(good, "COMPLIANCE", 180), []);
  });

  it("reports a bucket without Object Lock", () => {
    assert.deepEqual(objectLockProblems(null, "COMPLIANCE", 180), ["Object Lock is not enabled"]);
  });

  it("reports a lock with no default, since replicas would land unlocked", () => {
    const problems = objectLockProblems({ ObjectLockEnabled: "Enabled" }, "COMPLIANCE", 180);
    assert.ok(problems[0].includes("unlocked"));
  });

  it("reports governance mode, which the same credentials could bypass", () => {
    const governance = { ...good, Rule: { DefaultRetention: { Mode: "GOVERNANCE", Days: 180 } } };
    assert.ok(objectLockProblems(governance, "COMPLIANCE", 180).some((p) => p.includes("GOVERNANCE")));
  });

  it("reports a longer retention than planned, because compliance mode cannot bring it back down", () => {
    const longer = { ...good, Rule: { DefaultRetention: { Mode: "COMPLIANCE", Years: 7 } } };
    assert.equal(objectLockProblems(longer, "COMPLIANCE", 180).length, 1);
  });
});

describe("names", () => {
  it("fit the IAM 64-character role name limit for a long client id", () => {
    const longClient = "presbyterian-senior-living";
    assert.ok(replicationRoleName(longClient).length <= 64);
    assert.ok(batchRoleName(longClient).length <= 64);
    assert.ok(alertTopicName(longClient).length <= 256);
    assert.ok(failureAlarmName(longClient, "connectedliving-to-goicon").length <= 255);
  });

  it("use a stable rule id so re-running updates in place", () => {
    assert.equal(replicationConfiguration(ROLE, "b").Rules[0].ID, REPLICATION_RULE_ID);
  });
});

describe("reconcile", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const old = new Date("2026-11-01T00:00:00Z");
  const HOUR = 60 * 60 * 1000;

  const v = (key: string, versionId: string, etag: string, size: number, lastModified = old): ObjectVersion => ({
    key,
    versionId,
    etag,
    size,
    lastModified,
  });

  it("matches versioned objects by version id", () => {
    const result = reconcile([v("a.pdf", "v1", "e1", 10)], [v("a.pdf", "v1", "e1", 10)], now, HOUR);
    assert.equal(result.matched, 1);
    assert.equal(result.missing, 0);
  });

  it("matches pre-versioning objects by content, whatever version id the replica got", () => {
    // Nearly every object in the client's buckets predates versioning. Matching
    // on id alone would report a complete backup as almost entirely missing.
    const result = reconcile(
      [v("old.pdf", "null", "abc", 42)],
      [v("old.pdf", "3HL4kqtJlcpXroDTDmJ", "abc", 42)],
      now,
      HOUR,
    );
    assert.equal(result.matched, 1);
    assert.equal(result.missing, 0);
  });

  it("does not let one replica satisfy two source versions", () => {
    const result = reconcile(
      [v("x.pdf", "null", "same", 5), v("x.pdf", "v2", "same", 5)],
      [v("x.pdf", "r1", "same", 5)],
      now,
      HOUR,
    );
    assert.equal(result.matched, 1);
    assert.equal(result.missing, 1);
  });

  it("gives a replica to the version that owns it before matching anything by content", () => {
    // Source order puts the pre-versioning object first. A single pass would
    // let it take r-v2 by checksum and then report v2 itself as missing.
    const result = reconcile(
      [v("x.pdf", "null", "same", 5), v("x.pdf", "v2", "same", 5)],
      [v("x.pdf", "v2", "same", 5), v("x.pdf", "r-null", "same", 5)],
      now,
      HOUR,
    );
    assert.equal(result.matched, 2);
    assert.equal(result.missing, 0);
  });

  it("separates a recent upload still replicating from one that should have arrived", () => {
    const recent = new Date(now.getTime() - 5 * 60 * 1000);
    const result = reconcile(
      [v("new.pdf", "v9", "e", 1, recent), v("lost.pdf", "v1", "e", 1)],
      [],
      now,
      HOUR,
    );
    assert.equal(result.inFlight, 1);
    assert.equal(result.missing, 1);
    assert.deepEqual(result.missingSample, ["lost.pdf (v1)"]);
  });

  it("counts a same-size copy with a different checksum separately, not as a full match", () => {
    const result = reconcile([v("big.bin", "null", "multipart-5", 9)], [v("big.bin", "r", "single", 9)], now, HOUR);
    assert.equal(result.matched, 0);
    assert.equal(result.matchedBySizeOnly, 1);
  });

  it("reports objects the backup holds that the source no longer does", () => {
    const result = reconcile([], [v("kept.pdf", "r1", "e", 1)], now, HOUR);
    assert.equal(result.onlyInBackup, 1);
    assert.deepEqual(result.onlyInBackupSample, ["kept.pdf"]);
  });
});
