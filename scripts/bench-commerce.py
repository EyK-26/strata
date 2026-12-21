"""Validate complete balanced runs. Compare paired rounds, never pooled percentiles."""
import json
import math
from statistics import median
import sys


def plan(quick, wire):
    """Independent sample and concurrency contract for every reported case."""
    n = 4 if quick else 20 if wire is not None else 120
    cases = {}

    def add(group, names, concurrency=4, limit=n):
        for name in names.split():
            cases[group, name] = (min(n, limit), concurrency)

    add("shop", """anonymous-hit public-login-ssr session-catalog-ssr products detail
        workspace-alternation cache-hit cache-session-hit cache-miss form-invalid
        checkout checkout-duplicate""")
    add("shop", "cache-hit-serial cache-contention cache-refill", 1)
    add("shop", "cache-hit-parallel", min(n, 12))
    extra = "shop" if wire is not None else "contention"
    add(extra, "checkout-serial", 1)
    add(extra, "checkout-distributed")
    add(extra, "checkout-mixed", min(n, 8))
    if wire is not None:
        return cases

    add("none", "anonymous-hit token-hit session-hit")
    add("shop", "outbox-drain outbox-injected-drain outbox-idle redis-shutdown", 1, 1)
    add("shop", "outbox-publish outbox-steady", 4, 12)
    add("shop", "redis-job redis-completion", 1)
    add("shop", "redis-retry redis-lease", 4, 4)
    add("shop", """redis-dispatch redis-bounded redis-tenant-db soak-warmup
        soak-interval-1 soak-interval-2 soak-interval-3""")
    add("components", """multipart-64k multipart-4k ssr-public-home ssr-dashboard
        ssr-product-detail ssr-catalog-20 established-browser-authentication
        established-api-authentication authenticated-request-admission auth-account-lookup
        auth-workspace-membership auth-session-establishment auth-token-persistence
        auth-response-construction""")
    add("components", "multipart-1m", 4, 48)
    add("components", "multipart-4m file-image-thumbnail", 4, 24)
    add("components", "ssr-catalog-1000", 4, 40)
    add("components", "ssr-layout workspace-selection", 1)
    add("components", """browser-password-sign-in api-password-token-issuance
        native-password-hash native-password-verify auth-password-workflow""", 2, 12)
    for size in (1, 20, 100, 1000):
        limit = 40 if size == 1000 else n
        if size != 100:
            for stage in ("react", "view", "response", "native-response"):
                add("components", f"ssr-{stage}-{size}", 1, limit)
        for stage in """native native-values session projection models related
            native-related-resource related-resource native-paginate paginate construct
            compile convert hydrate cast serialize resource""".split():
            add("components", f"orm-{stage}-{size}", 1, limit)
    for stage in """request-stream-setup guarded-stream-setup request-stream-read
        guarded-stream-read request-bytes request-arraybuffer request-formdata
        extract blob-bytes blob-arraybuffer-view native-file-read local-file-delivery
        digest-and-response""".split():
        add("components", f"file-{stage}-64k")
    for stage in ("guarded-formdata", "streaming-multipart", "native-write", "local-write-stream"):
        add("components", f"file-{stage}-64k")
        add("components", f"file-{stage}-4m", 4, 24)
    return cases


def require(condition, label):
    if not condition:
        raise ValueError(f"Invalid or incomplete comparison at {label}")


def validate(rows):
    require(rows, "empty input")
    first = rows[0]
    quick, wire, fixed = first["quick"], first["wire"], first["fixed"]
    require(type(quick) is bool and type(fixed) is bool, "mode")
    require(wire is None or (type(wire) is int and wire >= 0), "wire delay")
    expected = plan(quick, wire)
    groups = ["shop"] if wire is not None else ["shop", "contention", "components", "none"]
    order = ("14.0.0", "candidate")
    rounds = 1 if quick else 4
    labels = [(i, version, group) for i in range(1, rounds + 1)
              for version in (order if i % 2 else order[::-1]) for group in groups]
    blocks = []
    paired = {key: {} for key in expected}
    candidate = next((r["installed"] for r in rows if r["version"] == "candidate"), None)
    require(candidate == "14.1.0" or (quick and candidate == "14.0.0"), "candidate version")
    for row in rows:
        key = row["group"], row["name"]
        label = row["round"], row["version"], row["group"]
        if not blocks or label != blocks[-1]:
            blocks.append(label)
        require(key in expected and expected[key] == (row["n"], row["concurrency"]), key)
        require(row["tenancy"] == ("none" if key[0] == "none" else "rls"), key)
        require((row["quick"], row["wire"], row["fixed"]) == (quick, wire, fixed), label)
        require(row["installed"] == (candidate if row["version"] == "candidate" else "14.0.0"), key)
        fields = """ms perSecond p50 p95 maxMs sqlPerOp sqlExecMsPerOp transactionStatementsPerOp
            settingStatementsPerOp cpuUsPerOp rssBytes peakHeap peakExternal maxActive maxIdle
            maxBlocked maxConnections maxLagMs httpAcquiredPerOp httpReleasedPerOp
            httpWaitMsPerOp httpPending httpInflight stockMsPerOp orderMsPerOp eventMsPerOp"""
        if wire is not None:
            fields += " exchangesPerOp connectionsOpened"
        if key[1].startswith("redis-"):
            fields += " redisServerCpuUsPerOp redisEvalPerOp redisXackPerOp redisXaddPerOp"
        if key[1] in ("outbox-drain", "outbox-injected-drain", "outbox-steady"):
            fields += " deliveriesPerSecond"
            count = (4 if quick else 120) if key[1] == "outbox-drain" else (8 if quick else 24)
            require(row["deliveries"] == count and row["outboxSql"]["acknowledgements"] == count, key)
        if key[1] == "soak-interval-3":
            end = row["afterDrain"]
            require(end["postgres"]["total"] == 0 and all(
                not o["retainedResources"] and o["cleanup"] == "clean" for o in end["owners"]), key)
        for field in fields.split():
            x = row[field]
            require(type(x) in (float, int) and math.isfinite(x) and x >= 0, (key, field))
        require(0 <= row["p50"] <= row["p95"] <= row["maxMs"] and row["ms"] > 0, key)
        require(math.isclose(row["perSecond"] * row["ms"], 1000 * row["n"]), key)
        require(label[:2] not in paired[key], ("duplicate", key))
        paired[key][label[:2]] = row
    require(blocks == labels and len(rows) == rounds * 2 * len(expected), "round order or cases")
    return paired


def summarize(rows):
    paired = validate(rows)
    first = rows[0]
    prefix = "Smoke only" if first["quick"] else "Medians of four balanced rounds"
    print(f"### {prefix} · PostgreSQL relay delay {first['wire']} ms" if first["wire"] is not None
          else f"### {prefix} · direct PostgreSQL")
    print("Each cell shows published → packed. Rate change is the median and range of paired changes.")
    print("Times in ms. CPU includes the client. RSS is process peak MiB. Drains use deliveries/s,")
    print("cost per delivery and batch time. Contention uses groups of four requests. A refill includes invalidation.")
    print("A dash suppresses tails below 100 samples and missing wire measurements.\n")
    print("| Case | n × rounds | Ops/s | Paired % [range] | p50 | p95 | SQL | Tx | Settings | Cycles | CPU | RSS |")
    print("|---|" + "---:|" * 11)
    for (group, name), pairs in paired.items():
        count = len(pairs) // 2
        batches = [[pairs[i, v] for i in range(1, count + 1)] for v in ("14.0.0", "candidate")]
        drain = name in ("outbox-drain", "outbox-injected-drain")
        n = batches[0][0]["deliveries" if drain else "n"]
        rate = "deliveriesPerSecond" if drain else "perSecond"
        changes = [100 * (b[rate] / a[rate] - 1) for a, b in zip(*batches)]

        def both(field, divisor=1, digits=2):
            return " → ".join(f"{median(r[field] for r in batch) / divisor:.{digits}f}" for batch in batches)

        units = n if drain else 1
        tail = both("p95") if n >= 100 and not drain else "–"
        cycles = both("exchangesPerOp") if first["wire"] is not None else "–"
        delta = f"{median(changes):+.1f} [{min(changes):+.1f}, {max(changes):+.1f}]"
        print(f"| {group}/{name} | {n} × {count} | {both(rate, 1, 1)} | {delta} | "
              f"{both('p50')} | {tail} | {both('sqlPerOp', units)} | "
              f"{both('transactionStatementsPerOp', units)} | {both('settingStatementsPerOp', units)} | "
              f"{cycles} | {both('cpuUsPerOp', units * 1000, 3)} | {both('rssBytes', 1048576, 1)} |")


    print("\n### Scope and worker observations")
    for group, name in paired:
        if group != "shop" or name not in ("cache-hit", "checkout", "cache-session-hit",
                "outbox-drain", "outbox-steady", "redis-bounded", "redis-tenant-db",
                "redis-job", "redis-lease", "soak-interval-3"):
            continue
        selected = paired[group, name]
        for version in ("14.0.0", "candidate"):
            batch = [row for (_, v), row in selected.items() if v == version]
            def mid(*keys):
                def metric(row):
                    for key in keys:
                        row = row[key]
                    return row
                values = list(map(metric, batch))
                return None if None in values else round(median(values), 3)
            if name.startswith("outbox"):
                info = {key: mid("outboxSql", key) for key in
                        ("standaloneclockreads", "leasereads", "acknowledgements", "claimms", "ackms")}
                if name == "outbox-steady":
                    info.update(eventToAckMs=mid("persistedEventToAckMs", "p50"),
                                listenerMs=mid("listenerBodyMs", "p50"))
                else:
                    info.update(backlogWaitMs=mid("dispatchP50"))
            elif name.startswith("redis"):
                info = {key: mid(key) for key in ("redisXaddPerOp", "redisXackPerOp", "redisEvalPerOp",
                        "redisXclaimPerOp", "redisXautoclaimPerOp", "redisServerCpuUsPerOp")}
                info.update(admissionMs=mid("admissionToHandlerMs", "p50"))
            elif name.startswith("soak"):
                info = {key: mid("afterDrain", key) for key in ("rss", "heapUsed", "external",
                        "redisServerClientsIncludingObserver", "openFileDescriptors")}
                info.update(pg=mid("afterDrain", "postgres", "total"))
            else:
                info = {key: mid(key) for key in ("httpAcquiredPerOp", "httpReleasedPerOp",
                    "httpWaitMsPerOp", "stockMsPerOp", "orderMsPerOp", "eventMsPerOp",
                    "sqlExecMsPerOp", "maxBlocked", "maxActive", "maxIdle", "maxConnections", "maxLagMs")}
            print(f"- {name} {version} `{json.dumps(info)}`")


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as source:
        summarize([json.loads(line) for line in source])
