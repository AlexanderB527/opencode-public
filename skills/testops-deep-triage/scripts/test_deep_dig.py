"""Проверка deep_dig: парсер номеров и логика вердикта без сети."""
import sys
from pathlib import Path

SCRIPTS = Path("C:/Users/Alfa/.config/opencode/skills/testops-deep-triage/scripts")
sys.path.insert(0, str(SCRIPTS))

import deep_dig as dd

checks = {}

# --- парсер номеров из формы
cases = [
    ("@10.05.03.04", ["10.05.03.04"]),
    ("@10.05.03.04,@39.02.04.02", ["10.05.03.04", "39.02.04.02"]),
    ("10.05.03.04 39.02.04.02", ["10.05.03.04", "39.02.04.02"]),
    ("10.05.03.04\n39.02.04.02\n07.99.02.02", ["10.05.03.04", "39.02.04.02", "07.99.02.02"]),
    ("@10.05.03.04 @10.05.03.04", ["10.05.03.04"]),      # дубликат убран
    ("", []),
    (None, []),
    ("мусор", []),
]
for raw, expected in cases:
    got = dd.parse_numbers(raw)
    key = f"parse {raw!r}"
    checks[key] = got == expected
    if got != expected:
        print(f"  {key}: ожидали {expected}, получили {got}")

# --- номер из строки результата
row_cases = [
    ({"name": "10.05.03.04 Проверка карточки"}, "10.05.03.04"),
    ({"name": "Проверка карточки 10.05.03.04"}, "10.05.03.04"),
    ({"testCaseName": "39.02.04.02 сделка"}, "39.02.04.02"),
    ({"name": "без номера"}, None),
]
for row, expected in row_cases:
    got = dd.row_number(row)
    checks[f"row_number {row}"] = got == expected

# --- вердикт: только бэкенд -> система
backend = dd.analyze(
    {"name": "10.05.03.04", "status": "failed"},
    {"trace": "savon/soap_fault.rb:42:in `raise_soap_fault'"},
)
checks["backend -> система"] = backend["owner"] == "система"

# --- вердикт: только локатор -> автотест
autotest = dd.analyze(
    {"name": "10.05.03.04", "status": "failed"},
    {"trace": "capybara/node/element.rb: timed out waiting for element"},
)
checks["autotest -> автотест"] = autotest["owner"] == "автотест"

# --- вердикт: пусто -> не подтверждено, low
empty = dd.analyze({"name": "1", "status": "failed"}, {})
checks["empty -> не подтверждено"] = empty["owner"] == "не подтверждено"
checks["empty -> low confidence"] = empty["confidence"] == "low"

# --- решение есть всегда и не врёт при отсутствии evidence
checks["solution for unknown"] = "не подтверждена" in dd.solution_for(empty)

# --- summary-совместимость: рендер не падает
result = {
    "launch_id": 1, "launch_name": "Тест",
    "scan": {"total": 5, "complete": True},
    "requested": ["10.05.03.04"], "missing": [], "passed": [],
    "entries": [dict(number="10.05.03.04", title="t", status="failed", rows=1, nonpass_rows=1,
                     **backend, solution=dd.solution_for(backend),
                     steps={"available": True, "steps": [{"id": 1, "text": "шаг"}], "error": ""},
                     case={"available": True, "description": "d", "precondition": "", "error": ""})],
}
text = dd.render(result)
checks["render produces heading"] = "Глубокий разбор" in text
checks["render includes number"] = "@10.05.03.04" in text
checks["render includes solution"] = "Решение:" in text

# --- регрессия: конфликт бэкенда и автотеста -> не подтверждено, low (раньше давал high)
conflict = dd.analyze(
    {"name": "10.05.03.04", "status": "failed"},
    {"trace": "savon/soap_fault.rb:42\nsite_prism/page.rb:4", "message": "element not found"},
)
checks["conflict -> не подтверждено"] = conflict["owner"] == "не подтверждено"
checks["conflict -> low confidence"] = conflict["confidence"] == "low"
# --- несколько маркеров одного типа -> high
checks["backend markers -> high"] = backend["confidence"] == "high"
# --- источники честно указаны в рендере
checks["render declares sources"] = "git: не проверялось" in text
checks["render shows steps count"] = "Шагов кейса: 1" in text
checks["render marks unchecked sources"] = "не проверялось git, Confluence, логи" in text

# --- источники: что проверил скрипт, а что остаётся модели
src = dd.sources_block({"trace": "t", "steps": {"available": True}, "case": {"available": False}})
checks["sources trace+steps"] = src["trace"] and src["steps"] and not src["description"]
checks["sources external are unchecked"] = not (src["git"] or src["confluence"] or src["logs"])

# --- шаги без testCaseId — не падение, а честный отказ
checks["no testCaseId -> unavailable"] = dd.collect_steps(None)["available"] is False

failed = 0
for name, ok in checks.items():
    if not ok:
        failed += 1
    print(("OK   " if ok else "FAIL ") + name)
print(f"\n{len(checks)} проверок, провалов: {failed}")
sys.exit(1 if failed else 0)
