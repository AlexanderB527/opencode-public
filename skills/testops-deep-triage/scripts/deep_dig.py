#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""deep_dig.py — уровень 3: точечный разбор конкретных тестов TestOps.

Вход:  launch_id + список номеров (@NN.NN) или кластер из уровня 2.
Выход: <root>/triage/{launch_id}/deep/{number}.json по каждому номеру
       + summary.json со сводкой и группировкой
       + markdown «Причина + Решение» в stdout.

Скилл не меняет код и не заводит дефектов: только собирает evidence и предлагает действие.
"""
import argparse
import datetime
import json
import re
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _paths import artifacts_root, triage_dir  # noqa: E402
from testops_client import (  # noqa: E402
    get_launch, get_result, get_testcase, get_testcase_steps, init_state, load_config, resolve_token, scan_flat,
)

NON_PASS = {"failed", "broken", "skipped"}
NUMBER_RE = re.compile(r"(?<!\d)(\d{2}\.\d{2}(?:\.\d{2})*)(?!\d)")

# Признаки бэкенда в стеке: если совпало — тип «система», а не «автотест».
BACKEND_MARKERS = (
    ("savon/soap_fault", "SOAP Fault сервиса"),
    ("savon", "SOAP-вызов сервиса"),
    ("nori/", "разбор XML ответа сервиса"),
    ("net/http", "сетевой вызов"),
    ("rest-client", "HTTP-вызов сервиса"),
    ("faraday", "HTTP-вызов сервиса"),
    ("pg::", "ошибка БД"),
    ("activerecord", "ошибка БД"),
)

# Признаки автотеста: локатор, ожидание элемента.
AUTOTEST_MARKERS = (
    ("site_prism", "Page Object"),
    ("capybara", "ожидание элемента"),
    ("selenium", "веб-драйвер"),
    ("cucumber", "шаг Cucumber"),
    ("element not found", "элемент не найден"),
    ("timed out waiting", "таймаут ожидания"),
)


def normalize_number(value):
    """'@10.05.03.04' -> '10.05.03.04'; мусор -> None."""
    if value is None:
        return None
    text = str(value).strip().lstrip("@").strip()
    match = NUMBER_RE.search(text)
    return match.group(1) if match else None


def parse_numbers(raw):
    """Разбор списка из формы: запятые, пробелы, переносы, @-префиксы."""
    if not raw:
        return []
    seen, result = set(), []
    for token in re.split(r"[\s,;]+", raw):
        number = normalize_number(token)
        if number and number not in seen:
            seen.add(number)
            result.append(number)
    return result


def row_number(row):
    """Номер теста из строки результата: имя, теги, testCaseName."""
    for field in ("name", "testCaseName", "fullName"):
        match = NUMBER_RE.search(str(row.get(field) or ""))
        if match:
            return match.group(1)
    return None


def analyze(row, result_detail):
    """Тип сбоя по trace и message. Возвращает (owner, confidence, evidence)."""
    trace = str((result_detail or {}).get("trace") or row.get("trace") or "")
    message = str((result_detail or {}).get("message") or row.get("message") or "")
    blob = (trace + "\n" + message).lower()

    evidence = []
    backend = [label for marker, label in BACKEND_MARKERS if marker in blob]
    autotest = [label for marker, label in AUTOTEST_MARKERS if marker in blob]
    if backend:
        evidence.append("стек: " + ", ".join(sorted(set(backend))))
    if autotest:
        evidence.append("ожидание: " + ", ".join(sorted(set(autotest))))

    if backend and not autotest:
        owner = "система"
    elif autotest and not backend:
        owner = "автотест"
    elif backend and autotest:
        # Конфликт: порядок в стеке не доказывает причину — тип не выбираем.
        owner = "не подтверждено"
        evidence.append("конфликт: признаки бэкенда и автотеста одновременно")
    else:
        owner = "не подтверждено"

    # high ≈ два и более маркера (маркеры могут пересекаться по подстроке — упрощение).
    if owner == "не подтверждено":
        confidence = "low"
    else:
        confidence = "high" if len(backend) + len(autotest) >= 2 else "medium"
    own_frame = ""
    for line in trace.splitlines():
        if "#{".lower() in line.lower() or "/" in line:
            own_frame = line.strip()
            break
    return {
        "owner": owner,
        "confidence": confidence,
        "evidence": evidence,
        "message": message.strip()[:400],
        "trace": trace.strip()[:2000],
        "own_frame": own_frame[:200],
    }


def solution_for(entry):
    """Что делать по типу сбоя. Без evidence — «не подтверждено», а не догадка."""
    owner = entry["owner"]
    if owner == "система":
        return ("Проверить сервис из стека: доступность стенда, ответ SOAP Fault, известный дефект. "
                "Тест не чинить.")
    if owner == "автотест":
        return ("Проверить локус в коде теста: локатор и ожидание элемента. "
                "Если локатор есть в коде — окружение не прогрузило элемент; если нет — чинить тест.")
    return "Нужны trace и шаги кейса: без них причина не подтверждена."


def _step_text(step):
    """Текст шага из bodyJson (ProseMirror) без разметки."""
    body = step.get("bodyJson") or {}
    parts = []
    for node in body.get("content") or []:
        for item in node.get("content") or []:
            if item.get("text"):
                parts.append(str(item["text"]))
    return (" ".join(parts).strip() or str(step.get("body") or "")).strip()


def collect_steps(test_case_id):
    """Шаги тест-кейса без сети-фантазий: только то, что вернул API.

    Возвращает {"available": bool, "steps": [{id, text}], "error": str}.
    """
    if not test_case_id:
        return {"available": False, "steps": [], "error": "нет testCaseId"}
    try:
        data = get_testcase_steps(int(test_case_id))
    except Exception as e:  # noqa: BLE001 — шаги не должны ронять разбор
        return {"available": False, "steps": [], "error": str(e)[:200]}
    scenario = data.get("scenarioSteps") or {}
    steps = []
    for step in scenario.values():
        if not isinstance(step, dict):
            continue
        text = _step_text(step)
        if text:
            steps.append({"id": step.get("id"), "text": text[:300]})
    return {"available": bool(steps), "steps": steps, "error": "" if steps else "шагов нет"}


def collect_case(test_case_id):
    """Определение кейса: описание и предусловие (коротко, для контекста кластера)."""
    if not test_case_id:
        return {"available": False, "description": "", "precondition": "", "error": "нет testCaseId"}
    try:
        data = get_testcase(int(test_case_id))
    except Exception as e:  # noqa: BLE001
        return {"available": False, "description": "", "precondition": "", "error": str(e)[:200]}
    description = str(data.get("description") or "").strip()[:600]
    precondition = str(data.get("precondition") or "").strip()[:400]
    return {"available": bool(description or precondition), "description": description,
            "precondition": precondition, "error": ""}


def sources_block(entry):
    """Честный статус источников: что проверено скриптом, что — нет."""
    return {
        "trace": bool(entry.get("trace")),
        "steps": bool((entry.get("steps") or {}).get("available")),
        "description": bool((entry.get("case") or {}).get("available")),
        "git": False,        # проверяет модель через bitbucket/локальный клон
        "confluence": False,  # проверяет модель через atlassian
        "logs": False,        # UI-инструмент, если настроен; скриншоты в чат не выгружаются
    }


def collect(launch_id, numbers):
    cfg = load_config(artifacts_root())
    token = resolve_token(cfg)
    if not token:
        raise SystemExit("Нет токена TestOps: задайте TESTOPS_TOKEN или testops_token в ~/.qa-artifacts/config.json")
    init_state(cfg, token)

    launch = get_launch(launch_id)
    rows, info = scan_flat(launch_id)
    by_number = {}
    for row in rows:
        number = row_number(row)
        if number:
            by_number.setdefault(number, []).append(row)

    requested = numbers or sorted(
        number for number, items in by_number.items()
        if any(str(item.get("status")) in NON_PASS for item in items)
    )

    entries, missing, passed = [], [], []
    for number in requested:
        items = by_number.get(number) or []
        if not items:
            missing.append(number)
            continue
        nonpass = [item for item in items if str(item.get("status")) in NON_PASS]
        if not nonpass:
            passed.append(number)
            continue
        row = nonpass[0]
        detail = {}
        try:
            result_id = row.get("id")
            if result_id:
                detail = get_result(int(result_id))
        except Exception:  # noqa: BLE001
            detail = {}
        verdict = analyze(row, detail)
        # testCaseId может быть и в строке результата, и в деталях: берём первый доступный.
        test_case_id = row.get("testCaseId") or detail.get("testCaseId")
        entry = dict(
            number=number,
            title=str(row.get("name") or "")[:200],
            status=row.get("status"),
            rows=len(items),
            nonpass_rows=len(nonpass),
            testCaseId=test_case_id,
            **verdict,
            steps=collect_steps(test_case_id),
            case=collect_case(test_case_id),
        )
        entry["solution"] = solution_for(entry)
        entry["sources"] = sources_block(entry)
        entries.append(entry)

    return dict(
        schema="testops-deep-triage/deep@1",
        launch_id=launch_id,
        launch_name=str(launch.get("name") or ""),
        launch_closed=launch.get("closed"),
        generated_at=datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        scan=dict(total=len(rows), complete=(info or {}).get("complete") if isinstance(info, dict) else None),
        requested=requested,
        entries=entries,
        missing=missing,
        passed=passed,
    )


def render(result):
    """Markdown «Причина + Решение» по кластерам."""
    lines = [f"# Глубокий разбор — запуск {result['launch_id']} — {result['launch_name']}", ""]
    scan = result["scan"]
    lines.append(f"**Скан:** {scan['total']} строк · complete={scan['complete']} · "
                 f"запрошено {len(result['requested'])} · разобрано {len(result['entries'])}")
    # Честный статус источников: что скрипт реально прочитал, а что остаётся модели.
    lines.append("**Источники:** TestOps message/trace · шаги кейса и описание из TestOps · "
                 "git: не проверялось · Confluence: не проверялось · логи: не проверялось")
    if result["missing"]:
        lines.append(f"**Нет в запуске:** {', '.join(result['missing'])}")
    if result["passed"]:
        lines.append(f"**Прошли, разбор не нужен:** {', '.join(result['passed'])}")
    lines.append("")

    if not result["entries"]:
        lines.append("Разбирать нечего: ни один запрошенный номер не упал в этом запуске.")
        return "\n".join(lines)

    by_owner = {}
    for entry in result["entries"]:
        by_owner.setdefault(entry["owner"], []).append(entry)

    for owner in ("система", "автотест", "не подтверждено"):
        group = by_owner.get(owner)
        if not group:
            continue
        lines.append(f"## {owner} — {len(group)}")
        lines.append("")
        for entry in group:
            lines.append(f"### @{entry['number']} — {entry['title']}")
            lines.append(f"- Тип: {entry['owner']} · Confidence: {entry['confidence']}")
            if entry["message"]:
                lines.append(f"- Ошибка: `{entry['message'][:200]}`")
            if entry["own_frame"]:
                lines.append(f"- Стек: `{entry['own_frame']}`")
            if entry["evidence"]:
                lines.append(f"- Evidence: {'; '.join(entry['evidence'])}")
            steps = entry.get("steps") or {}
            if steps.get("available"):
                lines.append(f"- Шагов кейса: {len(steps['steps'])} (полный список в JSON)")
            src = entry.get("sources") or {}
            checked = [name for name, ok in (("trace", src.get("trace")), ("шаги", src.get("steps")),
                                            ("описание", src.get("description"))) if ok]
            unchecked = [name for name in ("git", "Confluence", "логи") if not src.get(name.lower(), False)]
            lines.append(f"- Источники: проверено {', '.join(checked) or '—'}; "
                         f"не проверялось {', '.join(unchecked) or '—'}")
            lines.append(f"- Решение: {entry['solution']}")
            lines.append("")
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="Уровень 3: разбор причины по конкретным тестам")
    parser.add_argument("--launch-id", type=int, required=True, help="ID запуска TestOps")
    parser.add_argument("--numbers", default="", help='Номера тестов: "@10.05.03.04,@39.02.04.02" или через пробел')
    parser.add_argument("--from-cluster", default=None,
                        help="Ключ кластера уровня 2: взять номера из triage_classification.json")
    parser.add_argument("--root", default=None, help="Корень артефактов (по умолчанию ~/.qa-artifacts)")
    parser.add_argument("--json-only", action="store_true", help="Не печатать markdown")
    args = parser.parse_args()

    numbers = parse_numbers(args.numbers)
    root = artifacts_root(args.root)

    if args.from_cluster:
        classification = triage_dir(args.launch_id, args.root) / "triage_classification.json"
        if not classification.is_file():
            print(f"ОШИБКА: нет {classification} — сначала выполните classify уровня 2", file=sys.stderr)
            return 2
        data = json.loads(classification.read_text(encoding="utf-8"))
        wanted = {args.from_cluster}
        numbers = []
        for group in data.get("groups") or []:
            key = str(group.get("rule_key") or group.get("key") or "")
            if key in wanted or str(group.get("subgroup")) in wanted:
                numbers.extend(str(n) for n in (group.get("numbers") or []))
        if not numbers:
            print(f"ОШИБКА: кластер '{args.from_cluster}' не найден или пуст", file=sys.stderr)
            return 2

    result = collect(args.launch_id, numbers)

    out_dir = root / "triage" / str(args.launch_id) / "deep"
    out_dir.mkdir(parents=True, exist_ok=True)
    for entry in result["entries"]:
        (out_dir / f"{entry['number']}.json").write_text(
            json.dumps(entry, ensure_ascii=False, indent=2), encoding="utf-8")
    summary_path = out_dir / "summary.json"
    summary_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    if not args.json_only:
        print(render(result))
    print(f"  json: {summary_path}")
    print("СТАТУС: OK" if result["entries"] else "СТАТУС: НЕТ_РАЗБОРА")
    return 0 if result["entries"] else 1


if __name__ == "__main__":
    sys.exit(main())
