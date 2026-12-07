"""Unit tests for reusable ego-browser session CLI and per-space locking."""

from __future__ import annotations

from pathlib import Path

import pytest

from gphotos_cli import bridge, cli, lock


def test_parse_launch_options(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("GPHOTOS_SPACE_ID", raising=False)

    cmd = cli.parse_command(["launch", "--name", "Organize 3D", "--ttl", "7200", "--id-only"])
    assert cmd.name == "launch"
    assert cmd.needs_browser is True
    assert cmd.id_only is True
    assert cmd.run_cfg == {
        "mode": "launch",
        "extra": {"launch": {"name": "Organize 3D", "ttlSec": 7200}},
    }

    with pytest.raises(cli.UsageError, match=">= 60"):
        cli.parse_command(["launch", "--ttl", "10"])


def test_parse_close_modes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("GPHOTOS_SPACE_ID", raising=False)

    with pytest.raises(cli.UsageError, match="--space"):
        cli.parse_command(["close"])

    # Positional ID
    c1 = cli.parse_command(["close", "42"])
    assert c1.space_id == 42
    assert c1.run_cfg["spaceId"] == 42
    assert c1.run_cfg["extra"]["close"] == {"all": False, "expired": False, "spaceId": 42}

    # --all ignores env space lock
    monkeypatch.setenv("GPHOTOS_SPACE_ID", "99")
    c_all = cli.parse_command(["close", "--all"])
    assert c_all.space_id is None
    assert c_all.run_cfg["extra"]["close"]["all"] is True

    # --expired
    c_exp = cli.parse_command(["close", "--expired"])
    assert c_exp.space_id is None
    assert c_exp.run_cfg["extra"]["close"]["expired"] is True

    # Inherited from GPHOTOS_SPACE_ID
    c_env = cli.parse_command(["close"])
    assert c_env.space_id == 99
    assert c_env.run_cfg["extra"]["close"]["spaceId"] == 99


def test_parse_status_online_and_offline(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))

    c_live = cli.parse_command(["status"])
    assert c_live.name == "status"
    assert c_live.needs_browser is True
    assert c_live.run_cfg == {"mode": "session_status"}

    c_off = cli.parse_command(["status", "--offline"])
    assert c_off.name == "status"
    assert c_off.needs_browser is False
    assert c_off.run_cfg == {"mode": "session_status"}


def test_space_flag_precedence_across_browser_commands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("GPHOTOS_SPACE_ID", raising=False)

    # Ephemeral default
    c_eph = cli.parse_command(["scan", "--days", "3"])
    assert c_eph.space_id is None
    assert "spaceId" not in (c_eph.run_cfg or {})

    # Env GPHOTOS_SPACE_ID
    monkeypatch.setenv("GPHOTOS_SPACE_ID", "7")
    c_env = cli.parse_command(["metadata", "AF1QipAbCdEfGhIjKlMnOpQrStUvWxYz"])
    assert c_env.space_id == 7
    assert c_env.run_cfg["spaceId"] == 7

    # Global --space overrides env
    c_glob = cli.parse_command(["--space", "12", "put", "--album", "Test", "AF1QipAbCdEfGhIjKlMnOpQrStUvWxYz"])
    assert c_glob.space_id == 12
    assert c_glob.run_cfg["spaceId"] == 12

    # Subcommand --space overrides global --space and env
    c_sub = cli.parse_command(
        ["--space", "12", "edit", "location", "--auto", "--space", "19", "AF1QipAbCdEfGhIjKlMnOpQrStUvWxYz"]
    )
    assert c_sub.space_id == 19
    assert c_sub.run_cfg["spaceId"] == 19
    assert c_sub.run_cfg["extra"]["edit"]["autoLocation"] is True


def test_bootstrap_injects_full_taskspace_apis(tmp_path: Path) -> None:
    script = bridge.build_bootstrap_script(tmp_path / "runner.mjs", {"mode": "scan", "spaceId": 7}, tmp_path)
    for api in ("taskSpace", "listTaskSpaces", "takeOverTaskSpace", "claimTaskSpace"):
        assert f'{api}: typeof {api} === "function" ? {api} : undefined' in script


def test_per_space_lock_isolation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GPHOTOS_LOCK_FILE", raising=False)

    assert bridge._state_lock_path(tmp_path) == tmp_path / ".gphotos.lock"
    assert bridge._state_lock_path(tmp_path, 7) == tmp_path / ".gphotos.space-7.lock"
    assert bridge._state_lock_path(tmp_path, "8") == tmp_path / ".gphotos.space-8.lock"
    assert bridge._state_lock_path(tmp_path, None, session_meta=True) == tmp_path / ".gphotos.sessions.lock"

    # Holding space 7 lock does not block acquiring space 8 lock
    lock7 = bridge._state_lock_path(tmp_path, 7)
    lock8 = bridge._state_lock_path(tmp_path, 8)
    with lock.acquire_lock(lock7, 1.0):
        with lock.acquire_lock(lock8, 0.5):
            assert lock7.exists()
            assert lock8.exists()
        # Same space lock times out cleanly while held
        with pytest.raises(lock.LockTimeout):
            with lock.acquire_lock(lock7, 0.2):
                pass


def test_launch_id_only_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))

    def fake_run_js(run_cfg, *, state_dir, needs_browser, cmd_name, space_id=None):
        payload = '{"mode":"launch","space_id":77,"status":"ready"}'
        return 0, f"RESULT_JSON {payload}\n", {"mode": "launch", "space_id": 77, "status": "ready"}

    monkeypatch.setattr(bridge, "run_js", fake_run_js)
    rc = cli._run(["launch", "--id-only"])
    assert rc == 0
    assert capsys.readouterr().out.strip() == "77"
