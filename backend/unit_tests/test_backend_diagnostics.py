import importlib.util
from pathlib import Path
import subprocess


def load_diagnostics():
    path = Path(__file__).resolve().parents[2] / ".github" / "scripts" / "backend_diagnostics.py"
    spec = importlib.util.spec_from_file_location("backend_diagnostics", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_diagnostics_include_health_state_and_complete_redacted_logs(tmp_path, monkeypatch, capsys):
    diagnostics = load_diagnostics()
    env_file = tmp_path / ".env.production"
    env_file.write_text("ADMIN_PASSWORD=example-secret/!\nDATABASE_URL=postgresql://u:url%40secret@db/db?access_token=query-secret\n")
    secrets = diagnostics.secrets_to_redact(env_file, {"CI_TOKEN": "token-value", "ADMIN_PASSWORD": "override-secret"})
    monkeypatch.setattr(diagnostics, "secrets_to_redact", lambda *_: secrets)
    logs = "Traceback (most recent call last):\n" + "line\n" * 150 + "RuntimeError: example-secret/! override-secret example-secret%2f%21 url%40secret url@secret token-value query-secret\n"

    def fake_run(*args):
        if args[1:3] == ("compose", "ps"):
            output = "compose warning\nabcdef0123456789\n"
        elif args[1] == "inspect" and ".RestartCount" in args[3]:
            output = "3\n"
        elif args[1] == "inspect":
            output = '{"Status":"unhealthy","ExitCode":1,"Health":{"Log":[{"Output":"example-secret/!"}]}}\n'
        else:
            output = logs
        return subprocess.CompletedProcess(args, 0, output)

    monkeypatch.setattr(diagnostics, "run", fake_run)
    diagnostics.main()
    result = capsys.readouterr().out
    assert '"ExitCode":1' in result and '"Health"' in result
    assert "restart count: 3" in result
    assert result.count("line\n") == 150 and "Traceback" in result and "RuntimeError" in result
    for secret in ("example-secret/!", "override-secret", "example-secret%2f%21", "url%40secret", "url@secret", "token-value", "query-secret"):
        assert secret not in result
