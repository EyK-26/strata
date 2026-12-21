"""Summarize complete same-runner comparisons without pooling percentile estimates."""
import json
import statistics
import sys
from collections import defaultdict

versions = ("12.0.1", "13.0.0", "candidate")
workloads = defaultdict(lambda: defaultdict(dict))
with open(sys.argv[1], encoding="utf-8") as source:
    for line in source:
        row = json.loads(line)
        group = workloads[row["name"]][row["version"]]
        if row["round"] in group:
            raise ValueError("Duplicate round")
        group[row["round"]] = row

if len(workloads) != 13:
    raise ValueError("Incomplete workload set")

print("### Commerce · median of three rounds")
print("Durations in ms. Outbox rates count deliveries. Outbox percentiles include backlog wait.")
print("Contention counts groups of four requests. CPU includes the local client and observer.\n")
print("| Workload | Version | Ops/s | p50 | p95 | p99 | SQL/op | Tx control/op | Settings/op | SQL ms/op | CPU ms/op | RSS MiB | Active/total peak | Max loop lag |")
print("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
for name, batches in workloads.items():
    for version in versions:
        rounds = batches[version]
        if set(rounds) != {1, 2, 3}:
            raise ValueError(f"Incomplete rounds for {name} {version}")
        rows = list(rounds.values())
        drain = name == "outbox-drain"
        for row in rows:
            if row.get("deliveries", row["n"]) != 120:
                raise ValueError("Expected 120 observations")
            if drain:
                for key in ("sqlPerOp", "transactionStatementsPerOp", "settingStatementsPerOp", "sqlExecMsPerOp", "cpuUsPerOp"):
                    row[key] /= row["deliveries"]

        def mid(key):
            return statistics.median(row[key] for row in rows)

        rate = mid("deliveriesPerSecond" if drain else "perSecond")
        prefix = "dispatchP" if drain else "p"
        times = " | ".join(f"{mid(prefix + q):.2f}" for q in ("50", "95", "99"))
        print(f"| {name} | {rows[0]['installed']} | {rate:.1f} | {times} | "
              f"{mid('sqlPerOp'):.1f} | "
              f"{mid('transactionStatementsPerOp'):.1f} | {mid('settingStatementsPerOp'):.1f} | "
              f"{mid('sqlExecMsPerOp'):.2f} | {mid('cpuUsPerOp') / 1000:.2f} | "
              f"{mid('rssBytes') / 1048576:.1f} | {mid('maxActive')}/{mid('maxConnections')} | "
              f"{mid('maxLagMs'):.2f} |")
