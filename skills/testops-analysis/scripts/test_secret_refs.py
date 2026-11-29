"""Ссылки {env:NAME} в opencode.json разрешаются из окружения (dispatch_team_reruns).

Запуск: py -X utf8 test_secret_refs.py
"""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dispatch_team_reruns as dtr  # noqa: E402

failed = 0


def check(name, ok):
    global failed
    if not ok:
        failed += 1
    print(("OK   " if ok else "FAIL ") + name)


os.environ["TEST_SECRET_REF_X"] = "value-x"
os.environ.pop("TEST_SECRET_REF_MISSING", None)

check("ссылка -> значение переменной", dtr._resolve_ref("{env:TEST_SECRET_REF_X}") == "value-x")
check("нераскрытая ссылка -> пусто, не текст ссылки",
      dtr._resolve_ref("{env:TEST_SECRET_REF_MISSING}") == "")
check("буквальное значение без изменений", dtr._resolve_ref("https://x") == "https://x")

data = {"mcp": {"servers": {"jenkins": {"environment": {
    "JENKINS_USERNAME": "{env:TEST_SECRET_REF_X}",
    "JENKINS_URL": "https://j.example",
}}}}}
env = dtr._jenkins_env_from(data)
check("_jenkins_env_from разрешает ссылку", env.get("JENKINS_USERNAME") == "value-x")
check("_jenkins_env_from не трогает буквальные значения", env.get("JENKINS_URL") == "https://j.example")

print(f"\nпроверок провалов: {failed}")
sys.exit(1 if failed else 0)
