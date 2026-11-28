# Контракты артефактов (единственный источник истины)

Артефакты прогонов живут **вне репозитория**: `~/.qa-artifacts/`
(переопределение: env `QA_ARTIFACTS_ROOT`, флаг `--root`).
История прогонов в git **не публикуется** (`publish_results.py` / `fetch_results.py` удалены).
Схемы ниже — машиночитаемый контракт; проза в `references/` ссылается сюда, а не дублирует.

Проверка: `py -X utf8 scripts/doctor.py` (валидирует найденные артефакты).

## Кто пишет / кто читает

| Артефакт | Путь | Пишет | Читает | Схема |
|---|---|---|---|---|
| `expected_set.json` | `launches/{id}/{team}/` | `scan_testops.py` | `verify_sets`, `render_markdown`, `diff_rerun`, `classify_rerun`, `dispatch_team_reruns` | `expected_set.schema.json` |
| `nonpass_results.jsonl` | `launches/{id}/{team}/` | `scan_testops.py` | `render_markdown` | — (jsonl, поля как у строки скана) |
| `scan_manifest.json` | `launches/{id}/{team}/` | `scan_testops.py` | агент (гейт полноты), `diagnose_skips`, `dispatch_team_reruns` | — |
| `at_list.txt` | `launches/{id}/{team}/` | агент из `expected_set` | `verify_sets.py` | — (одно число на строку) |
| `skip_diagnosis.json` | `launches/{id}/{team}/` | `diagnose_skips.py` | `render_markdown` (блок «Прогон НЕПОЛНЫЙ») | — |
| `case_meta.json` | `launches/{id}/{team}/` | `run-analysis`, `dispatch`, `rerun-classifier` (каждый — свою секцию) | `rerun-classifier`, `run-analysis` | `case_meta.schema.json` |
| `dispatch.json` | `launches/{id}/` | `dispatch_team_reruns.py` | `render_markdown --dispatch` | `dispatch.schema.json` |
| `scan_all_summary.json` | `launches/{id}/` | `scan_all_teams.py` | `render_markdown --scan-all` | — |
| `rerun_diff.json` | `reruns/{rerun_id}/` | `diff_rerun.py` | `classify_rerun`, `render_markdown` | — |
| `rerun_classification.json` | `reruns/{rerun_id}/` | `classify_rerun.py` | `render_markdown`, `classify_rerun --chat` | — |
| `stability.jsonl` | корень артефактов | `scan_testops.py` | агент (метрика стабильности) | — |

## Числа: не путать

| Величина | Где | Смысл |
|---|---|---|
| `counts.nonpass` | `expected_set.json` | уникальных НЕ-PASS **номеров** (= длина @-списка) |
| `nonpass_numbers` | `scan_manifest.json` | то же число, для сверки |
| `nonpass_results` | `scan_manifest.json` | **строк результатов** (параметризованные Examples дают несколько на номер) |
| `new_tests` | `expected_set.json` | тесты команды вне эталона; в @-список не входят автоматически |
| `etalon_overlap` | `scan_manifest.json` | сколько номеров запуска нашлось в эталоне (контроль эталона) |

`nonpass_count` в манифесте — **deprecated** alias `nonpass_results` (оставлен для внешних читателей).

## Правила

1. **Один артефакт — один владелец записи.** Другие режимы только читают.
2. **Командная изоляция:** снимки скана — всегда в подпапке `{team}/`, никогда в `launches/{id}/`.
3. **`case_meta.json` — единственный файл состояния.** Второго не существует; секции `run`/`dispatch`/`rerun` дописываются, а не перезаписываются целиком.
4. **Секреты не хранятся** в артефактах: токены — в env или `~/.qa-artifacts/config.json` (вне репозитория).
5. **Схема — источник истины.** Если проза в `references/` расходится со схемой, права схема, а проза — баг.
6. **История прогонов в git не пишется.** `publish_results.py` / `fetch_results.py` удалены: результат разбора остаётся в `~/.qa-artifacts`, долговременная витрина — страница Confluence (опционально).
7. **Причины падений — только из фаз rerun/deep.** На первичном скане `tests[].causes` пуст: статус и сообщение — не причина. `suspected` не повышается до `confirmed` без evidence (git/дефект/ручная проверка).
