#!/usr/bin/env python3
"""Move a Docker Compose installation as one encrypted archive."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
from getpass import getpass
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from uuid import uuid4


HELPER = "busybox:1.37.0"
FORMAT = "grm-site-1"
VOLUME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*\Z")
HISTORY_EXCLUDES = {
    "node_modules", "dist", "__pycache__", "coverage", "test-results", "playwright-report"
}


class TransferError(Exception):
    pass


def run(args, *, cwd=None, stdout=None, stdin=None):
    return subprocess.run(args, cwd=cwd, stdin=stdin, stdout=stdout, check=True)


def output(args, *, cwd=None):
    return run(args, cwd=cwd, stdout=subprocess.PIPE).stdout.decode()


def platform():
    return output(["docker", "version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"]).strip()


class Site:
    def __init__(self, path, https=False, project=None):
        self.path = path
        self.command = ["docker", "compose", "--project-directory", str(path)]
        if project:
            self.command += ["--project-name", project]
        self.command += ["-f", "docker-compose.yml"]
        if https:
            self.command += ["-f", "docker-compose.https.yml"]
        self.config = json.loads(output(self.command + ["config", "--format", "json"], cwd=path))
        self.https = https
        self.name = self.config["name"]
        self.services = set(self.config["services"])
        self.volumes = {}
        for key, spec in self.config.get("volumes", {}).items():
            if not VOLUME.fullmatch(key) or not VOLUME.fullmatch(spec["name"]):
                raise TransferError("В проекте есть неподдерживаемое имя тома.")
            if spec.get("external") or spec.get("driver", "local") != "local" or spec.get("driver_opts"):
                raise TransferError("Перенос поддерживает локальные управляемые тома Docker Compose.")
            self.volumes[key] = spec["name"]
        for service in self.config["services"].values():
            for mount in service.get("volumes", ()):
                if mount["type"] == "bind":
                    source = Path(mount["source"]).resolve()
                    if not source.is_relative_to(path) or excluded(source.relative_to(path)):
                        raise TransferError("Некоторые подключённые файлы находятся вне переносимой папки проекта.")
                    if not source.exists():
                        raise TransferError(f"Файл подключения отсутствует: {source.relative_to(path)}")
                elif mount["type"] == "volume" and mount.get("source") not in self.volumes:
                    raise TransferError("Для переноса все тома должны иметь имена в Docker Compose.")

    def compose(self, *args):
        run(self.command + list(args), cwd=self.path)

    def containers(self, all_containers=False):
        args = ["docker", "ps", *(["-a"] if all_containers else []),
                "--filter", f"label=com.docker.compose.project={self.name}",
                "--format", '{{.Label "com.docker.compose.service"}}']
        return set(output(args).splitlines())

    def stop(self, services):
        if services:
            self.compose("stop", "--timeout", "120", *sorted(services))

    def start(self, services):
        if services:
            self.compose("start", *sorted(services))


def excluded(path):
    if any(part in HISTORY_EXCLUDES for part in path.parts):
        return True
    name = path.name
    return name.endswith((".grmsite", ".grmsite.part")) or name.startswith(".grm-site-")


def archive_project(project, target):
    def pack(entry):
        relative = PurePosixPath(entry.name)
        if excluded(relative):
            return None
        if not (entry.isfile() or entry.isdir()):
            raise TransferError(f"В папке проекта обнаружен специальный файл или символическая ссылка: {entry.name}")
        return entry

    with tarfile.open(target, "w:gz") as archive:
        archive.add(project, arcname=".", filter=pack)


def read_password(confirm):
    password = getpass("Пароль полного архива: ")
    if not password or len(password) > 256 or (confirm and len(password) < 15):
        raise TransferError("Пароль нового архива должен содержать от 15 до 256 символов.")
    if confirm and getpass("Повторите пароль полного архива: ") != password:
        raise TransferError("Пароли не совпадают.")
    return password


@contextmanager
def cipher_stream(stage, password, encrypt, archive):
    # GnuPG handles the OpenPGP encryption and authenticated decryption.
    home = stage / "gpg"
    home.mkdir(mode=0o700, exist_ok=True)
    reader, writer = os.pipe()
    process = None
    try:
        args = [
            "gpg", "--no-options", "--homedir", str(home), "--batch", "--yes",
            "--no-symkey-cache", "--pinentry-mode", "loopback", "--passphrase-fd", str(reader),
        ]
        if encrypt:
            args += ["--symmetric", "--cipher-algo", "AES256", "--compress-algo", "none",
                     "--output", str(archive)]
        else:
            args += ["--decrypt", "--", str(archive)]
        process = subprocess.Popen(
            args, stdin=subprocess.PIPE if encrypt else subprocess.DEVNULL,
            stdout=subprocess.DEVNULL if encrypt else subprocess.PIPE,
            stderr=subprocess.DEVNULL, pass_fds=(reader,),
        )
        payload = password.encode() + b"\n"
        os.write(writer, payload)
    except BaseException:
        if process is not None:
            process.kill()
            process.wait()
        raise
    finally:
        os.close(writer)
        os.close(reader)

    stream = process.stdin if encrypt else process.stdout
    try:
        with stream:
            yield stream
    except BaseException:
        if process.poll() is None:
            process.kill()
        process.wait()
        raise
    else:
        if process.wait():
            if encrypt:
                raise TransferError("Не удалось записать зашифрованный архив.")
            raise TransferError("Не удалось открыть архив. Проверьте пароль и целостность файла.")


def checksum(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def volume_archives(stage, volumes, restore=False):
    mode = "" if restore else ",readonly"
    helper = "grm-site-transfer-" + uuid4().hex
    mounts = []
    for key, name in volumes.items():
        if output(["docker", "ps", "-q", "--filter", f"volume={name}"]).strip():
            raise TransferError(f"Том {name} ещё подключён к работающему контейнеру.")
        mounts += [
            "--mount", f"type=volume,source={name},target=/volumes/{key},volume-nocopy{mode}"
        ]
    try:
        run(
            ["docker", "run", "--rm", "-d", "--name", helper, "--network", "none",
             "--read-only", "--user", "0:0", *mounts, "--entrypoint", "tail",
             HELPER, "-f", "/dev/null"],
            stdout=subprocess.DEVNULL,
        )
        for key in volumes:
            command = [
                "docker", "exec", "-i", helper, "tar",
                "-xzf" if restore else "-czf", "-", "--numeric-owner", "-C", f"/volumes/{key}",
            ]
            path = stage / f"volume-{key}.tar.gz"
            if restore:
                print(f"Восстанавливаем том {key}.", flush=True)
                with path.open("rb") as archive:
                    run(command, stdin=archive)
            else:
                print(f"Копируем том {key}.", flush=True)
                with path.open("wb") as archive:
                    run(command + ["."], stdout=archive)
    finally:
        subprocess.run(["docker", "rm", "--force", helper], check=False,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def write_bundle(stage, archive, manifest, password):
    manifest_path = stage / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
    descriptor, temporary = tempfile.mkstemp(prefix=".grm-site-", dir=archive.parent)
    os.close(descriptor)
    path = Path(temporary)
    try:
        with cipher_stream(stage, password, True, path) as encrypted:
            with tarfile.open(fileobj=encrypted, mode="w|") as bundle:
                bundle.add(manifest_path, arcname=manifest_path.name)
                for name in manifest["files"]:
                    bundle.add(stage / name, arcname=name)
        # Keep the older copy even if two exports use the same destination.
        os.link(path, archive)
    finally:
        path.unlink(missing_ok=True)


def export_site(args, stage):
    root = args.project_dir.resolve()
    archive = args.archive.resolve()
    if archive.exists() or not archive.parent.is_dir():
        raise TransferError("Укажите новый файл в существующей папке.")
    if archive.is_relative_to(root) and not archive.name.endswith(".grmsite"):
        raise TransferError("Для архива в папке проекта используйте расширение .grmsite.")
    if not (root / ".env").is_file():
        raise TransferError("В папке проекта отсутствует рабочий файл .env.")
    site = Site(root, args.https, args.project_name)
    containers = site.containers(all_containers=True)
    if not containers or containers - site.services:
        raise TransferError("Состав контейнеров не совпадает с проектом. Проверьте папку, имя проекта и флаг --https.")
    if "https" in site.services and "https" not in containers:
        raise TransferError("HTTPS-контейнер не найден. Проверьте режим запуска проекта.")
    for name in site.volumes.values():
        output(["docker", "volume", "inspect", name])
    ensure_helper_image()
    source_platform = platform()
    password = read_password(confirm=True)
    running = site.containers()
    files = ["project.tar.gz", *(f"volume-{key}.tar.gz" for key in site.volumes)]
    needs_restart = True
    try:
        print("Останавливаем веб-доступ и Worker, затем базы данных.", flush=True)
        site.stop(running & {"https", "web"})
        site.stop(running & {"worker", "api", "backup"})
        site.stop(site.containers())
        if site.containers():
            raise TransferError("Контейнеры проекта ещё работают. Архив не создан.")
        for service in running & {"postgres", "redis"}:
            container = output(site.command + ["ps", "-aq", service], cwd=site.path).strip()
            exit_code = output(["docker", "inspect", "--format", "{{.State.ExitCode}}", container]).strip()
            if exit_code != "0":
                raise TransferError(f"{service} остановился с кодом {exit_code}. Снимок не создан.")
        archive_project(root, stage / "project.tar.gz")
        volume_archives(stage, site.volumes)
        if not args.keep_stopped:
            site.start(running)
            needs_restart = False
        manifest = {
            "format": FORMAT, "createdAt": datetime.now(timezone.utc).isoformat(),
            "platform": source_platform, "https": site.https,
            "volumes": sorted(site.volumes), "files": {name: checksum(stage / name) for name in files},
        }
        write_bundle(stage, archive, manifest, password)
        needs_restart = False
    finally:
        if needs_restart:
            site.start(running)
    print(f"Архив готов: {archive}")
    if args.keep_stopped:
        print("Исходный сайт оставлен остановленным для переключения на новую установку.")


def open_bundle(stage, archive):
    password = read_password(confirm=False)
    members = set()
    try:
        with cipher_stream(stage, password, False, archive) as plain:
            with tarfile.open(fileobj=plain, mode="r|") as bundle:
                for entry in bundle:
                    name = entry.name
                    if (not entry.isfile() or name in members or len(members) >= 100
                            or not (name in {"manifest.json", "project.tar.gz"}
                                    or re.fullmatch(r"volume-[a-zA-Z0-9][a-zA-Z0-9_.-]*\.tar\.gz", name))):
                        raise TransferError("Архив содержит неподдерживаемые файлы.")
                    if name == "manifest.json" and entry.size > 64 * 1024:
                        raise TransferError("Не удалось прочитать описание архива.")
                    members.add(name)
                    with bundle.extractfile(entry) as source, (stage / name).open("xb") as target:
                        shutil.copyfileobj(source, target)
            while plain.read(1024 * 1024):
                pass
    except (tarfile.TarError, EOFError) as error:
        raise TransferError("Не удалось открыть архив. Проверьте пароль и целостность файла.") from error
    try:
        manifest = json.loads((stage / "manifest.json").read_text(encoding="utf-8"))
        volumes = manifest["volumes"]
        if (manifest["format"] != FORMAT or not isinstance(manifest["https"], bool)
                or not isinstance(manifest["platform"], str) or not isinstance(volumes, list)
                or any(not isinstance(key, str) or not VOLUME.fullmatch(key) for key in volumes)
                or len(set(volumes)) != len(volumes)):
            raise ValueError()
        expected = {"project.tar.gz", *(f"volume-{key}.tar.gz" for key in volumes)}
        if set(manifest["files"]) != expected or members != expected | {"manifest.json"}:
            raise ValueError()
    except (OSError, KeyError, TypeError, ValueError) as error:
        raise TransferError("Описание архива не соответствует его содержимому.") from error
    for name in expected:
        if checksum(stage / name) != manifest["files"][name]:
            raise TransferError(f"Контрольная сумма файла {name} не совпадает.")
    return manifest


def validated_members(archive):
    seen = set()
    for entry in archive:
        path = PurePosixPath(entry.name)
        if (path.is_absolute() or ".." in path.parts or path in seen
                or not (entry.isdir() or entry.isfile()) or (not path.parts and not entry.isdir())):
            raise TransferError("Архив содержит неподдерживаемые пути или типы файлов.")
        seen.add(path)
        yield entry, path


def unpack_project(archive_path, destination):
    with tarfile.open(archive_path, "r:gz") as archive:
        for entry, path in validated_members(archive):
            target = destination.joinpath(*path.parts)
            if entry.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(entry) as source, target.open("xb") as stream:
                    shutil.copyfileobj(source, stream)
                mode = 0o600 if target.name == ".env" else stat.S_IMODE(entry.mode) & 0o777
                target.chmod(mode)


def restore_site(args, stage):
    destination = args.destination.resolve()
    if destination.exists() or not destination.parent.is_dir():
        raise TransferError("Укажите новый каталог в существующей папке. Текущий сайт останется на месте.")
    manifest = open_bundle(stage, args.archive.resolve(strict=True))
    if manifest["platform"] != platform():
        raise TransferError("Для восстановления томов PostgreSQL нужна та же архитектура Docker.")
    for key in manifest["volumes"]:
        with tarfile.open(stage / f"volume-{key}.tar.gz", "r:gz") as archive:
            for _ in validated_members(archive):
                pass
    ensure_helper_image()
    destination.mkdir(mode=0o700)
    created = []
    try:
        unpack_project(stage / "project.tar.gz", destination)
        site = Site(destination, manifest["https"], args.project_name)
        if set(site.volumes) != set(manifest["volumes"]):
            raise TransferError("Тома в архиве не совпадают с настройками Docker Compose.")
        if site.containers(all_containers=True):
            raise TransferError("На сервере уже есть контейнеры с таким именем проекта.")
        existing = set(output(["docker", "volume", "ls", "--format", "{{.Name}}"]).splitlines())
        if existing.intersection(site.volumes.values()):
            raise TransferError("На сервере уже есть тома с такими именами. Выберите другое имя проекта.")
        restore_id = str(uuid4())
        for key, name in site.volumes.items():
            run(["docker", "volume", "create", "--driver", "local",
                 "--label", f"com.docker.compose.project={site.name}",
                 "--label", f"com.docker.compose.volume={key}",
                 "--label", f"org.grm.restore={restore_id}", name], stdout=subprocess.DEVNULL)
            labels = output(["docker", "volume", "inspect", "--format", "{{json .Labels}}", name])
            if json.loads(labels).get("org.grm.restore") != restore_id:
                raise TransferError(f"Том {name} занят другой установкой.")
            created.append(name)
        volume_archives(stage, site.volumes, restore=True)
    except BaseException:
        for volume in reversed(created):
            subprocess.run(["docker", "volume", "rm", volume], check=False, stdout=subprocess.DEVNULL)
        shutil.rmtree(destination)
        raise
    print(f"Установка восстановлена в {destination}. Проверьте адрес и .env перед запуском.")
    print("Команда запуска из этой папки:")
    prefix = "docker compose"
    if args.project_name:
        prefix += " --project-name " + site.name
    if manifest["https"]:
        prefix += " -f docker-compose.yml -f docker-compose.https.yml"
    print(prefix + " up -d --build --wait")


def ensure_helper_image():
    result = subprocess.run(
        ["docker", "image", "inspect", HELPER], check=False,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if result.returncode:
        run(["docker", "pull", HELPER])


def main():
    parser = argparse.ArgumentParser(description="Полная копия и перенос сайта Google Region Monitor")
    commands = parser.add_subparsers(dest="command", required=True)
    export = commands.add_parser("export", help="сохранить сайт в зашифрованный архив")
    export.add_argument("archive", type=Path)
    export.add_argument("--project-dir", type=Path, default=Path.cwd())
    export.add_argument("--project-name")
    export.add_argument("--https", action="store_true")
    export.add_argument("--keep-stopped", action="store_true")
    restore = commands.add_parser("restore", help="восстановить архив в новой папке и новых томах")
    restore.add_argument("archive", type=Path)
    restore.add_argument("destination", type=Path)
    restore.add_argument("--project-name")
    inspect = commands.add_parser("inspect", help="проверить архив без запуска сайта")
    inspect.add_argument("archive", type=Path)
    args = parser.parse_args()
    if shutil.which("gpg") is None:
        raise TransferError("Нужен GnuPG. На Ubuntu пакет называется gnupg.")
    with tempfile.TemporaryDirectory(prefix=".grm-site-") as directory:
        stage = Path(directory)
        if args.command == "export":
            lock_path = args.project_dir.resolve() / ".grm-site-transfer.lock"
            descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "r+") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as error:
                    raise TransferError("Этот сайт уже копируется.") from error
                export_site(args, stage)
        elif args.command == "restore":
            restore_site(args, stage)
        else:
            manifest = open_bundle(stage, args.archive.resolve(strict=True))
            print("Архив проверен.")
            print("Создан:", manifest["createdAt"])
            print("Платформа:", manifest["platform"])
            print("Тома:", ", ".join(manifest["volumes"]))


if __name__ == "__main__":
    try:
        main()
    except TransferError as failure:
        print(str(failure), file=sys.stderr)
        sys.exit(1)
    except subprocess.CalledProcessError:
        print("Команда Docker завершилась с ошибкой. Проверьте сообщения выше.", file=sys.stderr)
        sys.exit(1)
    except (OSError, EOFError, ValueError, tarfile.TarError) as failure:
        print(f"Не удалось выполнить перенос: {failure}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("Перенос прерван.", file=sys.stderr)
        sys.exit(130)
