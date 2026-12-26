#!/usr/bin/env bash
# Сроки сертификатов своих доменов баз знаний (план HDK3, Д7; решение 0679). Таймер systemd раз в сутки запускает этот
# сценарий (docs/runbooks/base-domain.md). Снаружи виден сертификат Cloudflare, поэтому срок спрашивает контейнер web у
# самого Caddy внутри сети Docker. Меньше 14 дней или сертификата нет: сигнал дежурным domain_cert. Доменов нет: ничего.
#
# Настройки окружения: HUB_DIR  каталог портала с compose.prod.yaml, по умолчанию /opt/smartup-hub
set -euo pipefail

HUB_DIR="${HUB_DIR:-/opt/smartup-hub}"
# compose.prod.yaml требует HUB_IMAGE для любой команды, даже exec, а таймер systemd не читает профиль администратора:
# образ берётся из записи текущего выпуска (deploy.sh).
if [ -z "${HUB_IMAGE:-}" ] && [ -r "$HUB_DIR/releases/current" ]; then
  HUB_IMAGE=$(awk 'NR == 1 { print $2 }' "$HUB_DIR/releases/current")
fi
export HUB_IMAGE="${HUB_IMAGE:-}"
exec docker compose -f "$HUB_DIR/compose.prod.yaml" exec -T web node hub.mjs ops:domain-certs
