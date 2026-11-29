"""Дубли скриптов между скиллами не расходятся (защита от тихого дрейфа).

Запуск: py -X utf8 test_copies_in_sync.py
"""
import hashlib
import sys
from pathlib import Path

SKILLS = Path(__file__).resolve().parents[2]

# Файл -> скиллы, где он обязан быть побайтно одинаковым.
PAIRS = {
    "testops_client.py": ["testops-analysis", "testops-rerun-triage", "testops-deep-triage"],
    "dump_history2.py": ["testops-analysis", "testops-rerun-triage"],
    "_paths.py": ["testops-rerun-triage", "testops-deep-triage"],
}


def digest(skill, name):
    path = SKILLS / skill / "scripts" / name
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    failed = 0
    for name, skills in PAIRS.items():
        digests = {skill: digest(skill, name) for skill in skills}
        same = None not in digests.values() and len(set(digests.values())) == 1
        print(f"{'OK  ' if same else 'FAIL'} {name}: {', '.join(skills)}")
        if not same:
            failed += 1
            for skill, value in digests.items():
                print(f"       {skill}: {value or 'файла нет'}")
    print(f"\n{len(PAIRS)} групп, расхождений: {failed}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
