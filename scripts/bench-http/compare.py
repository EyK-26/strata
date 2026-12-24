"""Run two built Strata checkouts on the same Linux CPU, one at a time."""

import argparse
import csv
import json
import os
import shutil
import subprocess as sp
from contextlib import ExitStack, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import sleep

HERE = Path(__file__).resolve().parent
ROUTES = ["/api/v1/business", "/api/v1/business/:id", "/api/v1/echo"]


def cores():
    # Prefer different physical cores if topology is exposed by the VM.
    available = sorted(os.sched_getaffinity(0))
    if len(available) < 2:
        raise RuntimeError("The server and client require separate CPUs")
    server = available[-1]

    def siblings(cpu):
        path = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list")
        return path.read_text().strip() if path.exists() else None

    client = next((c for c in available if siblings(c) != siblings(server)), available[0])
    return server, client


def cpu_times(cpu):
    line = Path("/proc/stat").read_text().splitlines()[cpu + 1]
    name, *ticks = line.split()
    assert name == f"cpu{cpu}"
    return int(ticks[7]), sum(map(int, ticks[:8]))


def verify(port):
    for path in ROUTES:
        body = b'{"id":11,"name":"Ada"}' if path == "/api/v1/echo" else None
        connection = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            headers = {"Accept": "application/json", "X-Request-Id": "http-benchmark"}
            if body:
                headers["Content-Type"] = "application/json"
            connection.request("POST" if body else "GET", path.replace(":id", "11"), body, headers)
            response = connection.getresponse()
            assert (
                response.status == 200 and response.getheader("X-Request-Id") == "http-benchmark"
            ), (path, response.status, response.getheaders(), response.read())
            assert response.getheader("Content-Type").startswith("application/json")
            assert response.getheader("X-Content-Type-Options") == "nosniff"
            assert response.getheader("X-Frame-Options") == "DENY"
            assert response.getheader("Strict-Transport-Security")
            assert "default-src 'none'" in response.getheader("Content-Security-Policy")
            expected = body or (b'{"id":"11"}' if ":id" in path else b'{"ok":true}')
            assert response.read() == expected
            if body:
                connection.request("POST", path, b'{"id":0,"name":""}', headers)
                refused = connection.getresponse()
                assert refused.status == 422 and refused.read() == b'{"error":"invalid"}'
        finally:
            connection.close()


@contextmanager
def serve(build, directory, cpu):
    directory.mkdir()
    shutil.copyfile(HERE / "server.ts", directory / "server.ts")
    # Copy the two packages outside the workspace. Symlinking them into a
    # checkout can resolve a second token registry through tsconfig paths.
    modules = directory / "node_modules"
    modules.mkdir()
    for package in (build.resolve() / "node_modules").iterdir():
        if package.name == "@getstrata":
            for name in ("bootstrap", "core"):
                destination = modules / package.name / name
                shutil.copytree(package / name / "dist", destination / "dist")
                shutil.copyfile(package / name / "package.json", destination / "package.json")
        elif not package.name.startswith("."):
            (modules / package.name).symlink_to(package)

    env = dict(os.environ, APP_ENV="production", NODE_ENV="production", BUN_ENV="production")
    with sp.Popen(
        ["taskset", "-c", str(cpu), "bun", "server.ts"],
        cwd=directory,
        env=env,
        stdin=sp.PIPE,
        stdout=sp.PIPE,
        text=True,
    ) as server:
        try:
            port = int(server.stdout.readline())
            verify(port)
            yield server, port
            server.stdin.write("stop\n")
            server.stdin.flush()
            if server.wait(timeout=10) != 0:
                raise RuntimeError("Server cleanup or pool accounting failed")
        finally:
            if server.poll() is None:
                server.kill()


def usage(server):
    server.stdin.write("usage\n")
    server.stdin.flush()
    return int(server.stdout.readline())


def compare(builds, client, output, rounds, quick):
    server_cpu, client_cpu = cores()
    print(f"Server CPU {server_cpu}, client CPU {client_cpu}", flush=True)

    def load(port, path, connections, duration, rate):
        args = [port, path, connections, duration, rate]
        command = ["taskset", "-c", str(client_cpu), client, *map(str, args)]
        result = json.loads(sp.check_output(command, timeout=20))
        assert 0 < result["mean_busy"] <= result["peak"] <= connections
        if rate:
            assert result["n"] * 1000 == rate * duration
        else:
            assert result["peak"] == connections
        return result

    with ExitStack() as stack, output.open("x", newline="") as stream:
        servers = {
            name: stack.enter_context(serve(root, client.parent / name, server_cpu))
            for name, root in builds.items()
        }
        writer = None
        for connections, rate in [(32, 0), (32, 1000), (256, 1000), (256, 0)]:
            for path in ROUTES:
                if (rate or connections == 256) and ":id" in path:
                    continue
                print(path, connections, rate or "saturation", flush=True)
                for _, port in servers.values():
                    load(port, path, 32, 150 if quick else 1200, 0)
                for trial in range(1, rounds + 1):
                    order = list(servers) if trial % 2 else list(reversed(servers))
                    for position, name in enumerate(order):
                        server, port = servers[name]
                        sleep(0.1)
                        before = usage(server)
                        old_steal, old_total = cpu_times(server_cpu)
                        ms = 250 if quick else (3000 if rate else 2000)
                        result = load(port, path, connections, ms, rate)
                        steal, total = cpu_times(server_cpu)
                        cpu = usage(server) - before
                        row = dict(
                            build=name,
                            trial=trial,
                            position=position,
                            path=path,
                            connections=connections,
                            rate=rate,
                            **result,
                            cpu_us=cpu / result["n"],
                            steal_pct=100 * (steal - old_steal) / max(1, total - old_total),
                        )
                        if writer is None:
                            writer = csv.DictWriter(stream, fieldnames=row)
                            writer.writeheader()
                        writer.writerow(row)
                        stream.flush()


def summarize(output):
    with output.open() as stream:
        groups = {}
        for row in csv.DictReader(stream):
            key = row["path"], row["connections"], row["rate"]
            groups.setdefault(key, {}).setdefault(row["trial"], {})[row["build"]] = row

    print(
        "| Route | Sockets | Load | Metric | Baseline | Candidate | Median paired change | Favorable |"
    )
    print("| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |")
    for (path, sockets, rate), trials in groups.items():
        fields = (
            ["rps", "cpu_us", "p95", "p99"] if rate == "0" else ["p95", "sent95", "p99", "sent99"]
        )
        for field in fields:
            pairs = [
                (float(r["baseline"][field]), float(r["candidate"][field])) for r in trials.values()
            ]
            left, right = zip(*pairs)
            wins = sum(b > a if field == "rps" else b < a for a, b in pairs)
            delta = median(100 * (b / a - 1) for a, b in pairs)
            load = "saturation" if rate == "0" else f"{rate}/s"
            print(
                f"| {path} | {sockets} | {load} | {field} | {median(left):,.3f} | "
                f"{median(right):,.3f} | {delta:+.1f}% | {wins}/{len(pairs)} |"
            )


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with Python assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--quick", action="store_true", help="Smoke test only")
    args = parser.parse_args()
    with TemporaryDirectory() as temp:
        client = Path(temp) / "client"
        sp.run(["g++", "-std=c++20", "-O3", HERE / "client.cpp", "-o", client], check=True)
        compare(
            {"baseline": args.baseline, "candidate": args.candidate},
            client,
            args.output,
            2 if args.quick else 6,
            args.quick,
        )
    summarize(args.output)
