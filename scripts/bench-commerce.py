"""Validate complete balanced runs. Compare paired rounds, never pooled percentiles."""
import json
import math
import re
from collections import Counter
from statistics import median
import sys


RUNTIME_PACKAGES = {"@getstrata/core", "@getstrata/bootstrap", "@getstrata/cli"}
GENERATOR_PACKAGES = {"@getstrata/starter", "create-strata"}
PERSISTENCE_CALLS = {"root-transaction": 2, "nested-savepoint": 2, "primary-key": 1, "model-selection": 0}


def plan(quick, wire, shop_only):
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
    add("shop", " ".join(PERSISTENCE_CALLS), 1)
    extra = "shop" if wire is not None else "contention"
    add(extra, "checkout-serial", 1)
    add(extra, "checkout-distributed")
    add(extra, "checkout-mixed", min(n, 8))
    if wire is not None:
        return cases

    cases["shop", "sustained-catalog"] = (4 if quick else 1000, 4)
    add("shop", "outbox-drain outbox-injected-drain outbox-idle redis-shutdown", 1, 1)
    add("shop", "outbox-publish outbox-steady", 4, 12)
    add("shop", "redis-job redis-completion", 1)
    add("shop", "redis-retry redis-lease", 4, 4)
    add("shop", """redis-dispatch redis-bounded redis-tenant-db soak-warmup
        soak-interval-1 soak-interval-2 soak-interval-3""")
    if shop_only:
        return cases

    add("none", "anonymous-hit token-hit session-hit")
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


def stable_version(value):
    return isinstance(value, str) and re.fullmatch(r"(?:0|[1-9][0-9]{0,15})(?:\.(?:0|[1-9][0-9]{0,15})){2}", value) and all(
        int(part) <= 2**53 - 1 for part in value.split("."))


def validate(rows):
    require(rows, "empty input")
    first = rows[0]
    mode_fields = ("quick", "wire", "fixed", "shopOnly", "comparison", "baselineRelease", "candidateRelease")
    mode = tuple(first[key] for key in mode_fields)
    quick, wire, fixed, shop_only, comparison, baseline, candidate = mode
    require(all(type(flag) is bool for flag in (quick, fixed, shop_only)), "mode")
    require(wire is None or (type(wire) is int and 0 <= wire <= 2**53 - 1), "wire delay")
    require(comparison in ("application", "explicit", "selection", "same-version"), "comparison")
    require(not fixed or comparison == "explicit", "fixed source requires explicit comparison")
    require(stable_version(baseline) and stable_version(candidate), "package versions")
    expected = plan(quick, wire, shop_only)
    groups = ["shop"] if wire is not None else ["shop", "contention"]
    if wire is None and not shop_only:
        groups += ["components", "none"]
    order = ("A", "B")
    rounds = 1 if quick else 4
    labels = [(i, side, group) for i in range(1, rounds + 1)
              for side in (order if i % 2 else order[::-1]) for group in groups]
    blocks = []
    paired = {key: {} for key in expected}
    evidence = {}
    for row in rows:
        key = row["group"], row["name"]
        side = row["side"]
        require(side in order, "comparison side")
        require(type(row["round"]) is int, "round number")
        label = row["round"], side, row["group"]
        if not blocks or label != blocks[-1]:
            blocks.append(label)
        require(type(row["n"]) is int and type(row["concurrency"]) is int
                and key in expected and expected[key] == (row["n"], row["concurrency"]), key)
        require(row["tenancy"] == ("none" if key[0] == "none" else "rls"), key)
        require(all(type(row[field]) is type(value) and row[field] == value
                    for field, value in zip(mode_fields, mode)), label)
        packed = comparison == "selection" or (side == "B" and comparison != "same-version")
        packed_generator = packed and not fixed
        require(row["installed"] == (candidate if packed else baseline), (label, "installed version"))
        require(row["source"] == ("packed" if packed else "registry"), (label, "package source"))
        require(row["generatorVersion"] == (candidate if packed_generator else baseline), (label, "generator version"))
        require(row["generatorSource"] == ("packed" if packed_generator else "registry"), (label, "generator source"))
        api = "static" if side == "B" and comparison in ("application", "selection") else "explicit"
        require(row["modelApi"] == api, (label, "model API"))
        artifacts = row["packages"]
        require(isinstance(artifacts, dict) and artifacts.keys() == RUNTIME_PACKAGES | GENERATOR_PACKAGES
                and all(isinstance(value, str) and re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==", value)
                        for value in artifacts.values()), (label, "package integrity"))
        require(evidence.setdefault(side, artifacts) == artifacts, (label, "package set changed"))
        if key[1] in PERSISTENCE_CALLS:
            require(row["sqlPerOp"] == PERSISTENCE_CALLS[key[1]], (key, "SQL statements"))
        if key[1] == "model-selection":
            require(row["operationsPerSample"] == 250, (key, "batch size"))
        fields = """ms perSecond p50 p95 p99 maxMs sqlPerOp sqlExecMsPerOp transactionStatementsPerOp
            settingStatementsPerOp cpuUsPerOp rssBytes peakHeap peakExternal maxActive maxIdle
            maxBlocked maxConnections maxLagMs httpAcquiredPerOp httpReleasedPerOp
            httpWaitMsPerOp httpPending httpInflight stockMsPerOp orderMsPerOp eventMsPerOp"""
        if wire is not None:
            fields += " exchangesPerOp connectionsOpened"
        if key[1].startswith("redis-"):
            fields += " redisServerCpuUsPerOp redisEvalPerOp redisXackPerOp redisXaddPerOp"
        if key[1] in ("redis-tenant-db", "redis-retry", "redis-lease"):
            retries = row.get("retries")
            require(type(retries) is int and retries == (row["n"] if key[1] == "redis-retry" else 0),
                    (key, "job retries"))
        if key[1] in ("outbox-drain", "outbox-injected-drain", "outbox-steady"):
            fields += " deliveriesPerSecond"
            count = (4 if quick else 120) if key[1] == "outbox-drain" else (8 if quick else 24)
            require(row["deliveries"] == count and row["outboxSql"]["acknowledgements"] == count, key)
        if key[1] == "outbox-drain" and not quick:
            fields += " dispatchP50 dispatchP95 dispatchP99"
            require(row["dispatchP50"] <= row["dispatchP95"] <= row["dispatchP99"], key)
        if key[1] == "soak-interval-3":
            end = row["afterDrain"]
            owners = end.get("owners")
            require(isinstance(owners, list) and all(isinstance(owner, dict) for owner in owners)
                    and Counter(owner.get("mode") for owner in owners) == {"http": 1, "outbox-worker": 3, "worker": 2},
                    (key, "application owners"))
            require(all(end["postgres"].get(field) == 0 for field in ("total", "active", "idle", "idleInTransaction"))
                    and all(owner.get("phase") == "stopped" and owner.get("cleanup") == "clean"
                            and owner.get("pendingAcquisitions") == owner.get("retainedResources") == 0
                            for owner in owners), (key, "drain cleanup"))
        for field in fields.split():
            x = row[field]
            require(type(x) in (float, int) and math.isfinite(x) and x >= 0, (key, field))
        require(0 <= row["p50"] <= row["p95"] <= row["p99"] <= row["maxMs"] and row["ms"] > 0, key)
        require(math.isclose(row["perSecond"] * row["ms"], 1000 * row["n"]), key)
        classified_sql = row["transactionStatementsPerOp"] + row["settingStatementsPerOp"]
        require(classified_sql <= row["sqlPerOp"] or math.isclose(classified_sql, row["sqlPerOp"]),
                (key, "classified SQL statements"))
        # These blocks hold one outer transaction across samples. All others drain the pool.
        inside_transaction = key[1].startswith("orm-") or key[1] in ("nested-savepoint", "primary-key", "model-selection")
        require(row["httpAcquiredPerOp"] == row["httpReleasedPerOp"] and row["httpPending"] == 0
                and row["httpInflight"] == int(inside_transaction), (key, "pool settlement"))
        if key[1].startswith("checkout"):
            require(row["sqlPerOp"] > classified_sql and row["transactionStatementsPerOp"] > 0,
                    (key, "checkout SQL"))
            require(row["httpAcquiredPerOp"] > 0, (key, "checkout pool acquisition"))
        if key[1] in ("outbox-drain", "outbox-injected-drain", "outbox-steady"):
            require(math.isclose(row["deliveriesPerSecond"] * row["ms"], 1000 * row["deliveries"]),
                    (key, "delivery throughput"))
        require(label[:2] not in paired[key], ("duplicate", key))
        paired[key][label[:2]] = row
    require(blocks == labels and len(rows) == rounds * 2 * len(expected), "round order or cases")
    if comparison in ("selection", "same-version"):
        require(evidence["A"] == evidence["B"], "identical control archives")
    if fixed:
        require(all(evidence["A"][name] == evidence["B"][name] for name in GENERATOR_PACKAGES),
                "fixed generator archives")
    return paired


def summarize(rows):
    paired = validate(rows)
    first = rows[0]
    prefix = "Smoke only" if first["quick"] else "Medians of four balanced rounds"
    print(f"### {prefix} · PostgreSQL relay delay {first['wire']} ms" if first["wire"] is not None
          else f"### {prefix} · direct PostgreSQL")
    for side in ("A", "B"):
        row = next(r for r in rows if r["side"] == side)
        print(f"{side} uses {row['source']} {row['installed']} and the {row['modelApi']} model API "
              f"with the {row['generatorSource']} {row['generatorVersion']} generator.")
    print("Each cell shows A → B. Rate change is the median and range of paired changes.")
    print("Times in ms. CPU includes the client. RSS is sampled peak MiB. Drains use deliveries/s,")
    print("cost per delivery and batch time. Contention uses groups of four requests. A refill includes invalidation.")
    print("A dash suppresses tails below 100 samples and missing wire measurements.\n")
    print("| Case | n × rounds | Ops/s | Paired % [range] | p50 | p95 | p99 | SQL | Tx | Settings | SQL ms | Pool wait ms | Cycles | CPU | RSS | Loop delay ms |")
    print("|---|" + "---:|" * 15)
    for (group, name), pairs in paired.items():
        count = len(pairs) // 2
        batches = [[pairs[i, v] for i in range(1, count + 1)] for v in ("A", "B")]
        drain = name in ("outbox-drain", "outbox-injected-drain")
        n = batches[0][0]["deliveries" if drain else "n"]
        rate = "deliveriesPerSecond" if drain else "perSecond"
        iterations = batches[0][0]["operationsPerSample"] if name == "model-selection" else 1
        changes = [100 * (b[rate] / a[rate] - 1) for a, b in zip(*batches)]

        def both(field, divisor=1, digits=2):
            return " → ".join(f"{median(r[field] for r in batch) / divisor:.{digits}f}" for batch in batches)

        units = n if drain else iterations
        tail = both("p95", iterations, 4) if n >= 100 and not drain else "–"
        p99 = both("p99", iterations, 4) if n >= 100 and not drain else "–"
        cycles = both("exchangesPerOp") if first["wire"] is not None else "–"
        delta = f"{median(changes):+.1f} [{min(changes):+.1f}, {max(changes):+.1f}]"
        print(f"| {group}/{name} | {n} × {count} | {both(rate, 1 / iterations, 1)} | {delta} | "
              f"{both('p50', iterations, 4)} | {tail} | {p99} | {both('sqlPerOp', units)} | "
              f"{both('transactionStatementsPerOp', units)} | {both('settingStatementsPerOp', units)} | "
              f"{both('sqlExecMsPerOp', units, 4)} | {both('httpWaitMsPerOp', units, 4)} | "
              f"{cycles} | {both('cpuUsPerOp', units * 1000, 4)} | {both('rssBytes', 1048576, 1)} | {both('maxLagMs')} |")


    print("\n### Scope and worker observations")
    for group, name in paired:
        if group != "shop" or name not in ("cache-hit", "checkout", "cache-session-hit",
                "outbox-drain", "outbox-steady", "redis-bounded", "redis-tenant-db",
                "redis-job", "redis-lease", "soak-interval-3"):
            continue
        selected = paired[group, name]
        for version in ("A", "B"):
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
                    if not first["quick"]:
                        info.update(backlogWaitP95Ms=mid("dispatchP95"), backlogWaitP99Ms=mid("dispatchP99"))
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
