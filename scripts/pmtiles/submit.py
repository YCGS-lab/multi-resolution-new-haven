"""Submit PMTiles builds to AWS Batch, each in the region next to its data, and index the archives.

The deployment's buckets and queues come from the stack's `tiler_pmtiles` output (terraform/complete):

    tofu output -json tiler_pmtiles > pmtiles.json          # in the stack's directory
    cd tiler && uv run python ../scripts/pmtiles/submit.py --config pmtiles.json sample [--products a,b]
    ... submit.py --config pmtiles.json build --product landsat-truecolor --bbox=-125,24.4,-66.9,49.5 \\
            --zooms 7-11 --datetime 2024-08-27 [--vcpus 8 --memory 32768] [--format png] [--name conus-day]
    ... submit.py --config pmtiles.json wait     # until every job submitted with this config has finished
    ... submit.py --config pmtiles.json index    # index.json in each regional bucket (the hybrid reads it)

(with AWS credentials, e.g. `aws-sso exec -p ... --`). `sample` builds every product's sample: the tiles of a pan +
zoom session over New Haven at the product's representative time (ycgs_titiler.ogc.path.sample_tiles), not the
basemaps or Planet, which are only redirected.

Data regions: Landsat (USGS requester-pays bucket) and NASA Earthdata in us-west-2 (nasa); NOAA, CHIRPS and the
outside providers (NAIP via Planetary Computer, Esri) from us-east-1 (noaa); ERA5 (ECMWF) from eu-central-1 (ecmwf).
Archives go to the bucket of each product's deployment (--upload auto).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import boto3

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tiler" / "src"))
from ycgs_titiler.ogc import products as P

# Where each product's data is read: Landsat from the USGS requester-pays bucket and NASA Earthdata in us-west-2
# (nasa), ERA5 in eu-central-1 (ecmwf), the rest (NOAA, CHIRPS, Planetary Computer, Esri) from us-east-1 (noaa).
DATA_REGION = {"landsat": "nasa", "nisar": "nasa", "smap": "nasa", "viirs": "nasa", "era5": "ecmwf"}
CONFIG: Path
JOBS: Path


def cfg() -> dict:
    c = json.loads(CONFIG.read_text())
    return c.get("value", c)  # `tofu output -json tiler_pmtiles` or its value


def sample_products() -> list[str]:
    return [pid for pid, p in P.products().items() if "xyz" not in p.providers]


def submit(name: str, deployment: str, command: list[str], vcpus: int, memory: int) -> dict:
    b = cfg()["batch"][deployment]
    batch = boto3.client("batch", region_name=b["region"])
    r = batch.submit_job(
        jobName=name[:128], jobQueue=b["job_queue"], jobDefinition=b["job_definition"],
        containerOverrides={"command": command, "resourceRequirements": [
            {"type": "VCPU", "value": str(vcpus)}, {"type": "MEMORY", "value": str(memory)}]},
        propagateTags=True,
    )
    job = {"id": r["jobId"], "name": name, "region": b["region"], "deployment": deployment, "submitted": time.time()}
    jobs = json.loads(JOBS.read_text()) if JOBS.exists() else []
    JOBS.write_text(json.dumps(jobs + [job], indent=1))
    print(f"submitted {name} -> {b['region']} ({r['jobId']})")
    return job


def main() -> None:
    global CONFIG, JOBS
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--config", type=Path, required=True, help="the stack's tiler_pmtiles output (JSON)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sample")
    s.add_argument("--products", default="all")
    s.add_argument("--format", default="webp")
    b = sub.add_parser("build")
    b.add_argument("--product", required=True)
    b.add_argument("--bbox", required=True)
    b.add_argument("--zooms", required=True)
    b.add_argument("--datetime")
    b.add_argument("--format", default="webp")
    b.add_argument("--name", default="build")
    for x in (s, b):
        x.add_argument("--vcpus", type=int, default=4)
        x.add_argument("--memory", type=int, default=16384)
        x.add_argument("--concurrency", type=int, default=16)
    sub.add_parser("wait")
    sub.add_parser("index")
    a = ap.parse_args()
    CONFIG = a.config
    JOBS = a.config.with_suffix(".jobs.json")

    if a.cmd == "sample":
        pids = sample_products() if a.products == "all" else a.products.split(",")
        for pid in pids:
            p = P.get(pid)
            dep = DATA_REGION.get(p.dataset, "noaa")
            cmd = ["sample", "--products", pid, "--out-dir", "/tmp/out", "--upload", "auto", "--format", a.format,
                   "--landsat-source", "aws", "--concurrency", str(a.concurrency)]
            submit(f"sample-{pid}-{a.format}", dep, cmd, a.vcpus, a.memory)
    elif a.cmd == "build":
        p = P.get(a.product)
        dep = DATA_REGION.get(p.dataset, "noaa")
        out = f"/tmp/out/{a.name}.{a.format}.pmtiles"
        cmd = ["build", "--product", a.product, "--bbox", a.bbox, "--zooms", a.zooms, "--out", out, "--format", a.format,
               "--upload", "auto", "--landsat-source", "aws", "--concurrency", str(a.concurrency)]
        if a.datetime:
            cmd += ["--datetime", a.datetime]
        submit(f"{a.name}-{a.product}-{a.format}", dep, cmd, a.vcpus, a.memory)
    elif a.cmd == "wait":
        jobs = json.loads(JOBS.read_text())
        while True:
            states = {}
            for region in {j["region"] for j in jobs}:
                ids = [j["id"] for j in jobs if j["region"] == region]
                for i in range(0, len(ids), 100):
                    for d in boto3.client("batch", region_name=region).describe_jobs(jobs=ids[i:i + 100])["jobs"]:
                        states[d["jobId"]] = d
            pending = [j for j in jobs if states[j["id"]]["status"] not in ("SUCCEEDED", "FAILED")]
            print(f"{len(jobs) - len(pending)}/{len(jobs)} finished", flush=True)
            if not pending:
                break
            time.sleep(30)
        for j in jobs:
            d = states[j["id"]]
            dur = (d.get("stoppedAt", 0) - d.get("startedAt", 0)) / 1000 if d.get("startedAt") else 0
            print(f"{d['status']:9s} {dur:7.0f} s  {j['name']}  {d.get('statusReason', '')}")
    else:
        for dep, info in cfg()["buckets"].items():
            from ycgs_titiler.pmtiles_build import write_index

            boto3.setup_default_session(region_name=info["region"])
            idx = write_index(info["bucket"], "")
            print(dep, info["bucket"], {k: len(v) for k, v in idx["products"].items()})


if __name__ == "__main__":
    main()
