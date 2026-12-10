"""Unit tests for the Python CLI layer (no browser, no network, no torch)."""

from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from gphotos_cli import bridge, cli, config, lock, monitor  # noqa: E402

KEY = "AF1Qip" + "A1b2C3d4E5f6G7h8I9j0"
KEY2 = "AF1Qip" + "Z9y8X7w6V5u4T3s2R1q0"


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def make_bin(path: Path, body: str) -> Path:
    path.write_text("#!/bin/sh\n" + body + "\n", encoding="utf-8")
    path.chmod(0o755)
    return path


def run_cli(argv: list[str], capsys) -> tuple[int, str, str]:
    code = 0
    try:
        cli.main(argv)
    except SystemExit as exc:  # pytest.raises not needed for most cases
        code = int(exc.code or 0)
    captured = capsys.readouterr()
    return code, captured.out, captured.err


# ---------------------------------------------------------------------------
# config.py
# ---------------------------------------------------------------------------


def test_state_dir_precedence(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("GPHOTOS_STATE_DIR", raising=False)
    assert config.resolve_state_dir() == Path(tmp_path / "home") / ".config" / "gphotos"
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path / "env-state"))
    assert config.resolve_state_dir() == tmp_path / "env-state"
    assert config.resolve_state_dir(str(tmp_path / "explicit")) == tmp_path / "explicit"


@pytest.mark.parametrize(
    ("modern", "legacy", "expected"),
    [
        ("config.json", "gphotos_lab.config.json", "config.json"),
        (None, "gphotos_lab.config.json", "gphotos_lab.config.json"),
        (None, None, "config.json"),
        ("config.json", None, "config.json"),
    ],
)
def test_config_file_fallback(tmp_path, modern, legacy, expected):
    for name in (modern, legacy):
        if name:
            (tmp_path / name).write_text("{}", encoding="utf-8")
    assert config.resolve_config_file(tmp_path).name == expected


def test_ignored_trip_and_log_fallbacks(tmp_path):
    (tmp_path / "gphotos_lab_ignored.json").write_text('{"keys": {}}', encoding="utf-8")
    (tmp_path / "gphotos_trip_state.json").write_text('{"active": false}', encoding="utf-8")
    (tmp_path / "gphotos_lab.log").write_text("old\n", encoding="utf-8")

    assert config.resolve_ignored_file(tmp_path).name == "gphotos_lab_ignored.json"
    assert config.resolve_trip_state_file(tmp_path).name == "gphotos_trip_state.json"
    assert config.resolve_log_file(tmp_path).name == "gphotos_lab.log"

    (tmp_path / "ignored.json").write_text('{"keys": {}}', encoding="utf-8")
    (tmp_path / "trip_state.json").write_text('{"active": false}', encoding="utf-8")
    (tmp_path / "gphotos.log").write_text("new\n", encoding="utf-8")

    assert config.resolve_ignored_file(tmp_path).name == "ignored.json"
    assert config.resolve_trip_state_file(tmp_path).name == "trip_state.json"
    assert config.resolve_log_file(tmp_path).name == "gphotos.log"


def test_default_filenames_when_state_dir_empty(tmp_path):
    assert config.resolve_ignored_file(tmp_path).name == "ignored.json"
    assert config.resolve_trip_state_file(tmp_path).name == "trip_state.json"
    assert config.resolve_log_file(tmp_path).name == "gphotos.log"
    assert config.resolve_config_file(tmp_path).name == "config.json"


def test_thumb_dir_precedence(tmp_path, monkeypatch):
    monkeypatch.delenv("GPHOTOS_THUMB_DIR", raising=False)
    state = tmp_path / "state"
    assert config.resolve_thumb_dir({}, state) == state / "thumbs"
    monkeypatch.setenv("GPHOTOS_THUMB_DIR", str(tmp_path / "env-thumbs"))
    assert config.resolve_thumb_dir({}, state) == tmp_path / "env-thumbs"
    assert config.resolve_thumb_dir({"thumbDir": "~/custom"}, state) == Path(
        "~/custom"
    ).expanduser()


def test_model_dir_and_runner_path(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.delenv("GPHOTOS_MODEL_DIR", raising=False)
    assert config.resolve_model_dir() == Path(tmp_path / "home") / ".cache" / "gphotos" / "models"
    monkeypatch.setenv("GPHOTOS_MODEL_DIR", str(tmp_path / "models"))
    assert config.resolve_model_dir() == tmp_path / "models"
    runner = config.get_js_runner_path()
    assert runner.name == "runner.mjs"
    assert runner.parent.name == "js"


def test_env_file_resolution(tmp_path, monkeypatch):
    monkeypatch.delenv("GPHOTOS_ENV_FILE", raising=False)
    state = tmp_path / "cfg" / "gphotos"
    state.mkdir(parents=True)
    assert config.resolve_env_file(state) == state / ".env"
    (state.parent / ".env").write_text("A=1\n", encoding="utf-8")
    assert config.resolve_env_file(state) == state.parent / ".env"
    (state / ".env").write_text("B=2\n", encoding="utf-8")
    assert config.resolve_env_file(state) == state / ".env"
    monkeypatch.setenv("GPHOTOS_ENV_FILE", str(tmp_path / "from-env"))
    assert config.resolve_env_file(state) == tmp_path / "from-env"
    assert config.resolve_env_file(state, str(tmp_path / "explicit")) == tmp_path / "explicit"


def test_load_config_handles_missing_and_invalid(tmp_path):
    assert config.load_config(tmp_path) == {}
    (tmp_path / "config.json").write_text("{not json", encoding="utf-8")
    assert config.load_config(tmp_path) == {}
    (tmp_path / "config.json").write_text("[1, 2]", encoding="utf-8")
    assert config.load_config(tmp_path) == {}
    (tmp_path / "config.json").write_text('{"thumbDir": "x"}', encoding="utf-8")
    assert config.load_config(tmp_path) == {"thumbDir": "x"}


def test_load_config_legacy_name(tmp_path):
    (tmp_path / "gphotos_lab.config.json").write_text(
        '{"locationBackfillMaxHours": 8}', encoding="utf-8"
    )
    assert config.load_config(tmp_path)["locationBackfillMaxHours"] == 8


def test_load_dotenv_parsing(tmp_path):
    env = tmp_path / ".env"
    env.write_text(
        "\n".join(
            [
                "# comment",
                "",
                "PLAIN=value",
                "export EXPORTED=yes",
                "QUOTED='single value'",
                'DOUBLE="double value"',
                "SPACED = padded ",
                "HASH=not#comment",
                "BROKEN",
                "EMPTY=",
            ]
        ),
        encoding="utf-8",
    )
    values = config.load_dotenv(env)
    assert values["PLAIN"] == "value"
    assert values["EXPORTED"] == "yes"
    assert values["QUOTED"] == "single value"
    assert values["DOUBLE"] == "double value"
    assert values["SPACED"] == "padded"
    assert values["HASH"] == "not#comment"
    assert values["EMPTY"] == ""
    assert "BROKEN" not in values
    assert config.load_dotenv(tmp_path / "missing.env") == {}


def test_apply_proxy_env_does_not_override(tmp_path, monkeypatch):
    for key in ("HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HTTP_PROXY", "http://keep-me")
    config.apply_proxy_env(
        {
            "HTTPS_PROXY": "http://proxy:8080",
            "HTTP_PROXY": "http://ignored:1",
            "https_proxy": "http://proxy:8080",
        }
    )
    assert os.environ["HTTPS_PROXY"] == "http://proxy:8080"
    assert os.environ["https_proxy"] == "http://proxy:8080"
    assert os.environ["HTTP_PROXY"] == "http://keep-me"
    assert "NO_PROXY" not in os.environ


def test_no_personal_paths_or_secrets_in_python_sources():
    forbidden = (
        "/" + "Users" + "/",
        "max" + "im",
        "AI" + "za",
        "s" + "k-",
        "BEGIN " + "PRIVATE KEY",
    )
    coordinate = re.compile(r"-?\d{1,3}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}")
    owned = [
        SRC / "gphotos_cli" / name
        for name in ("config.py", "lock.py", "bridge.py", "monitor.py", "cli.py")
    ]
    files = owned + [Path(__file__)]
    for path in files:
        assert path.is_file(), f"missing owned file {path}"
        text = path.read_text(encoding="utf-8")
        for needle in forbidden:
            assert needle not in text, f"{needle!r} found in {path}"
        if path in owned:
            assert not coordinate.search(text), f"hardcoded coordinates in {path}"
            assert not re.search(r"\b\d{1,3}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}", text)


# ---------------------------------------------------------------------------
# lock.py
# ---------------------------------------------------------------------------


def test_acquire_lock_writes_holder_and_releases(tmp_path):
    lock_path = tmp_path / ".gphotos.lock"
    with lock.acquire_lock(lock_path, 1.0, cmd_info=["scan", "--days", "7"]):
        holder = json.loads(lock_path.read_text(encoding="utf-8"))
        assert holder["pid"] == os.getpid()
        assert holder["cmd"] == "scan --days 7"
    assert lock_path.read_text(encoding="utf-8") == ""
    with lock.acquire_lock(lock_path, 1.0):
        pass


def test_acquire_lock_timeout_rc_75(tmp_path):
    lock_path = tmp_path / ".gphotos.lock"
    with lock.acquire_lock(lock_path, 1.0, cmd_info=["first"]):
        started = time.monotonic()
        with pytest.raises(lock.LockTimeout) as excinfo:
            with lock.acquire_lock(lock_path, 0.3):
                pass
        elapsed = time.monotonic() - started
    assert excinfo.value.rc == lock.LOCK_TIMEOUT_RC == 75
    assert elapsed >= 0.3
    assert "first" in str(excinfo.value)


def test_acquire_lock_thread_contention(tmp_path):
    lock_path = tmp_path / "contended.lock"
    started = threading.Event()
    errors: list[BaseException] = []

    def contender() -> None:
        try:
            with lock.acquire_lock(lock_path, 5.0):
                pass
        except BaseException as exc:  # pragma: no cover - reported below
            errors.append(exc)
        finally:
            started.set()

    with lock.acquire_lock(lock_path, 1.0):
        thread = threading.Thread(target=contender)
        thread.start()
        assert started.wait(0.5) is False  # still blocked while we hold it
    thread.join(5.0)
    assert started.is_set()
    assert errors == []
    with lock.acquire_lock(lock_path, 0.5):
        pass


def test_atomic_write_text(tmp_path):
    target = tmp_path / "nested" / "state.json"
    lock.atomic_write_text(target, '{"a": 1}\n')
    assert target.read_text(encoding="utf-8") == '{"a": 1}\n'
    assert list(target.parent.glob("*.tmp")) == []
    lock.atomic_write_text(target, "replaced")
    assert target.read_text(encoding="utf-8") == "replaced"


def test_append_log_and_rotation(tmp_path):
    log_path = tmp_path / "gphotos.log"
    lock_path = tmp_path / ".log.lock"
    lock.append_log(log_path, lock_path, "===== h1 cmd=scan rc=0 =====", "line one")
    lock.append_log(log_path, lock_path, "===== h2 cmd=put rc=1 =====", "line two\nline three")
    text = log_path.read_text(encoding="utf-8")
    assert "cmd=scan rc=0" in text
    assert "line three" in text
    assert text.endswith("\n")

    for index in range(30):
        lock.append_log(log_path, lock_path, f"header {index}", f"body {index}", max_lines=20)
    rotated = log_path.read_text(encoding="utf-8").splitlines()
    assert len(rotated) <= 20
    assert any("body 29" in line for line in rotated)


def test_append_log_no_header_and_blank_content(tmp_path):
    log_path = tmp_path / "gphotos.log"
    lock.append_log(log_path, tmp_path / "l.lock", "", content="")
    assert log_path.read_text(encoding="utf-8") == ""


def test_record_ignore_adds_and_prunes(tmp_path):
    ignored = tmp_path / "ignored.json"
    lock_path = tmp_path / ".ignored.lock"
    old_ts = int(time.time()) - 61 * 86400
    ignored.write_text(
        json.dumps(
            {
                "keys": {
                    "AF1QipOLD": {"reason": "ignored", "ts": old_ts},
                    "AF1QipKEEP": {"reason": "ignored", "ts": int(time.time())},
                }
            }
        ),
        encoding="utf-8",
    )

    result = lock.record_ignore(ignored, lock_path, KEY, reason="blurry")
    assert result == {"ignored": KEY, "reason": "blurry", "total": 2}
    db = json.loads(ignored.read_text(encoding="utf-8"))
    assert set(db["keys"]) == {KEY, "AF1QipKEEP"}
    assert db["keys"][KEY]["reason"] == "blurry"
    assert db["keys"][KEY]["ts"] > 0
    assert list(tmp_path.glob("*.tmp")) == []


def test_record_ignore_creates_file_and_recovers_from_garbage(tmp_path):
    ignored = tmp_path / "ignored.json"
    ignored.write_text("not json", encoding="utf-8")
    lock.record_ignore(ignored, tmp_path / "l.lock", KEY)
    db = json.loads(ignored.read_text(encoding="utf-8"))
    assert db["keys"][KEY]["reason"] == "ignored"


def test_record_ignore_rejects_empty_key(tmp_path):
    with pytest.raises(ValueError):
        lock.record_ignore(tmp_path / "ignored.json", tmp_path / "l.lock", "")


# ---------------------------------------------------------------------------
# monitor.py
# ---------------------------------------------------------------------------


def test_monitor_idle():
    assert monitor.format_monitor_output(0, 'noise\nRESULT_JSON {"pending": [], "unarchived": []}\n') == (
        "STATUS: IDLE"
    )


def test_monitor_error_on_nonzero_rc():
    out = monitor.format_monitor_output(1, "boom\nError: browser closed\n")
    assert out == "STATUS: ERROR\nERR: Error: browser closed"


def test_monitor_error_without_result_line():
    out = monitor.format_monitor_output(0, "just noise\n未登录\n")
    assert out.splitlines()[0] == "STATUS: ERROR"
    assert out.splitlines()[1] == "ERR: 未登录"


def test_monitor_error_normalizes_timeouts_and_truncates():
    out = monitor.format_monitor_output(0, "Error: Timeout (30000ms) x" * 5)
    assert "(timeout)" in out
    assert "(30000ms)" not in out
    assert len(out.splitlines()[1]) <= 204


def test_monitor_action_needed_full_protocol():
    result = {
        "tripState": {"albumTitle": "Trip Album"},
        "kept": [{"key": KEY}],
        "unarchived": [
            {"key": KEY2, "name": "IMG_2.jpg", "when": "2024-01-02 10:00", "rating": 4, "albums": ["A", "B"]}
        ],
        "pending": [
            {
                "key": KEY,
                "name": "IMG_1.jpg",
                "when": "2024-01-01 09:00",
                "ts": 1,
                "locationName": "Somewhere",
                "residentArea": "no",
                "tripPlan": {"album": "Trip Album"},
                "locationBackfill": {
                    "status": "backfill",
                    "inferredLocationName": "Elsewhere",
                    "deltaMinutes": 12,
                },
                "albums": ["A"],
            }
        ],
        "metaErrors": 2,
    }
    out = monitor.format_monitor_output(0, "RESULT_JSON " + json.dumps(result))
    lines = out.splitlines()
    assert lines[0] == "STATUS: ACTION_NEEDED"
    assert "TRIP_STATE: Trip Album" in lines
    assert "KEPT_COUNT: 1" in lines
    assert any(line.startswith("UNARCHIVED: ") and "rating=4" in line and "albums=A,B" in line for line in lines)
    pending_line = next(line for line in lines if line.startswith("PENDING: "))
    assert "loc=Somewhere" in pending_line
    assert "resident=no" in pending_line
    assert "trip=Trip Album" in pending_line
    assert "backfill=Elsewhere(12m)" in pending_line
    assert "META_ERRORS: 2" in lines
    assert lines[-1] == "META_ERRORS: 2"


def test_monitor_pending_gps_and_defaults():
    result = {
        "pending": [
            {
                "key": KEY,
                "name": "IMG.jpg",
                "when": "2024-01-01",
                "ts": 1,
                "lat": 12.345678,
                "lng": -98.765432,
                "albums": [],
            }
        ]
    }
    out = monitor.format_monitor_output(0, "RESULT_JSON " + json.dumps(result))
    line = next(item for item in out.splitlines() if item.startswith("PENDING: "))
    assert "loc=12.3457,-98.7654" in line
    assert "resident=no" in line
    assert "trip=NONE" in line
    assert "backfill=-" in line
    assert "TRIP_STATE" not in out
    assert "UNARCHIVED" not in out


def test_monitor_meta_errors_alone_trigger_action():
    out = monitor.format_monitor_output(0, 'RESULT_JSON {"metaErrors": 1}')
    assert out.splitlines()[0] == "STATUS: ACTION_NEEDED"
    assert out.splitlines()[-1] == "META_ERRORS: 1"


# ---------------------------------------------------------------------------
# bridge.py
# ---------------------------------------------------------------------------


def test_build_bootstrap_script_contract(tmp_path):
    runner = tmp_path / "runner.mjs"
    script = bridge.build_bootstrap_script(runner, {"mode": "trip_state"}, tmp_path / "state")
    assert 'import { pathToFileURL } from "node:url";' in script
    assert "pathToFileURL(" in script
    assert json.dumps(str(runner)) in script
    assert '{"mode": "trip_state"}' in script
    assert f"stateDir: {json.dumps(str(tmp_path / 'state'))}" in script
    assert 'taskSpace: typeof taskSpace === "function" ? taskSpace : undefined' in script
    assert "await run(" in script


def test_find_bins_env_override(tmp_path, monkeypatch):
    node = make_bin(tmp_path / "node", "exit 0")
    ego = make_bin(tmp_path / "ego-browser", "exit 0")
    monkeypatch.setenv("NODE_BIN", str(node))
    monkeypatch.setenv("EGO_BIN", str(ego))
    assert bridge.find_node_bin() == str(node)
    assert bridge.find_ego_bin() == str(ego)


def test_find_bins_missing(tmp_path, monkeypatch):
    monkeypatch.setenv("NODE_BIN", str(tmp_path / "nope"))
    monkeypatch.setenv("EGO_BIN", str(tmp_path / "nope"))
    monkeypatch.setattr(bridge.shutil, "which", lambda name: None)
    monkeypatch.setattr(bridge, "_is_executable", lambda path: False)
    assert bridge.find_node_bin() is None
    assert bridge.find_ego_bin() is None


def test_extract_result_json_uses_last_line():
    raw = 'RESULT_JSON {"a": 1}\nnoise\nRESULT_JSON {"a": 2}\n'
    assert bridge.extract_result_json(raw) == {"a": 2}
    assert bridge.extract_result_payload(raw) == '{"a": 2}'
    assert bridge.extract_result_json("nothing") is None
    assert bridge.extract_result_json("RESULT_JSON {bad}") is None
    assert bridge.extract_result_json('RESULT_JSON ["list"]') is None


def test_run_js_without_browser_uses_node(tmp_path, monkeypatch):
    node = make_bin(
        tmp_path / "node",
        "cat > /dev/null\necho noise\necho 'RESULT_JSON {\"ok\": true}'",
    )
    monkeypatch.setenv("NODE_BIN", str(node))
    state = tmp_path / "state"
    rc, output, parsed = bridge.run_js({"mode": "trip_state"}, state_dir=state, needs_browser=False, cmd_name="trip")
    assert rc == 0
    assert "noise" in output
    assert parsed == {"ok": True}
    log = (state / "gphotos.log").read_text(encoding="utf-8")
    assert "cmd=trip rc=0" in log
    assert "RESULT_JSON" in log


def test_run_js_without_browser_missing_node(tmp_path, monkeypatch):
    monkeypatch.setattr(bridge, "find_node_bin", lambda: None)
    rc, output, parsed = bridge.run_js({}, state_dir=tmp_path, needs_browser=False)
    assert rc == 127
    assert "node not found" in output
    assert parsed is None


def test_run_js_browser_no_lock(tmp_path, monkeypatch):
    ego = make_bin(tmp_path / "ego-browser", "cat > /dev/null\necho 'RESULT_JSON {\"rc\": 0}'")
    monkeypatch.setenv("EGO_BIN", str(ego))
    monkeypatch.setenv("GPHOTOS_NO_LOCK", "1")
    state = tmp_path / "state"
    rc, output, parsed = bridge.run_js({"mode": "scan"}, state_dir=state, needs_browser=True, cmd_name="scan")
    assert rc == 0
    assert parsed == {"rc": 0}
    assert not (state / ".gphotos.lock").exists() or (state / ".gphotos.lock").read_text() == ""
    assert "cmd=scan rc=0" in (state / "gphotos.log").read_text(encoding="utf-8")


def test_run_js_browser_missing_ego(tmp_path, monkeypatch):
    monkeypatch.setattr(bridge, "find_ego_bin", lambda: None)
    rc, output, parsed = bridge.run_js({}, state_dir=tmp_path, needs_browser=True)
    assert rc == 1
    assert "ego-browser" in output
    assert parsed is None


def test_run_js_lock_timeout_returns_75(tmp_path, monkeypatch):
    ego = make_bin(tmp_path / "ego-browser", "exit 0")
    monkeypatch.setenv("EGO_BIN", str(ego))
    monkeypatch.delenv("GPHOTOS_NO_LOCK", raising=False)
    monkeypatch.setenv("GPHOTOS_LOCK_TIMEOUT", "0.2")
    state = tmp_path / "state"
    state.mkdir()
    with lock.acquire_lock(state / ".gphotos.lock", 1.0, cmd_info=["other"]):
        rc, output, parsed = bridge.run_js({"mode": "scan"}, state_dir=state)
    assert rc == lock.LOCK_TIMEOUT_RC == 75
    assert "lock timeout" in output
    assert parsed is None


def test_run_js_failure_passes_output_and_rc(tmp_path, monkeypatch):
    node = make_bin(tmp_path / "node", "echo 'Error: nope' >&2\nexit 3")
    monkeypatch.setenv("NODE_BIN", str(node))
    rc, output, parsed = bridge.run_js({}, state_dir=tmp_path / "s", needs_browser=False)
    assert rc == 3
    assert "Error: nope" in output
    assert parsed is None


# ---------------------------------------------------------------------------
# cli.py — parsing
# ---------------------------------------------------------------------------


def test_cli_version(capsys):
    code, out, err = run_cli(["--version"], capsys)
    assert code == 0
    assert out.strip().startswith("gphotos-cli ")
    assert err == ""
    code, out, _ = run_cli(["-V"], capsys)
    assert code == 0 and out.startswith("gphotos-cli ")


def test_cli_help_and_unknown(capsys):
    code, out, _ = run_cli(["--help"], capsys)
    assert code == 0
    for sub in (
        "monitor",
        "scan",
        "metadata",
        "trip",
        "thumbs",
        "classify",
        "rate",
        "put",
        "archive",
        "delete",
        "ignore",
        "upload",
        "download",
        "edit",
        "unclassified",
        "--auto-location",
    ):
        assert sub in out
    assert run_cli([], capsys)[0] == 0

    code, out, err = run_cli(["bogus"], capsys)
    assert code == 2
    assert "unknown subcommand: bogus" in err


def test_cli_state_dir_and_env_file_flags(tmp_path, monkeypatch):
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path / "ignored-env"))
    monkeypatch.setenv("GPHOTOS_ENV_FILE", str(tmp_path / "ignored.env"))
    command = cli.parse_command(
        ["--state-dir", str(tmp_path / "state"), "--env-file", str(tmp_path / "e.env"), "trip", "show"]
    )
    assert command.state_dir == tmp_path / "state"
    assert command.env_file == tmp_path / "e.env"
    command = cli.parse_command(["trip", "show"])
    assert command.state_dir == tmp_path / "ignored-env"
    assert command.env_file == tmp_path / "ignored.env"


def test_scan_run_cfg():
    command = cli.parse_command(["scan", "--days", "7", "--limit", "25"])
    assert command.name == "scan"
    assert command.run_cfg == {"mode": "scan", "days": 7, "limit": 25}
    assert command.needs_browser is True
    assert cli.parse_command(["scan"]) == cli.parse_command(["scan"])


def test_monitor_parsing_and_always_zero(tmp_path, monkeypatch, capsys):
    seen: dict[str, object] = {}

    def fake_run_js(run_cfg, *, state_dir, needs_browser=True, cmd_name="run"):
        seen.update(cfg=run_cfg, state_dir=state_dir, browser=needs_browser, name=cmd_name)
        return 5, "Error: scan failed\n", None

    monkeypatch.setattr(cli.bridge, "run_js", fake_run_js)
    code, out, _ = run_cli(["monitor", "--days", "3", "--limit", "4"], capsys)
    assert code == 0
    assert out.splitlines() == ["STATUS: ERROR", "ERR: Error: scan failed"]
    assert seen["cfg"] == {"mode": "scan", "days": 3, "limit": 4}
    assert seen["name"] == "monitor"
    assert seen["browser"] is True
    assert seen["state_dir"] == config.resolve_state_dir()


def test_metadata_aliases_and_flags():
    for alias in ("metadata", "meta", "info"):
        command = cli.parse_command([alias, "--no-download-info", KEY, KEY2])
        assert command.name == "metadata"
        assert command.cmd_name == alias
        assert command.run_cfg == {
            "mode": "metadata",
            "keys": [KEY, KEY2],
            "extra": {"metadata": {"withDownloadInfo": False}},
        }
    command = cli.parse_command(["metadata", "--with-download-info", KEY])
    assert command.run_cfg["extra"] == {"metadata": {"withDownloadInfo": True}}
    with pytest.raises(cli.UsageError, match="usage: gphotos metadata"):
        cli.parse_command(["metadata"])


def test_trip_show_set_clear():
    assert cli.parse_command(["trip", "show"]).run_cfg == {
        "mode": "trip_state",
        "extra": {"trip": {"action": "show"}},
    }
    assert cli.parse_command(["trip"]).run_cfg == cli.parse_command(["trip", "show"]).run_cfg
    assert cli.parse_command(["trip", "show"]).needs_browser is False

    command = cli.parse_command(
        ["trip", "set", "--place", "Kyoto", "--start", "2024.03.01", "--album", "Trip"]
    )
    assert command.run_cfg == {
        "mode": "trip_state",
        "extra": {"trip": {"action": "set", "place": "Kyoto", "start": "2024.03.01", "album": "Trip"}},
    }
    resident = cli.parse_command(["trip", "set", "--resident", "--start=2024.03.02"])
    assert resident.run_cfg["extra"]["trip"] == {"action": "set", "resident": True, "start": "2024.03.02"}
    assert cli.parse_command(["trip", "clear"]).run_cfg["extra"]["trip"] == {"action": "clear"}

    for bad in (
        ["trip", "set", "--place", "Kyoto"],
        ["trip", "set", "--start", "2024.01.01"],
        ["trip", "set", "--place", "Kyoto", "--resident", "--start", "2024.01.01"],
        ["trip", "bogus"],
        ["trip", "show", "extra"],
    ):
        with pytest.raises(cli.UsageError):
            cli.parse_command(bad)


def test_thumbs_parsing():
    command = cli.parse_command(["thumbs", "--limit", "3", KEY])
    assert command.run_cfg == {"mode": "thumbs", "limit": 3, "keys": [KEY]}
    assert cli.parse_command(["thumbs", KEY]).run_cfg == {"mode": "thumbs", "keys": [KEY]}


def test_put_multi_album_and_document():
    command = cli.parse_command(["put", "--album", "A", "--album", "B", "--dry-run", KEY, KEY2])
    assert command.run_cfg == {
        "keys": [KEY, KEY2],
        "mode": "put_keys",
        "albums": ["A", "B"],
        "dryRun": True,
    }

    doc = cli.parse_command(["put", "--document", "trip", KEY])
    assert doc.run_cfg == {
        "keys": [KEY],
        "mode": "put_document",
        "extra": {"document": {"type": "trip", "noArchive": False, "dryRun": False}},
    }
    shot = cli.parse_command(["apply", "--screenshots", "--no-archive", KEY])
    assert shot.name == "put"
    assert shot.run_cfg["extra"]["document"] == {
        "type": "screenshots",
        "noArchive": True,
        "dryRun": False,
    }
    with pytest.raises(cli.UsageError, match="cannot combine"):
        cli.parse_command(["put", "--document", "trip", "--album", "A", KEY])
    with pytest.raises(cli.UsageError, match="at least one --album"):
        cli.parse_command(["put", KEY])
    with pytest.raises(cli.UsageError, match="usage: gphotos put"):
        cli.parse_command(["put", "--album", "A"])


def test_archive_parsing():
    command = cli.parse_command(["archive", "--allow-no-album", KEY, KEY2])
    assert command.run_cfg == {"mode": "archive_keys", "keys": [KEY, KEY2], "allowNoAlbum": True}
    album = cli.parse_command(["archive", "--album", "A", "--limit", "5", "--dry-run"])
    assert album.run_cfg == {
        "dryRun": True,
        "limit": 5,
        "mode": "archive_album",
        "archiveAlbum": "A",
    }
    with pytest.raises(cli.UsageError, match="unknown option --bogus"):
        cli.parse_command(["archive", "--bogus"])


def test_delete_parsing():
    command = cli.parse_command(["delete", KEY, KEY2])
    assert command.run_cfg == {"mode": "trash_keys", "keys": [KEY, KEY2]}
    assert cli.parse_command(["trash", KEY]).name == "delete"

    album = cli.parse_command(
        ["delete", "--album", "A", "--album-key", "ALBUM1", "--all-duplicates", "--force", "--dry-run"]
    )
    assert album.run_cfg == {
        "mode": "delete_album",
        "dryRun": True,
        "extra": {
            "deleteAlbum": {
                "titles": ["A"],
                "albumKeys": ["ALBUM1"],
                "dryRun": True,
                "allDuplicates": True,
                "force": True,
            }
        },
    }
    with pytest.raises(cli.UsageError, match="cannot mix"):
        cli.parse_command(["delete", "--album", "A", KEY])
    with pytest.raises(cli.UsageError):
        cli.parse_command(["delete", "--force", KEY])


def test_download_parsing():
    command = cli.parse_command(
        ["download", "--album", "A", "--out", "dir", "--limit", "3", "--overwrite", "--no-exif-check"]
    )
    assert command.run_cfg == {
        "mode": "download",
        "limit": 3,
        "extra": {
            "download": {
                "verifyExif": False,
                "album": "A",
                "outDir": "dir",
                "limit": 3,
                "overwrite": True,
            }
        },
    }
    keys = cli.parse_command(["download", "-o", "dir", KEY])
    assert keys.run_cfg["keys"] == [KEY]
    assert keys.run_cfg["extra"]["download"]["outDir"] == "dir"
    with pytest.raises(cli.UsageError, match="cannot mix"):
        cli.parse_command(["download", "--album", "A", KEY])
    with pytest.raises(cli.UsageError):
        cli.parse_command(["download"])


def test_upload_parsing():
    command = cli.parse_command(["upload", "--album", "A", "--archive", "a.jpg", "b.jpg"])
    assert command.run_cfg == {
        "mode": "upload",
        "extra": {"upload": {"files": ["a.jpg", "b.jpg"], "album": "A", "archive": True}},
    }
    with pytest.raises(cli.UsageError):
        cli.parse_command(["upload", "--dry-run"])


def test_edit_legacy_flags():
    command = cli.parse_command(
        ["edit", "--date", "2019-08-01", "--time", "14:30:00", "--tz", "+02:00", "--dry-run", KEY]
    )
    assert command.run_cfg == {
        "mode": "edit",
        "keys": [KEY],
        "dryRun": True,
        "extra": {"edit": {"date": "2019-08-01", "time": "14:30:00", "tz": "+02:00"}},
    }
    rewrite = cli.parse_command(["edit", KEY, "--rewrite-exif", "--keep-old", "--write-gps", "--force"])
    assert rewrite.run_cfg["extra"]["edit"] == {
        "replace": False,
        "keepOld": True,
        "force": True,
    }
    replace_yes = cli.parse_command(["edit", KEY, "--date", "2019-08-01", "--replace", "yes"])
    assert replace_yes.run_cfg["extra"]["edit"]["replace"] is True
    replace_no = cli.parse_command(["edit", KEY, "--date", "2019-08-01", "--replace=no"])
    assert replace_no.run_cfg["extra"]["edit"]["replace"] is False
    with pytest.raises(cli.UsageError, match="--replace must be"):
        cli.parse_command(["edit", KEY, "--date", "2019-08-01", "--replace", "maybe"])

    shift = cli.parse_command(["edit", "date", "+1d", KEY])
    assert shift.run_cfg["extra"]["edit"] == {"shift": "+1d"}
    with pytest.raises(cli.UsageError, match="at least one of"):
        cli.parse_command(["edit", KEY, "--keep-old"])
    with pytest.raises(cli.UsageError, match="at least one mediaKey"):
        cli.parse_command(["edit", "--date", "2019-08-01"])
    with pytest.raises(cli.UsageError, match="at least one of"):
        cli.parse_command(["edit", KEY])


def test_edit_location_and_describe_separation():
    command = cli.parse_command(["edit", "location", "Kyoto, Japan", KEY])
    assert command.run_cfg["extra"]["edit"] == {"location": "Kyoto, Japan"}
    cleared = cli.parse_command(["edit", "loc", "--clear", KEY])
    assert cleared.run_cfg["extra"]["edit"] == {"clearLocation": True}
    with pytest.raises(cli.UsageError, match="gphotos describe"):
        cli.parse_command(["edit", "desc", "hello world", "--append", KEY])
    with pytest.raises(cli.UsageError, match="gphotos describe"):
        cli.parse_command(["edit", KEY, "--description", "hello"])
    with pytest.raises(cli.UsageError, match="gphotos describe"):
        cli.parse_command(["edit", KEY, "--clear-description"])
    with pytest.raises(cli.UsageError, match="cannot combine --location"):
        cli.parse_command(["edit", KEY, "--location", "X", "--clear-location"])


def test_describe_parsing():
    pos = cli.parse_command(["describe", KEY, "hello world"])
    assert pos.run_cfg == {
        "mode": "describe",
        "keys": [KEY],
        "extra": {"describe": {"text": "hello world"}},
    }
    flagged = cli.parse_command(["describe", KEY, "--text", "day 2", "--append", "--dry-run"])
    assert flagged.run_cfg == {
        "mode": "describe",
        "keys": [KEY],
        "dryRun": True,
        "extra": {"describe": {"text": "day 2", "append": True}},
    }
    cleared = cli.parse_command(["describe", KEY, "--clear"])
    assert cleared.run_cfg == {
        "mode": "describe",
        "keys": [KEY],
        "extra": {"describe": {"clear": True}},
    }
    with pytest.raises(cli.UsageError, match="at least one mediaKey"):
        cli.parse_command(["describe", "hello"])
    with pytest.raises(cli.UsageError, match="specify description text or --clear"):
        cli.parse_command(["describe", KEY])
    with pytest.raises(cli.UsageError, match="cannot combine --clear"):
        cli.parse_command(["describe", KEY, "--clear", "hello"])
    with pytest.raises(cli.UsageError, match="cannot combine --clear"):
        cli.parse_command(["describe", KEY, "--clear", "--append"])


def test_edit_auto_location_flags():
    command = cli.parse_command(["edit", KEY, "--auto-location"])
    assert command.run_cfg["extra"]["edit"] == {"autoLocation": True}

    short = cli.parse_command(["edit", "location", "--auto", "--window-hours", "6", "--dry-run", KEY])
    assert short.run_cfg["dryRun"] is True
    assert short.run_cfg["extra"]["edit"] == {"autoLocation": True, "windowHours": 6.0}

    max_hours = cli.parse_command(["edit", KEY, "--auto-location", "--max-hours=2.5"])
    assert max_hours.run_cfg["extra"]["edit"] == {"autoLocation": True, "windowHours": 2.5}

    forced = cli.parse_command(["edit", "loc", "--auto", "--force-location", KEY])
    assert forced.run_cfg["extra"]["edit"] == {"autoLocation": True, "forceLocation": True}

    with pytest.raises(cli.UsageError, match="cannot combine --auto-location"):
        cli.parse_command(["edit", KEY, "--auto-location", "--location", "X"])
    with pytest.raises(cli.UsageError, match="cannot combine --auto-location"):
        cli.parse_command(["edit", KEY, "--auto-location", "--clear-location"])
    for bad in ("0", "-1", "abc", "nan"):
        with pytest.raises(cli.UsageError, match="window-hours"):
            cli.parse_command(["edit", KEY, "--auto-location", "--window-hours", bad])


def test_unclassified_parsing():
    command = cli.parse_command(
        [
            "unclassified",
            "--album",
            "A",
            "--dry-run",
            "--limit",
            "10",
            "--days",
            "30",
            "--since",
            "2024-01-01",
            "--until",
            "2024-02-01",
            "--no-archived",
            "--batch-size",
            "25",
            "--skip-meta",
            "--archive",
        ]
    )
    assert command.run_cfg["mode"] == "unclassified"
    assert command.run_cfg["dryRun"] is True
    assert command.run_cfg["extra"]["unclassified"] == {
        "album": "A",
        "dryRun": True,
        "limit": 10,
        "days": 30,
        "since": "2024-01-01",
        "until": "2024-02-01",
        "mainOnly": True,
        "batchSize": 25,
        "skipMeta": True,
        "archive": True,
    }
    with pytest.raises(cli.UsageError, match="cannot combine"):
        cli.parse_command(["unclassified", "--main-only", "--archived-only"])
    with pytest.raises(cli.UsageError):
        cli.parse_command(["unclassified", "--bogus"])


def test_monitor_and_scan_reject_bad_values():
    with pytest.raises(cli.UsageError, match="integer"):
        cli.parse_command(["scan", "--days", "x"])
    with pytest.raises(cli.UsageError, match="unknown option"):
        cli.parse_command(["monitor", "--bogus"])
    with pytest.raises(cli.UsageError, match="unexpected argument"):
        cli.parse_command(["scan", "extra"])


# ---------------------------------------------------------------------------
# cli.py — dispatch
# ---------------------------------------------------------------------------


def test_scan_dispatch_prints_payload(tmp_path, monkeypatch, capsys):
    calls: list[dict] = []

    def fake_run_js(run_cfg, *, state_dir, needs_browser=True, cmd_name="run"):
        calls.append({"cfg": run_cfg, "dir": state_dir, "browser": needs_browser, "name": cmd_name})
        return 0, 'RESULT_JSON {"ok": true, "pending": []}\n', {"ok": True, "pending": []}

    monkeypatch.setattr(cli.bridge, "run_js", fake_run_js)
    code, out, _ = run_cli(["--state-dir", str(tmp_path / "s"), "scan", "--days", "2"], capsys)
    assert code == 0
    assert json.loads(out) == {"ok": True, "pending": []}
    assert calls[0]["cfg"] == {"mode": "scan", "days": 2}
    assert calls[0]["dir"] == tmp_path / "s"
    assert calls[0]["browser"] is True


def test_dispatch_failure_prints_tail_to_stderr(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(
        cli.bridge, "run_js", lambda *a, **k: (4, "line1\nline2\n", None)
    )
    code, out, err = run_cli(["scan"], capsys)
    assert code == 4
    assert out == ""
    assert "line2" in err


def test_trip_skips_browser_and_dotenv(tmp_path, monkeypatch, capsys):
    env_file = tmp_path / ".env"
    env_file.write_text("HTTPS_PROXY=http://from-dotenv:9\n", encoding="utf-8")
    monkeypatch.delenv("HTTPS_PROXY", raising=False)
    captured: dict[str, object] = {}

    def fake_run_js(run_cfg, *, state_dir, needs_browser=True, cmd_name="run"):
        captured.update(cfg=run_cfg, browser=needs_browser, env=os.environ.get("HTTPS_PROXY"))
        return 0, 'RESULT_JSON {"active": false}\n', {"active": False}

    monkeypatch.setattr(cli.bridge, "run_js", fake_run_js)
    code, out, _ = run_cli(["--state-dir", str(tmp_path), "trip", "show"], capsys)
    assert code == 0
    assert json.loads(out) == {"active": False}
    assert captured["browser"] is False
    assert captured["env"] == "http://from-dotenv:9"


def test_ignore_writes_ignored_file(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(cli.bridge, "run_js", lambda *a, **k: pytest.fail("bridge must not run"))
    code, out, _ = run_cli(["--state-dir", str(tmp_path), "ignore", KEY, "blurry"], capsys)
    assert code == 0
    assert json.loads(out) == {"ignored": KEY, "reason": "blurry", "total": 1}
    db = json.loads((tmp_path / "ignored.json").read_text(encoding="utf-8"))
    assert db["keys"][KEY]["reason"] == "blurry"
    code, out, _ = run_cli(["--state-dir", str(tmp_path), "ignore", KEY2], capsys)
    assert json.loads(out)["reason"] == "not_lab"


def test_ignore_usage_errors(tmp_path, capsys):
    code, _, err = run_cli(["--state-dir", str(tmp_path), "ignore"], capsys)
    assert code == 2
    assert "usage: gphotos ignore" in err


def test_classify_delegates_lazily(tmp_path, monkeypatch, capsys):
    assert not hasattr(cli, "classify")
    calls: list[dict] = []
    fake = type(sys)("gphotos_cli.classify")

    def run_classify(argv, *, state_dir, env_file):
        calls.append({"argv": argv, "state_dir": state_dir, "env_file": env_file})
        return 0

    fake.run_classify = run_classify
    monkeypatch.setitem(sys.modules, "gphotos_cli.classify", fake)
    code, _, _ = run_cli(
        ["--state-dir", str(tmp_path / "s"), "classify", "--mode", "3d", "--dry-run"],
        capsys,
    )
    assert code == 0
    assert calls[0]["argv"] == ["--mode", "3d", "--dry-run"]
    assert calls[0]["state_dir"] == tmp_path / "s"
    assert calls[0]["env_file"] == tmp_path / "s" / ".env"


def test_rate_delegates(tmp_path, monkeypatch, capsys):
    calls: list[list] = []
    fake = type(sys)("gphotos_cli.rate")

    def run_rate(argv, *, state_dir):
        calls.append([argv, state_dir])
        return 0

    fake.run_rate = run_rate
    monkeypatch.setitem(sys.modules, "gphotos_cli.rate", fake)
    code, _, _ = run_cli(["--state-dir", str(tmp_path), "rate", "scan"], capsys)
    assert code == 0
    assert calls == [["scan", tmp_path]] or calls == [[["scan"], tmp_path]]


def test_classify_import_is_lazy_in_subprocess():
    code = (
        "import sys; sys.path.insert(0, %r);"
        "import gphotos_cli.cli as c;"
        "c.parse_command(['--help']);"
        "mods=[m for m in sys.modules if m.startswith(('gphotos_cli.classify','gphotos_cli.rate','torch'))];"
        "print(mods);"
        "raise SystemExit(0 if not mods else 1)" % str(SRC)
    )
    import subprocess

    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert proc.stdout.strip() == "[]"
