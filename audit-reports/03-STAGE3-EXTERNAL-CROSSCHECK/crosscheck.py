#!/usr/bin/env python3
"""
Independent External Ground-Truth Cross-Checker for PrismReview (v2 — Exact Schema Mapping).
Uses ONLY Python stdlib + raw `git` CLI + `sqlite3` + `tsc` + HTTP calls to Engine API.
ZERO shared code with PrismReview's TypeScript engine!
"""
import json
import os
import re
import sqlite3
import subprocess
import urllib.request
import urllib.parse
import urllib.error
from collections import defaultdict
from datetime import datetime

ENGINE = "http://127.0.0.1:47891"
REPO = "/Users/quang-tung/.t3/scratch/2026-12-05-hien-tai-toi-muon-lam-467174e3/packages/fixtures/demo-angular-repo"
DB_PATH = os.path.expanduser("~/.prism-review/prism.db")

def http_get(path):
    req = urllib.request.Request(f"{ENGINE}{path}")
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.status, dict(resp.headers), json.loads(resp.read().decode("utf-8"))

def run_git(*args):
    return subprocess.check_output(["git", "-C", REPO, *args], text=True)

def main():
    report = {}

    _, _, runs = http_get("/api/runs")
    ast_run_summary = next(
        (r for r in runs if r.get("status") == "completed" and r.get("provider") == "ast-only" and "demo-angular-repo" in (r.get("repoPath") or "")),
        runs[0]
    )
    run_id = ast_run_summary["id"]
    _, _, run = http_get(f"/api/runs/{run_id}")
    report["run_id"] = run_id

    # 1. RAW GIT DIFF (--no-renames vs -M) vs ENGINE RUN
    base_ref = run["pr"].get("baseRef") or "main"
    head_ref = run["pr"].get("headRef") or "HEAD"
    numstat = run_git("diff", "-M", "--numstat", f"{base_ref}...{head_ref}").strip().splitlines()
    name_status = run_git("diff", "-M", "--name-status", f"{base_ref}...{head_ref}").strip().splitlines()

    git_files = {}
    git_total_add = 0
    git_total_del = 0
    for line in numstat:
        parts = line.split("\t")
        if len(parts) >= 3:
            add = 0 if parts[0] == "-" else int(parts[0])
            dele = 0 if parts[1] == "-" else int(parts[1])
            raw_fp = parts[-1]
            # Expand git rename syntax: dir/{old => new} or old => new
            m_brace = re.match(r"^(.*)\{[^}]+ => ([^}]+)\}(.*)$", raw_fp)
            if m_brace:
                fp = m_brace.group(1) + m_brace.group(2) + m_brace.group(3)
            elif " => " in raw_fp:
                fp = raw_fp.split(" => ", 1)[1]
            else:
                fp = raw_fp
            git_files[fp] = {"add": add, "del": dele}
            git_total_add += add
            git_total_del += dele

    unit_files = []
    unit_file_map = {}
    noise_files = []
    for u in run.get("units", []):
        for f in u.get("files", []):
            unit_files.append(f["path"])
            unit_file_map[f["path"]] = f
            if f.get("isNoise"):
                noise_files.append(f["path"])

    missing_in_engine = sorted(set(git_files.keys()) - set(unit_files))
    extra_in_engine = sorted(set(unit_files) - set(git_files.keys()))
    dup_in_engine = [p for p in set(unit_files) if unit_files.count(p) > 1]

    engine_add = sum(f.get("additions", 0) for f in unit_file_map.values())
    engine_del = sum(f.get("deletions", 0) for f in unit_file_map.values())
    mismatched_line_counts = [
        {"file": fp, "git": stats, "engine": {"add": unit_file_map[fp].get("additions"), "del": unit_file_map[fp].get("deletions")}}
        for fp, stats in git_files.items()
        if fp in unit_file_map and (unit_file_map[fp].get("additions") != stats["add"] or unit_file_map[fp].get("deletions") != stats["del"])
    ]

    report["1_git_vs_engine"] = {
        "MATCH_file_count": len(git_files) == len(unit_files) == run["summary"]["totalFiles"],
        "git_file_count": len(git_files),
        "engine_unit_file_count": len(unit_files),
        "engine_summary_totalFiles": run["summary"]["totalFiles"],
        "MATCH_additions": git_total_add == engine_add == run["summary"]["totalAdditions"],
        "git_total_add": git_total_add,
        "engine_total_add": engine_add,
        "MATCH_deletions": git_total_del == engine_del == run["summary"]["totalDeletions"],
        "git_total_del": git_total_del,
        "engine_total_del": engine_del,
        "engine_noise_count_computed": len(noise_files),
        "engine_summary_noiseFilesCollapsed": run["summary"]["noiseFilesCollapsed"],
        "MATCH_noise_count": len(noise_files) == run["summary"]["noiseFilesCollapsed"],
        "missing_in_engine": missing_in_engine,
        "extra_in_engine": extra_in_engine,
        "dup_in_engine": dup_in_engine,
        "mismatched_line_counts": mismatched_line_counts,
    }

    # 2. INDEPENDENT IMPORT GRAPH + TARJAN SCC + BLAST RADIUS
    src_root = os.path.join(REPO, "src")
    all_ts = []
    for root, _, files in os.walk(src_root):
        for fn in files:
            if fn.endswith(".ts") and not fn.endswith(".d.ts"):
                all_ts.append(os.path.relpath(os.path.join(root, fn), REPO).replace(os.sep, "/"))
    all_ts_set = set(all_ts)

    tsconfig_path = os.path.join(REPO, "tsconfig.json")
    ts_paths = {}
    if os.path.exists(tsconfig_path):
        txt = re.sub(r"//.*", "", open(tsconfig_path).read())
        try:
            ts_paths = json.loads(txt).get("compilerOptions", {}).get("paths", {})
        except Exception:
            pass

    def resolve_import(from_file, spec):
        if spec.startswith("."):
            base = os.path.normpath(os.path.join(os.path.dirname(from_file), spec)).replace(os.sep, "/")
        else:
            base = None
            for alias, targets in ts_paths.items():
                if alias.endswith("/*") and spec.startswith(alias[:-1]):
                    suffix = spec[len(alias) - 1:]
                    t = targets[0].replace("/*", "/" + suffix)
                    base = os.path.normpath(t).replace(os.sep, "/")
                    break
                elif spec == alias:
                    base = os.path.normpath(targets[0]).replace(os.sep, "/")
                    break
            if base is None:
                return None
        for cand in [base + ".ts", base + "/index.ts", base]:
            if cand in all_ts_set:
                return cand
        return None

    import_re = re.compile(r"""(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]""")
    graph = defaultdict(set)
    rev_graph = defaultdict(set)
    for fp in all_ts:
        content = open(os.path.join(REPO, fp), "r", encoding="utf-8", errors="ignore").read()
        content = re.sub(r"/\*[\s\S]*?\*/", "", content)
        content = re.sub(r"//.*", "", content)
        for m in import_re.finditer(content):
            target = resolve_import(fp, m.group(1))
            if target and target != fp:
                graph[fp].add(target)
                rev_graph[target].add(fp)

    # Tarjan SCC
    idx_counter = [0]
    stack, on_stack = [], set()
    index, lowlink, sccs = {}, {}, []
    def strongconnect(v):
        index[v] = lowlink[v] = idx_counter[0]
        idx_counter[0] += 1
        stack.append(v); on_stack.add(v)
        for w in sorted(graph.get(v, [])):
            if w not in index:
                strongconnect(w)
                lowlink[v] = min(lowlink[v], lowlink[w])
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], index[w])
        if lowlink[v] == index[v]:
            comp = []
            while True:
                w = stack.pop(); on_stack.remove(w); comp.append(w)
                if w == v: break
            if len(comp) > 1:
                sccs.append(sorted(comp))
    for n in sorted(all_ts):
        if n not in index:
            strongconnect(n)

    pr_ts_files = set(fp for fp in git_files.keys() if fp.endswith(".ts"))
    ext_callers_by_pr_file = {}
    for pr_f in sorted(pr_ts_files):
        callers = sorted(c for c in rev_graph.get(pr_f, []) if c not in pr_ts_files)
        if callers:
            ext_callers_by_pr_file[pr_f] = callers

    # Engine blast radius across all units
    engine_blast_by_unit = {}
    engine_blast_ext_files = set()
    for u in run.get("units", []):
        br = u.get("blastRadius") or []
        if br:
            engine_blast_by_unit[u["id"]] = {
                "unitName": u["name"],
                "files": [f["path"] for f in u["files"]],
                "count": len(br),
                "externalFiles": sorted(set(b.get("externalFilePath") or b.get("filePath") or "" for b in br))
            }
            for b in br:
                engine_blast_ext_files.add(b.get("externalFilePath") or b.get("filePath") or "")

    _, _, arch_graph = http_get(f"/api/runs/{run_id}/architecture-graph")
    _, _, archify = http_get(f"/api/runs/{run_id}/archify")

    indep_ext_set = set(c for lst in ext_callers_by_pr_file.values() for c in lst)
    report["2_graph_and_blast"] = {
        "independent_cycles_scc": sccs,
        "engine_circular_edges": [e for e in arch_graph.get("edges", []) if e.get("kind") == "circular"],
        "engine_arch_stats": arch_graph.get("stats"),
        "archify_validation": archify.get("validation"),
        "independent_ext_caller_files_count": len(indep_ext_set),
        "engine_blast_ext_files_count": len(engine_blast_ext_files),
        "ext_callers_only_in_independent": sorted(indep_ext_set - engine_blast_ext_files),
        "ext_callers_only_in_engine": sorted(engine_blast_ext_files - indep_ext_set),
        "engine_blast_by_unit": engine_blast_by_unit,
    }

    # 3. 5-AXIS CONSISTENCY DRIFT COMPARISON
    drift_indep = defaultdict(list)
    for fp in sorted(git_files.keys()):
        full = os.path.join(REPO, fp)
        if not os.path.exists(full): continue
        txt = open(full, "r", encoding="utf-8", errors="ignore").read()
        if fp.endswith(".ts") and not fp.endswith(".spec.ts"):
            if re.search(r"\binject\s*\(", txt): drift_indep["inject_di"].append(fp)
            if re.search(r"constructor\s*\([^)]*(?:private|protected|public|readonly)\s+", txt): drift_indep["constructor_di"].append(fp)
            if re.search(r"\b(?:signal|computed|input|output|model)\s*(?:<[^>]+>)?\s*\(", txt): drift_indep["signals"].append(fp)
            if re.search(r"\bBehaviorSubject\b", txt): drift_indep["behavior_subject"].append(fp)
            if "@Component(" in txt:
                if "ChangeDetectionStrategy.OnPush" in txt: drift_indep["onpush"].append(fp)
                else: drift_indep["default_cd"].append(fp)
            if re.search(r"\bBaseApiService\b", txt) and not fp.endswith("base-api.service.ts"): drift_indep["base_api_service"].append(fp)
            if re.search(r"\bHttpClient\b", txt) and not fp.endswith("base-api.service.ts"): drift_indep["direct_http_client"].append(fp)
        elif fp.endswith(".html"):
            if re.search(r"@(?:if|for|switch|defer)\s*\(", txt): drift_indep["new_control_flow"].append(fp)
            if re.search(r"\*(?:ngIf|ngFor|ngSwitch)\b", txt): drift_indep["legacy_ng_directives"].append(fp)

    report["3_consistency_drift"] = {
        "independent": {k: len(v) for k, v in drift_indep.items()},
        "engine_consistencyMetrics": run.get("consistencyMetrics"),
    }

    # 4. E2E SELECTOR SELF-HEALING GROUND TRUTH
    e2e_file = os.path.join(REPO, "e2e/checkout.e2e.spec.ts")
    e2e_txt = open(e2e_file).read() if os.path.exists(e2e_file) else ""
    e2e_testids = [a or b for a, b in re.findall(r"""getByTestId\(\s*['"]([^'"]+)['"]\s*\)|data-testid=['"]([^'"]+)['"]""", e2e_txt)]
    all_html_testids = set()
    for root, _, files in os.walk(src_root):
        for fn in files:
            if fn.endswith(".html"):
                h = open(os.path.join(root, fn), errors="ignore").read()
                all_html_testids.update(re.findall(r"""data-testid=['"]([^'"]+)['"]""", h))
    broken_indep = [t for t in e2e_testids if t not in all_html_testids]
    _, _, sh = http_get(f"/api/runs/{run_id}/self-healing")
    report["4_self_healing"] = {
        "independent_broken_testids": broken_indep,
        "engine_brokenSelectorsFound": sh.get("brokenSelectorsFound"),
        "engine_proposals": [
            {"orig": p.get("originalSelector"), "healed": p.get("healedSelector"), "line": p.get("specLine"), "confidence": p.get("confidence")}
            for p in sh.get("proposals", [])
        ],
        "MATCH_broken_count": len(broken_indep) == sh.get("brokenSelectorsFound"),
    }

    # 5. FINDINGS LINE ANCHORING & SUMMARY COUNTS RECONCILIATION
    findings = run.get("findings", [])
    outside_hunk = []
    out_of_file_bounds = []
    for f in findings:
        fp = f.get("filePath")
        ln = f.get("line")
        ef = unit_file_map.get(fp)
        if ef:
            in_hunk = any(
                l.get("newLineNumber") == ln
                for h in ef.get("hunks", [])
                for l in h.get("lines", [])
            )
            if not in_hunk:
                outside_hunk.append({"id": f["id"], "ruleId": f.get("ruleId"), "file": fp, "line": ln, "category": f.get("category")})
        full = os.path.join(REPO, fp) if fp else ""
        if full and os.path.exists(full):
            max_lines = len(open(full, errors="ignore").read().splitlines())
            if not isinstance(ln, int) or ln < 1 or ln > max_lines:
                out_of_file_bounds.append({"id": f["id"], "file": fp, "line": ln, "max_lines": max_lines})

    # Recompute category / severity / decision counts from raw findings array
    calc_cat = defaultdict(int)
    calc_sev = defaultdict(int)
    calc_dec = defaultdict(int)
    for f in findings:
        calc_cat[f.get("category")] += 1
        calc_sev[f.get("severity")] += 1
        calc_dec[f.get("decision")] += 1

    # Recompute per-unit findingCounts
    unit_count_mismatches = []
    findings_by_unit = defaultdict(list)
    for f in findings:
        findings_by_unit[f.get("unitId")].append(f)
    for u in run.get("units", []):
        uf = findings_by_unit[u["id"]]
        fc = u.get("findingCounts") or {}
        if fc.get("total") != len(uf):
            unit_count_mismatches.append({"unitId": u["id"], "reported": fc.get("total"), "actual": len(uf)})

    report["5_findings_math"] = {
        "total_findings": len(findings),
        "summary_countsByCategory": run["summary"]["countsByCategory"],
        "calc_countsByCategory": dict(calc_cat),
        "summary_countsBySeverity": run["summary"]["countsBySeverity"],
        "calc_countsBySeverity": dict(calc_sev),
        "summary_countsByDecision": run["summary"]["countsByDecision"],
        "calc_countsByDecision": dict(calc_dec),
        "outside_diff_hunk_count": len(outside_hunk),
        "outside_diff_hunk_sample": outside_hunk[:10],
        "out_of_file_bounds_count": len(out_of_file_bounds),
        "out_of_file_bounds": out_of_file_bounds[:10],
        "unit_findingCount_mismatches": unit_count_mismatches[:10],
        "duplicates_reported_count": len(run.get("duplicates") or []),
        "compilerCheck": run.get("compilerCheck"),
    }

    # 6. SECURITY PROBES
    sec = {}
    for label, qs in [
        ("dotdot_etc_hosts", f"repoPath={urllib.parse.quote(REPO)}&filePath=../../../../../../etc/hosts&line=1&radius=5"),
        ("abs_etc_hosts", f"repoPath={urllib.parse.quote(REPO)}&filePath=/etc/hosts&line=1&radius=5"),
    ]:
        try:
            st, _, body = http_get(f"/api/repo/file-slice?{qs}")
            sec[label] = {"status": st, "leaked": True}
        except urllib.error.HTTPError as e:
            sec[label] = {"status": e.code, "leaked": False, "body": e.read().decode("utf-8", errors="ignore")[:150]}
    req = urllib.request.Request(f"{ENGINE}/api/health", headers={"Origin": "https://evil.example.com"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            sec["cors_evil_origin"] = {
                "status": resp.status,
                "acao": resp.headers.get("Access-Control-Allow-Origin"),
            }
    except urllib.error.HTTPError as e:
        sec["cors_evil_origin"] = {
            "status": e.code,
            "acao": e.headers.get("Access-Control-Allow-Origin"),
            "body": e.read().decode("utf-8", errors="ignore")[:150],
        }
    report["6_security"] = sec

    print(json.dumps(report, indent=2, ensure_ascii=False))

if __name__ == "__main__":
    main()
