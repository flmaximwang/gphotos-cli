"""Unit tests for the `gphotos take` subcommand parser and dispatch."""

from __future__ import annotations

from pathlib import Path

import pytest

from gphotos_cli import cli

K1 = "AF1QipAbCdEfGhIjKlMnOpQrStUvWxYz01"
K2 = "AF1QipZyXwVuTsRqPoNmLkJiHgFeDcBa02"


def test_parse_take_albums_and_options(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("GPHOTOS_SPACE_ID", raising=False)

    cmd = cli.parse_command(
        ["take", "--album", "Trip A", "--album=Trip B", "--unarchive", "--dry-run", K1, K2]
    )
    assert cmd.name == "take"
    assert cmd.needs_browser is True
    assert cmd.space_id is None
    assert cmd.run_cfg == {
        "mode": "take_keys",
        "keys": [K1, K2],
        "albums": ["Trip A", "Trip B"],
        "dryRun": True,
        "extra": {
            "take": {
                "albums": ["Trip A", "Trip B"],
                "unarchive": True,
                "dryRun": True,
            }
        },
    }


def test_parse_take_album_key_and_space(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("GPHOTOS_SPACE_ID", raising=False)

    cmd = cli.parse_command(
        ["take", "--album-key", "AF1QipAlbumKey123456789012345678", "--space", "22", K1]
    )
    assert cmd.space_id == 22
    assert cmd.run_cfg["mode"] == "take_keys"
    assert cmd.run_cfg["spaceId"] == 22
    assert cmd.run_cfg["extra"]["take"]["albumKey"] == "AF1QipAlbumKey123456789012345678"
    assert cmd.run_cfg["extra"]["take"]["unarchive"] is False


def test_parse_take_document_and_screenshot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))

    # --document without optional type
    c1 = cli.parse_command(["take", "--document", K1])
    assert c1.run_cfg == {
        "mode": "take_document",
        "keys": [K1],
        "extra": {"take": {"kind": "document", "unarchive": False, "dryRun": False}},
    }

    # --document with optional type (symmetric with `put --document Notes <key>`)
    c2 = cli.parse_command(["take", "--document", "Notes", "--unarchive", "--dry-run", K1, K2])
    assert c2.run_cfg == {
        "mode": "take_document",
        "keys": [K1, K2],
        "dryRun": True,
        "extra": {"take": {"kind": "document", "unarchive": True, "dryRun": True}},
    }

    # --screenshot
    c3 = cli.parse_command(["take", "--screenshot", "--unarchive", K1])
    assert c3.run_cfg == {
        "mode": "take_document",
        "keys": [K1],
        "extra": {"take": {"kind": "screenshot", "unarchive": True, "dryRun": False}},
    }


def test_parse_take_validation_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GPHOTOS_STATE_DIR", str(tmp_path))

    with pytest.raises(cli.UsageError, match="usage: gphotos take"):
        cli.parse_command(["take", "--album", "Trip"])

    with pytest.raises(cli.UsageError, match="at least one --album"):
        cli.parse_command(["take", K1])

    with pytest.raises(cli.UsageError, match="cannot combine --document/--screenshot with --album"):
        cli.parse_command(["take", "--album", "Trip", "--document", K1])

    with pytest.raises(cli.UsageError, match="cannot combine --document and --screenshot"):
        cli.parse_command(["take", "--document", "--screenshot", K1])
