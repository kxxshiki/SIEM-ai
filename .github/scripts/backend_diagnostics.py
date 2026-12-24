"""Report backend container state and full logs, redacting configured secrets."""
import json
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import parse_qsl, quote, quote_plus, unquote, urlsplit


SECRET_NAME = re.compile(r"PASSWORD|PASSWD|SECRET|TOKEN|(?:^|_)KEY(?:_|$)|CREDENTIAL|AUTH", re.I)


def secrets_to_redact(env_path, environ):
    values = list(environ.items())
    if env_path.exists():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            name, sep, value = line.partition("=")
            if sep and not name.lstrip().startswith("#"):
                values.append((name.strip(), value.strip().strip("\"'")))
    secrets = set()
    for name, value in values:
        if not value:
            continue
        if SECRET_NAME.search(name):
            secrets.add(value)
        if name.upper().endswith(("_URL", "_URI")):
            try:
                parsed = urlsplit(value)
                password = parsed.password
            except ValueError:
                continue
            if password:
                secrets.update((password, unquote(password)))
            elif parsed.username:
                secrets.add(unquote(parsed.username))
            secrets.update(v for k, v in parse_qsl(parsed.query) if v and SECRET_NAME.search(k))
    variants = set()
    for value in secrets:
        encoded = (quote(value, safe=""), quote_plus(value, safe=""))
        variants.update((value, *encoded, json.dumps(value)[1:-1]))
        variants.update(re.sub(r"%[0-9A-F]{2}", lambda match: match.group().lower(), item) for item in encoded)
    return sorted((value for value in variants if value), key=len, reverse=True)


def redact(text, secrets):
    for value in secrets:
        text = text.replace(value, "[REDACTED]")
    return text


def run(*args):
    try:
        return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              text=True, errors="replace", check=False)
    except OSError as exc:
        return subprocess.CompletedProcess(args, 1, str(exc))


def main():
    secrets = secrets_to_redact(Path(".env.production"), os.environ)
    containers = run("docker", "compose", "ps", "--all", "--quiet", "backend")
    ids = [line.strip() for line in containers.stdout.splitlines()
           if re.fullmatch(r"[0-9a-f]{12,64}", line.strip())]
    if containers.returncode or not ids:
        print("Backend container unavailable:", redact(containers.stdout, secrets))
        return
    for container in ids:
        state = run("docker", "inspect", "--format", "{{json .State}}", container)
        restarts = run("docker", "inspect", "--format", "{{json .RestartCount}}", container)
        print("Backend state (including health-check history):")
        print(redact(state.stdout, secrets))
        print("Backend restart count:", redact(restarts.stdout.strip(), secrets))
        logs = run("docker", "logs", "--timestamps", container)
        print("Complete backend container logs:")
        print(redact(logs.stdout, secrets))
        if logs.returncode:
            print("Could not retrieve backend logs (exit code %d)." % logs.returncode)


if __name__ == "__main__":
    main()
