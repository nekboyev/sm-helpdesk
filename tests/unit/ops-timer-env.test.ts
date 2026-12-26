import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test as anyTest } from 'vitest';

// Сценарии сервера, которые запускает таймер systemd (план GO1, работа 3). compose.prod.yaml требует HUB_IMAGE для любой
// команды, даже exec, а переменная задана только в профиле администратора: таймер её не видит. Сценарий берёт образ
// из записи текущего выпуска releases/current. Подставной docker отказывает без HUB_IMAGE, как настоящий compose.
const test = anyTest.skipIf(process.platform === 'win32');

const OPS = join(process.cwd(), 'scripts/ops');
const IMAGE = `sha256:${'a'.repeat(64)}`;
const SCRIPTS = ['backup.sh', 'base-backup.sh', 'audit-export.sh', 'host-watch.sh', 'domain-certs.sh'];

function sandbox(current?: string) {
  const root = mkdtempSync(join(tmpdir(), 'hub-timer-'));
  const bin = join(root, 'bin');
  for (const dir of ['bin', 'backups', 'releases']) mkdirSync(join(root, dir));
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub(
    'docker',
    `if [ -z "\${HUB_IMAGE:-}" ]; then echo "required variable HUB_IMAGE is missing a value" >&2; exit 1; fi
echo "$HUB_IMAGE" >> "${root}/images"
case "$*" in *archive_mode*) echo on;; *mark*) ;; *) printf 'DATA-%.0s' {1..400};; esac`,
  );
  stub('age', 'out=""; while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done; cat > "$out"');
  stub('rclone', `if [ "$1" = copy ]; then cp "$2" "${root}/remote"; else cat "${root}/remote"; fi`);
  if (current !== undefined) writeFileSync(join(root, 'releases/current'), current);
  return { root, bin, stub };
}

function run(script: string, opts: { current?: string; image?: string } = {}) {
  const { root, bin } = sandbox(opts.current);
  // Окружение службы systemd: профиля администратора в нём нет.
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: `${bin}:${process.env.PATH}`,
    HUB_DIR: root,
    BACKUP_DIR: join(root, 'backups'),
    BACKUP_RECIPIENT: 'age1examplepublickey',
    BACKUP_REMOTE: 'r2-backups:hub-backups',
    HOST_WATCH_PATHS: '/',
    ...(opts.image === undefined ? {} : { HUB_IMAGE: opts.image }),
  };
  const result = spawnSync('bash', [join(OPS, script)], { encoding: 'utf8', env });
  const images = existsSync(join(root, 'images')) ? readFileSync(join(root, 'images'), 'utf8').trim().split('\n') : [];
  return { result, images };
}

/**
 * Запуск по файлу службы, как это делает systemd: сначала строки Environment, затем ExecStart. Каталог портала это
 * песочница, каталог копий disk внутри неё: такие пути подставляет provision.sh (provision-script.test.ts).
 */
function runUnit(name: string, script: string, backupEnv = '') {
  const { root, bin, stub } = sandbox(`v1.2.3 ${IMAGE} 30\n`);
  stub('df', `echo "$*" > "${root}/df"; printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/sda1 100 50 50 50%% /\\n'`);
  copyFileSync(join(OPS, script), join(root, script));
  chmodSync(join(root, script), 0o755);
  writeFileSync(join(root, 'backup.env'), `BACKUP_RECIPIENT=age1examplepublickey\nBACKUP_REMOTE=r2-backups:hub-backups\n${backupEnv}`);
  const unit = readFileSync(join(OPS, 'systemd', `${name}.service`), 'utf8').replaceAll('/opt/smartup-hub', root).replaceAll('/var/backups/smartup-hub', join(root, 'disk'));
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: `${bin}:${process.env.PATH}` };
  for (const [, key, value] of unit.matchAll(/^Environment=(\w+)=(.*)$/gm)) env[key!] = value!;
  const result = spawnSync('bash', ['-c', /^ExecStart=(.+)$/m.exec(unit)![1]!], { encoding: 'utf8', env });
  return { result, root };
}

for (const script of SCRIPTS) {
  test(`${script}: без HUB_IMAGE в окружении образ берётся из записи текущего выпуска`, () => {
    const { result, images } = run(script, { current: `v1.2.3 ${IMAGE} 30\n` });
    expect(result.status, result.stderr).toBe(0);
    expect(new Set(images)).toEqual(new Set([IMAGE]));
  });

  test(`${script}: значение администратора не перекрывается, без записи выпуска ошибка названа`, () => {
    expect(new Set(run(script, { current: `v1.2.3 ${IMAGE} 30\n`, image: 'sha256:manual' }).images)).toEqual(new Set(['sha256:manual']));
    const missing = run(script);
    expect(missing.result.status).not.toBe(0);
    expect(missing.result.stderr).toContain('HUB_IMAGE');
  });
}

// Служба, её сценарий и отметка, которую он оставляет в каталоге копий.
const COPIES = [
  ['hub-backup', 'backup.sh', 'last-success'],
  ['hub-base-backup', 'base-backup.sh', 'base/last-success'],
  ['hub-audit-export', 'audit-export.sh', 'audit/last-exported'],
] as const;

for (const [name, script, mark] of COPIES) {
  test(`${name}: копии идут в каталог BACKUP_DIR из файла службы, значение в backup.env важнее`, () => {
    const box = runUnit(name, script);
    expect(box.result.status, box.result.stderr).toBe(0);
    expect(existsSync(join(box.root, 'disk', mark))).toBe(true);

    const own = runUnit(name, script, 'BACKUP_DIR="$HUB_DIR/own"\n');
    expect(own.result.status, own.result.stderr).toBe(0);
    expect(existsSync(join(own.root, 'own', mark))).toBe(true);
    expect(existsSync(join(own.root, 'disk'))).toBe(false);
  });
}

test('hub-host-watch: место на диске считается по каталогу копий из файла службы', () => {
  const { result, root } = runUnit('hub-host-watch', 'host-watch.sh');
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(root, 'df'), 'utf8').trim()).toBe(`-P /var/lib/docker/volumes ${root}/disk`);
});
