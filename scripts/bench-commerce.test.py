"""Exercise the acceptance rules with complete synthetic benchmark runs."""
import runpy
import unittest
from pathlib import Path


BENCH = runpy.run_path(str(Path(__file__).with_name("bench-commerce.py")))


def run(comparison="application", quick=False, candidate="15.0.0", wire=0):
    rows = []
    runtime = BENCH["RUNTIME_PACKAGES"]
    generators = BENCH["GENERATOR_PACKAGES"]
    fields = """sqlExecMsPerOp transactionStatementsPerOp settingStatementsPerOp cpuUsPerOp rssBytes
        peakHeap peakExternal maxActive maxIdle maxBlocked maxConnections maxLagMs httpAcquiredPerOp
        httpReleasedPerOp httpWaitMsPerOp httpPending httpInflight stockMsPerOp orderMsPerOp eventMsPerOp
        exchangesPerOp connectionsOpened"""
    cases = sorted(BENCH["plan"](quick, wire, True).items(), key=lambda case: case[0][0] != "shop")
    for round_number in range(1, 2 if quick else 5):
        for side in ("AB" if round_number % 2 else "BA"):
            packed = comparison == "selection" or (side == "B" and comparison != "same-version")
            static = side == "B" and comparison in ("selection", "application")
            for (group, name), (n, concurrency) in cases:
                row = dict.fromkeys(fields.split(), 0) | {
                    "name": name, "group": group, "n": n, "concurrency": concurrency,
                    "tenancy": "rls", "side": side, "round": round_number, "quick": quick,
                    "fixed": False, "wire": wire, "shopOnly": True, "comparison": comparison,
                    "baselineRelease": "14.1.0", "candidateRelease": candidate,
                    "source": "packed" if packed else "registry",
                    "generatorSource": "packed" if packed else "registry",
                    "installed": candidate if packed else "14.1.0",
                    "generatorVersion": candidate if packed else "14.1.0",
                    "modelApi": "static" if static else "explicit",
                    "packages": dict.fromkeys(runtime | generators, "sha512-" + ("A" if packed else "B") * 86 + "=="),
                    "sqlPerOp": BENCH["PERSISTENCE_CALLS"].get(name, 0), "operationsPerSample": 250,
                    "ms": n * 2, "perSecond": 500, "p50": 1, "p95": 2, "p99": 3, "maxMs": 4,
                }
                if name.startswith("redis-"):
                    row.update(dict.fromkeys("redisServerCpuUsPerOp redisEvalPerOp redisXackPerOp redisXaddPerOp".split(), 0))
                if name in ("outbox-drain", "outbox-injected-drain", "outbox-steady"):
                    deliveries = (4 if quick else 120) if name == "outbox-drain" else (8 if quick else 24)
                    row.update(deliveries=deliveries, deliveriesPerSecond=100,
                               outboxSql={"acknowledgements": deliveries}, dispatchP50=1, dispatchP95=2, dispatchP99=3)
                if name == "soak-interval-3":
                    row["afterDrain"] = {"postgres": {"total": 0}, "owners": [{"retainedResources": 0, "cleanup": "clean"}]}
                rows.append(row)
    return rows


class ComparisonValidation(unittest.TestCase):
    def test_derives_consistent_package_versions_without_using_them_as_side_labels(self):
        for comparison in ("application", "explicit", "selection", "same-version"):
            for candidate in ("14.1.0", "15.0.0"):
                self.assertTrue(BENCH["validate"](run(comparison, candidate=candidate)))

    def test_rejects_mislabeled_duplicate_and_incomplete_rows(self):
        for key, value in (("installed", "15.0.0"), ("source", "packed"), ("modelApi", "static"),
                           ("generatorSource", "packed"), ("round", 3), ("p99", 1),
                           ("packages", {}), ("n", 99)):
            rows = run(quick=True)
            rows[0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                BENCH["validate"](rows)
        rows = run(quick=True)
        for invalid in (rows[:-1], [rows[0], *rows], rows[::-1]):
            with self.assertRaises(ValueError):
                BENCH["validate"](invalid)

    def test_rejects_invalid_outbox_delivery_or_soak_cleanup(self):
        data = run(wire=None)
        self.assertTrue(BENCH["validate"](data))
        drain = next(row for row in data if row["name"] == "outbox-drain")
        drain["dispatchP99"] = 1
        with self.assertRaises(ValueError):
            BENCH["validate"](data)
        drain["dispatchP99"] = 3
        drain["outboxSql"]["acknowledgements"] = 0
        with self.assertRaises(ValueError):
            BENCH["validate"](data)
        drain["outboxSql"]["acknowledgements"] = drain["deliveries"]
        soak = next(row for row in data if row["name"] == "soak-interval-3")
        soak["afterDrain"]["owners"][0]["retainedResources"] = 1
        with self.assertRaises(ValueError):
            BENCH["validate"](data)

    def test_rejects_package_changes_in_an_identical_control(self):
        for comparison in ("selection", "same-version"):
            rows = run(comparison, quick=True)
            for row in rows:
                if row["side"] == "B":
                    row["packages"]["@getstrata/core"] = "sha512-" + "C" * 86 + "=="
            with self.assertRaisesRegex(ValueError, "identical control archives"):
                BENCH["validate"](rows)


if __name__ == "__main__":
    unittest.main()
