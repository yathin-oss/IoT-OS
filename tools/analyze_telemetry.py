#!/usr/bin/env python3
"""Offline analytics for IoT-OS monitoring logs (standard library only).

Reads a Serial Monitor export (Serial Monitor -> Export log: "<ISO time>\\t<line>")
or a raw capture (e.g. `wokwi-cli . > run.log`), using the IoT-OS monitoring
protocol documented in docs/MONITORING.md, and prints:
  * per-metric statistics (count, min, mean, max, last)
  * every firmware alert with its duration
  * actuator switching events and the energy total reported by the device

Usage:
  python3 tools/analyze_telemetry.py serial.log            # human-readable report
  python3 tools/analyze_telemetry.py serial.log --csv out.csv   # also write frames as CSV
  python3 tools/analyze_telemetry.py serial.log --json     # machine-readable summary

Raw captures have no timestamps; alert durations are then given in frames.
"""
import argparse
import csv
import json
import re
import sys
from datetime import datetime

PAIR = re.compile(r"([A-Za-z_][\w.-]*)\s*[:=]\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)")
STAMP = re.compile(r"^(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)\t(.*)$")


def parse_time(s):
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def analyze(lines):
    frames, alerts, open_alerts, actions, faults = [], [], {}, [], []
    for i, raw in enumerate(lines):
        raw = raw.rstrip("\r\n")
        m = STAMP.match(raw)
        t, text = (parse_time(m.group(1)), m.group(2)) if m else (None, raw)
        when = t if t is not None else len(frames)  # fall back to frame index
        text = text.strip()
        if text.startswith("EVT "):
            parts = text.split()
            kind = parts[1] if len(parts) > 1 else ""
            if kind == "ALERT" and len(parts) >= 4:
                if parts[2] in open_alerts:
                    alerts.append({**open_alerts.pop(parts[2]), "cleared": when})
                open_alerts[parts[2]] = {"code": parts[2], "severity": parts[3].lower(), "value": parts[4] if len(parts) > 4 else None, "raised": when}
            elif kind == "CLEAR" and len(parts) >= 3 and parts[2] in open_alerts:
                alerts.append({**open_alerts.pop(parts[2]), "cleared": when})
            elif kind == "ACT" and len(parts) >= 4:
                actions.append({"at": when, "actuator": parts[2], "state": parts[3], "reason": parts[4] if len(parts) > 4 else ""})
            elif kind == "FAULT":
                faults.append({"at": when, "sensor": parts[2] if len(parts) > 2 else "?", "reason": " ".join(parts[3:])})
            continue
        values = {k: float(v) for k, v in PAIR.findall(text)}
        if values:
            frames.append({"t": t, **values})
    alerts.extend({**a, "cleared": None} for a in open_alerts.values())
    metrics = {}
    for f in frames:
        for k, v in f.items():
            if k != "t":
                metrics.setdefault(k, []).append(v)
    stats = {k: {"count": len(v), "min": min(v), "mean": sum(v) / len(v), "max": max(v), "last": v[-1]} for k, v in metrics.items()}
    return {"frames": len(frames), "timestamped": any(f["t"] is not None for f in frames), "metrics": stats, "alerts": alerts, "actions": actions, "faults": faults, "_frames": frames}


def report(r):
    unit = "s" if r["timestamped"] else "frames"
    print(f"Frames: {r['frames']}  (durations in {unit})")
    print("\nMetric        count       min      mean       max      last")
    for k, s in sorted(r["metrics"].items()):
        print(f"{k:<12} {s['count']:>6} {s['min']:>9.3f} {s['mean']:>9.3f} {s['max']:>9.3f} {s['last']:>9.3f}")
    print(f"\nAlerts: {len(r['alerts'])}")
    for a in sorted(r["alerts"], key=lambda a: a["raised"]):
        dur = "still active" if a["cleared"] is None else f"{a['cleared'] - a['raised']:.1f} {unit}"
        print(f"  {a['code']:<12} {a['severity']:<9} value {a['value'] or '-':<8} duration {dur}")
    print(f"\nActuator switching: {len(r['actions'])}")
    for a in r["actions"]:
        print(f"  {a['actuator']:<8} {a['state']:<4} {a['reason']}")
    if r["faults"]:
        print(f"\nSensor faults: {len(r['faults'])}")
        for f in r["faults"]:
            print(f"  {f['sensor']}: {f['reason']}")
    if "kwh" in r["metrics"]:
        print(f"\nEnergy reported by the device: {r['metrics']['kwh']['last']:.4f} kWh")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("log")
    ap.add_argument("--csv", help="write telemetry frames to this CSV file")
    ap.add_argument("--json", action="store_true", help="print a JSON summary")
    args = ap.parse_args(argv)
    with open(args.log, encoding="utf-8", errors="replace") as fh:
        r = analyze(fh.readlines())
    if args.csv:
        keys = sorted({k for f in r["_frames"] for k in f if k != "t"})
        with open(args.csv, "w", newline="", encoding="utf-8") as out:
            w = csv.writer(out)
            w.writerow(["t", *keys])
            for f in r["_frames"]:
                w.writerow([f["t"] if f["t"] is not None else "", *[f.get(k, "") for k in keys]])
    r.pop("_frames")
    if args.json:
        json.dump(r, sys.stdout, indent=2)
        print()
    else:
        report(r)
    return 0


if __name__ == "__main__":
    sys.exit(main())
