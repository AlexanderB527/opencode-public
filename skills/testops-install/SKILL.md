---
name: testops-install
description: "Установка TestOps-инструментов из ветки playbook: плагин analyser (панель разбора + Code Mode) и скиллы testops-analysis, testops-rerun-triage, testops-deep-triage. Использовать, когда просят «поставь плагин», «установи TestOps-анализ», «разверни с ветки QA_SkillMate». Установщик копирует файлы с бэкапом и прогоняет проверки; настройку MCP, секретов и включение codeMode он НЕ делает — недостающее перечисляет пользователю."
tags: [testops, qa, install]
---

# TestOps: установка

## Что ставится

| Часть | Куда |
|---|---|
| плагин `analyser` | `~/.config/opencode/plugins/analyser` |
| `testops-analysis` | `~/.config/opencode/skills/testops-analysis` |
| `testops-rerun-triage` | `~/.config/opencode/skills/testops-rerun-triage` |
| `testops-deep-triage` | `~/.config/opencode/skills/testops-deep-triage` |

Источник: ветка `QA_SkillMate` в `agentic-flow-playbook`. Не копируем `node_modules`, `data`, `.git`:
они либо не нужны, либо принадлежат установке.

## Порядок

1. **Проверка среды.** `node install.mjs --dry-run --ref QA_SkillMate`. Скрипт проверяет git, node,
   Python 3 и печатает план: что поставить, что заменить, сколько файлов.
2. **Показать план пользователю** и получить согласие, если он не просил «ставь сразу».
3. **Установка.** `node install.mjs --ref QA_SkillMate`.
   Повторный запуск безопасен: старые версии отодвигаются в `<каталог>.backup-<время>`,
   `node_modules` и `data` сохраняются.
4. **Проверки.** Скрипт сам запускает `check-all.mjs` и `doctor`. Их вывод — это факт, а не обещание:
   перескажи его, не приукрашивая.
5. **Не хватает настроек — перечислить, не настраивать.** Взять из `doctor` строки «❌/⚠️» и отдать
   пользователю вместе с командой исправления. Типичное:
   - MCP `testops`, `jenkins`, `bitbucket`, `atlassian` — добавляет пользователь;
   - `TESTOPS_TOKEN`, `JENKINS_USERNAME`, `JENKINS_PASSWORD` — переменные окружения;
   - `"options": {"codeMode": true}` — включается в записи плагина, установщик это не пишет.
6. **Перезапуск.** Плагин и скиллы подхватываются только после перезапуска OpenCode — скажи это.

## Границы

1. **Не править `opencode.json`** и не создавать MCP-серверы: у пользователя могут быть свои настройки.
2. **Не трогать секреты** и не печатать их значения.
3. **Не удалять** резервные копии `.backup-*` без просьбы.
4. **Не запускать рераны** и ничего не публиковать: это не установка.
5. Нет сети или доступа к ветке — сказать прямо и предложить `--from <локальный клон>`.

## Проверка результата

- `node src/doctor.mjs` в каталоге плагина — окружение;
- `node check-all.mjs` — тесты плагина и скиллов, контроль дублей;
- живой вызов `testops_code_analyze` на реране из своего проекта (если включён Code Mode).
