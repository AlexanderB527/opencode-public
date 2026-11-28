#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""scan_all_teams.py — ПОЛНЫЙ скан запуска по ВСЕМ командам за один проход.

Зачем: обычный `scan_testops.py` сканирует одну команду с одним эталоном
(`--teams "T9,TX" --etalon …`). Полный прогон поставки содержит десятки команд,
и «пройти по 13 командам» означало бы 13 полных проходов по всем страницам
запуска — то же время и те же запросы, только умноженные.

Здесь ОДИН проход: каждый результат относится к своей команде (поле Team),
номер проверяется по эталону ЭТОЙ команды, а не-PASS пишется в
`launches/{id}/{team}/` этой команды. Раздача перезапусков дальше идёт штатным
`dispatch_team_reruns.py` (он уже умеет все команды).

Правила, которые режим соблюдает:
  • все команды берутся из реестра `config/team_jobs.json` (не «что попалось»);
  • команда без эталона / выключенная / без джобы — НЕ роняет скан, а попадает
    в раздел «требуют внимания» сводки;
  • сертификация снимка та же: `complete`, `tail_mismatch`, хеши в манифесте;
  • перезапуск — по явному вызову режима (флаг `--no-dispatch` оставляет скан).

Только стандартная библиотека.
"""
import argparse
import json
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import _paths  # noqa: E402
import scan_testops as st  # noqa: E402
import dispatch_team_reruns as dispatch  # noqa: E402

# Статусы команд в сводке
S_ACTIVE = "active"
S_DISABLED = "disabled"
S_NO_ETALON = "no_etalon"
S_PIN_MISMATCH = "pin_mismatch"
S_NO_JOB = "no_job"
S_EMPTY = "not_in_run"


def _status_label(status):
    return {
        S_ACTIVE: "участвует",
        S_DISABLED: "выключена в реестре",
        S_NO_ETALON: "нет эталона в кэше",
        S_PIN_MISMATCH: "пломба эталона не сходится",
        S_NO_JOB: "нет джобы в реестре",
        S_EMPTY: "в прогоне не участвовала",
    }.get(status, status)


def load_teams(registry, root, test_type):
    """Готовит карту команд: эталон, статус, конфиг джобы."""
    teams = {}
    for canon, conf in registry.items():
        conf = conf or {}
        entry = {
            "team": canon,
            "job": conf.get("job") or "",
            "enabled": dispatch.is_enabled(conf),
            "etalon": set(),
            "etalon_path": None,
            "etalon_total": 0,
            "status": S_ACTIVE,
        }
        if not entry["enabled"]:
            entry["status"] = S_DISABLED
        if not entry["job"]:
            entry["status"] = S_NO_JOB
        path = Path(root) / "etalons" / canon / f"etalon_{str(test_type).upper()}.txt"
        if entry["enabled"] and not path.is_file():
            entry["status"] = S_NO_ETALON
        if entry["enabled"] and path.is_file():
            try:
                etalon, n = st.read_etalon(path)
            except FileNotFoundError:
                entry["status"] = S_NO_ETALON
                etalon, n = set(), 0
            if etalon:
                ok, msg = st.check_etalon_pin(path)
                if not ok:
                    entry["status"] = S_PIN_MISMATCH
                    entry["pin_message"] = msg
                entry["etalon"] = etalon
                entry["etalon_path"] = str(path)
                entry["etalon_total"] = n
        teams[canon] = entry
    return teams


def scan_all(launch_id, teams, resolve, cfg, token, tail_check=True):
    """Один проход по запуску с раскладкой результатов по командам."""
    base = cfg["testops_base_url"].rstrip("/")
    size = int(cfg.get("page_size", 100))

    launch = st.http_get_json(f"{base}/api/launch/{launch_id}", token, cfg)
    st.init_scan_state(cfg, token, launch)
    launch_name = str(launch.get("name") or launch_id)

    active = {c: t for c, t in teams.items() if t["status"] == S_ACTIVE and t["etalon"]}

    expected_rows = defaultdict(list)   # canon -> [(number,status,rid,message,origin)]
    nonpass_rows = defaultdict(list)    # canon -> [row dict]
    team_rows = defaultdict(list)       # canon -> [(team,number,status)]
    new_tests = defaultdict(dict)       # canon -> number -> {name,team,statuses}
    launch_team_numbers = defaultdict(set)  # canon -> номера своей команды (до фильтра)
    rows_without_number = Counter()

    unmatched_teams = Counter()   # Team из прогона, которого нет в реестре
    unknown_status = Counter()

    total = 0
    processed = 0
    page = 0
    while True:
        data = st.http_get_json(
            f"{base}/api/v2/launch/{launch_id}/test-result/flat?page={page}&size={size}",
            token, cfg)
        content = data.get("content") or []
        if page == 0:
            total = int(data.get("totalElements") or len(content))
        if not content:
            break

        for r in content:
            processed += 1
            status = str(r.get("status") or "").lower()
            team_raw = st.extract_team_stub(r)
            number = st.extract_test_number_stub(r)
            canon = resolve(team_raw)

            if canon is None or canon not in active:
                if team_raw:
                    unmatched_teams[team_raw] += 1
                continue

            team = active[canon]
            if not number:
                rows_without_number[canon] += 1
                continue

            launch_team_numbers[canon].add(number)

            if number not in team["etalon"]:
                # Тест команды вне эталона: кандидат в эталон + обязательный
                # участник перезапуска, если не PASS (правило 21).
                entry = new_tests[canon].get(number)
                if entry is None:
                    new_tests[canon][number] = {
                        "number": number,
                        "name": str(r.get("name") or ""),
                        "team": canon,
                        "statuses": {status},
                    }
                else:
                    entry["statuses"].add(status)
                if status in st.NON_PASS_STATUSES:
                    expected_rows[canon].append((number, status, r.get("id"), "", "team"))
                continue

            expected_rows[canon].append((number, status, r.get("id"), "", "team"))
            team_rows[canon].append((canon, number, status))
            if status not in st.NON_PASS_STATUSES:
                continue

            message = st.extract_message_stub(r)
            expected_rows[canon][-1] = (number, status, r.get("id"), message, "team")
            nonpass_rows[canon].append({
                "page": page,
                "result_id": r.get("id"),
                "testcase_id": r.get("testCaseId"),
                "number": number,
                "name": str(r.get("name") or ""),
                "status": status,
                "team": team_raw,
                "origin": "team",
                "parameter": st._STATE["detail_cache"].get(r.get("id"), ""),
                "message": message,
            })

        if processed >= total:
            break
        page += 1
        if page > 10_000:
            raise RuntimeError("Пагинация превысила 10 000 страниц — total не сходится")

    # --- гейт хвоста: последние страницы перезапрашиваем и сверяем result_id ---
    # Смысл: всё, что в хвосте ДОЛЖНО было попасть в снимок (по тому же фильтру),
    # обязано там быть. Если чего-то не хватает — тихая потеря данных.
    tail_checked, tail_mismatch = False, None
    if tail_check:
        tail_checked = True
        written = {str(row["result_id"]) for rows in nonpass_rows.values() for row in rows}
        expected_in_tail = set()
        pages = (total + size - 1) // size if total else 0
        start_page = max(0, pages - st.TAIL_PAGES)
        for p in range(start_page, pages):
            data = st.http_get_json(
                f"{base}/api/v2/launch/{launch_id}/test-result/flat?page={p}&size={size}",
                token, cfg)
            for r in data.get("content") or []:
                canon = resolve(st.extract_team_stub(r))
                number = st.extract_test_number_stub(r)
                if canon in active and number and number in active[canon]["etalon"]:
                    if str(r.get("status") or "").lower() in st.NON_PASS_STATUSES:
                        expected_in_tail.add(str(r.get("id")))
        tail_mismatch = bool(expected_in_tail - written)

    return {
        "launch_id": launch_id,
        "launch_name": launch_name,
        "total": total,
        "rows_scanned": processed,
        "pages": page + 1,
        "complete": processed == total,
        "tail_checked": tail_checked,
        "tail_mismatch": tail_mismatch,
        "expected_rows": expected_rows,
        "nonpass_rows": nonpass_rows,
        "team_rows": team_rows,
        "new_tests": new_tests,
        "launch_team_numbers": launch_team_numbers,
        "rows_without_number": rows_without_number,
        "unmatched_teams": unmatched_teams,
    }


def build_team_artifacts(scan, teams, root):
    """Пишет per-team снимки и собирает сводку."""
    summary_rows = []
    for canon, team in sorted(teams.items()):
        rows = scan["nonpass_rows"].get(canon) or []
        expected_rows = scan["expected_rows"].get(canon) or []
        team_numbers = scan["launch_team_numbers"].get(canon) or set()

        if team["status"] != S_ACTIVE or not expected_rows:
            summary_rows.append({
                "team": canon,
                "job": team["job"],
                "status": team["status"] if team["status"] != S_ACTIVE else S_EMPTY,
                "etalon_total": team["etalon_total"],
                "covered": 0,
                "missing": team["etalon_total"] if team["status"] == S_ACTIVE else None,
                "coverage_pct": 0.0,
                "results": 0,
                "nonpass_numbers": 0,
                "artifacts": None,
            })
            continue

        new_tests = [{"number": n, **{k: v for k, v in e.items() if k != "number"},
                      "statuses": sorted(e["statuses"])}
                     for n, e in (scan["new_tests"].get(canon) or {}).items()]

        expected = st.build_expected_set(
            scan["launch_id"], scan["launch_name"], [canon],
            Path(team["etalon_path"]), expected_rows, new_tests=new_tests)
        expected["teams_stats"] = st.build_teams_stats(scan["team_rows"].get(canon) or [])

        etalon_norm = {str(x).strip().lower() for x in team["etalon"]}
        launch_norm = {str(x).strip().lower() for x in team_numbers}
        covered = etalon_norm & launch_norm
        missing = sorted(etalon_norm - covered, key=st.natural_key)
        cov_etalon = round(len(covered) / len(etalon_norm) * 100, 1) if etalon_norm else 0.0

        expected["launch_team_numbers_count"] = len(launch_norm)
        expected["etalon_total"] = len(etalon_norm)
        expected["etalon_covered"] = len(covered)
        expected["etalon_coverage_etalon_pct"] = cov_etalon
        expected["etalon_missing_numbers"] = missing

        nonpass_numbers = len({str(r["number"]) for r in rows})
        manifest = {
            "launch_id": scan["launch_id"],
            "launch_name": scan["launch_name"],
            "scan_mode": "all-teams",
            "teams": [canon],
            "total": scan["total"],
            "pages": scan["pages"],
            "rows_scanned": scan["rows_scanned"],
            "nonpass_results": len(rows),
            "nonpass_numbers": nonpass_numbers,
            "nonpass_count": len(rows),
            "complete": scan["complete"],
            "tail_checked": scan["tail_checked"],
            "tail_mismatch": scan["tail_mismatch"],
            "tester_tag": "",
            "tagged_testcases": 0,
            "included_by_tag": 0,
            "new_test_numbers": new_tests,
            "new_test_count": len(new_tests),
            "expected_count": expected["counts"]["total"],
            "pass_count": expected["counts"]["passed"],
            "pass_rate": expected["counts"]["pass_rate"],
            "etalon_path": team["etalon_path"],
            "etalon_sha256": st.sha256_file(Path(team["etalon_path"])),
            "launch_team_numbers_count": len(launch_norm),
            "etalon_total": len(etalon_norm),
            "etalon_covered": len(covered),
            "etalon_coverage_etalon_pct": cov_etalon,
            "etalon_missing_count": len(missing),
            "etalon_missing_numbers": missing,
            "team_rows_without_number": scan["rows_without_number"].get(canon, 0),
        }
        _, manifest_path, expected_path = st.save_artifacts(
            scan["launch_id"], manifest, rows, Path(root), expected, subdir=canon)

        summary_rows.append({
            "team": canon,
            "job": team["job"],
            "status": S_ACTIVE,
            "etalon_total": len(etalon_norm),
            "covered": len(covered),
            "missing": len(missing),
            "coverage_pct": cov_etalon,
            "results": expected["counts"]["total"],
            "nonpass_numbers": nonpass_numbers,
            "pass_rate": expected["counts"]["pass_rate"],
            "artifacts": str(Path(expected_path).parent),
        })
    return summary_rows


def print_summary(summary_rows, scan, test_type):
    print(f"\nПОЛНЫЙ СКАН {scan['launch_id']} '{scan['launch_name']}' ({test_type})")
    print(f"  результатов: {scan['total']} | прочитано: {scan['rows_scanned']} | "
          f"complete: {scan['complete']} | tail_mismatch: {scan['tail_mismatch']}")
    print()
    print("| Команда | Эталон | Прогнано | Не запускалось | Покрытие | Рез. | Non-PASS | Статус |")
    print("|---|---:|---:|---:|---:|---:|---:|---|")
    for r in summary_rows:
        cov = f"{r['coverage_pct']}%" if r["covered"] else "—"
        miss = "—" if r["missing"] is None else str(r["missing"])
        print(f"| {r['team']} | {r['etalon_total'] or '—'} | {r['covered']} | {miss} | "
              f"{cov} | {r['results']} | {r['nonpass_numbers']} | {_status_label(r['status'])} |")

    low = [r for r in summary_rows if r["status"] == S_ACTIVE and r["coverage_pct"] < 95.0]
    if low:
        print()
        print("⚠️ НЕПОЛНЫЙ ОХВАТ (покрытие эталона < 95%):")
        for r in low:
            print(f"  {r['team']}: прогнано {r['covered']} из {r['etalon_total']} "
                  f"({r['coverage_pct']}%), не запускалось {r['missing']}")

    problems = [r for r in summary_rows if r["status"] in (S_NO_ETALON, S_NO_JOB,
                                                           S_DISABLED, S_PIN_MISMATCH)]
    if problems:
        print()
        print("⚠️ ТРЕБУЮТ ВНИМАНИЯ (участие в перезапуске невозможно):")
        for r in problems:
            print(f"  {r['team']}: {_status_label(r['status'])}")

    empty = [r for r in summary_rows if r["status"] == S_EMPTY]
    if empty:
        print()
        print("ℹ️ В прогоне не участвовали: " + ", ".join(r["team"] for r in empty))

    if scan["unmatched_teams"]:
        print()
        print("ℹ️ Команды в прогоне без эталона/реестра "
              f"({sum(scan['unmatched_teams'].values())} результатов): "
              + ", ".join(sorted(scan["unmatched_teams"])))

    no_num = sum(scan["rows_without_number"].values())
    if no_num:
        print(f"\nℹ️ Строк своей команды без распознанного номера: {no_num}")


def run_dispatch(launch_id, args):
    """Штатная раздача по всем командам: отдельный скрипт, без дублирования логики."""
    cmd = [sys.executable, "-X", "utf8",
           str(Path(__file__).with_name("dispatch_team_reruns.py")),
           "--launch-id", str(launch_id)]
    for flag, value in (("--root", args.root), ("--registry", args.registry),
                        ("--env", args.env), ("--parallel", args.parallel),
                        ("--rerun", args.rerun), ("--jenkins-url", args.jenkins_url),
                        ("--user", args.user), ("--token", args.token),
                        ("--opencode-json", args.opencode_json),
                        ("--timeout", args.timeout)):
        if value:
            cmd += [flag, str(value)]
    if args.force:
        cmd.append("--force")
    print("\n→ раздача перезапусков: " + " ".join(cmd[2:]))
    proc = subprocess.run(cmd)
    return proc.returncode


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Полный скан запуска по всем командам реестра за один проход "
                    "+ раздача перезапусков")
    ap.add_argument("--launch-id", type=int, required=True)
    ap.add_argument("--type", default="QG", choices=["HF", "QG", "RM", "hf", "qg", "rm"],
                    help="тип тестов: выбирает файл эталона etalon_<тип>.txt")
    ap.add_argument("--root", default=None, help="корень артефактов")
    ap.add_argument("--registry", default=None, help="путь к team_jobs.json")
    ap.add_argument("--no-tail-check", action="store_true", help="не сверять хвост запуска")
    ap.add_argument("--no-dispatch", action="store_true", help="только скан, без перезапуска")
    ap.add_argument("--json", action="store_true", help="машинный вывод сводки")
    ap.add_argument("--env", default=None)
    ap.add_argument("--parallel", default=None)
    ap.add_argument("--rerun", default=None)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--timeout", type=int, default=None)
    ap.add_argument("--jenkins-url", default=None)
    ap.add_argument("--user", default=None)
    ap.add_argument("--token", default=None)
    ap.add_argument("--opencode-json", default=str(Path.home() / ".config" / "opencode" / "opencode.json"))
    args = ap.parse_args(argv)

    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass

    root = Path(args.root).expanduser().resolve() if args.root else _paths.artifacts_root()
    cfg = st.load_config(root)
    token = st.resolve_token(cfg)
    if not token:
        print("ОШИБКА: токен TestOps не задан (TESTOPS_TOKEN или config.json:testops_token)")
        return 1

    registry_path = Path(args.registry) if args.registry else _paths.TEAM_JOBS_PATH
    registry = dispatch.load_registry(registry_path)
    resolve = dispatch.build_resolver(registry)

    # Порядок: реестр -> эталоны. Команды без эталона остаются в сводке.
    teams = load_teams(registry, root, args.type)

    try:
        scan = scan_all(args.launch_id, teams, resolve, cfg, token,
                        tail_check=not args.no_tail_check)
    except Exception as e:  # noqa: BLE001
        print(f"ОШИБКА скана: {e}")
        return 1

    if not scan["complete"]:
        print(f"ОШИБКА: неполный скан — прочитано {scan['rows_scanned']} из {scan['total']}. "
              "Пересканировать, раздача по неполному скану запрещена.")
        return 1
    if scan["tail_mismatch"]:
        print("ОШИБКА: расхождение в хвосте запуска — пересканировать.")
        return 1

    summary = build_team_artifacts(scan, teams, root)
    print_summary(summary, scan, args.type.upper())

    out = root / "launches" / str(args.launch_id) / "scan_all_summary.json"
    out.write_text(json.dumps({
        "launch_id": scan["launch_id"],
        "launch_name": scan["launch_name"],
        "test_type": args.type.upper(),
        "total": scan["total"],
        "rows_scanned": scan["rows_scanned"],
        "complete": scan["complete"],
        "tail_checked": scan["tail_checked"],
        "tail_mismatch": scan["tail_mismatch"],
        "teams": summary,
        "unmatched_teams": dict(scan["unmatched_teams"]),
        "rows_without_number": dict(scan["rows_without_number"]),
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n  сводка: {out}")

    rc = 0
    if not args.no_dispatch:
        rc = run_dispatch(args.launch_id, args)

    if args.json:
        print(json.dumps({"summary": summary, "dispatch_rc": rc}, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main())
