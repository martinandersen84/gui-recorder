"""Taking over the recorder section of configuration.yaml."""

from pathlib import Path

from custom_components.keepwise import recorder_config as rc


def _setup(tmp_path: Path, config: str, **files: str) -> Path:
    (tmp_path / "configuration.yaml").write_text(config)
    for name, text in files.items():
        (tmp_path / name).write_text(text)
    return tmp_path


def test_inline_section_is_moved(tmp_path) -> None:
    config = (
        "default_config:\n\n"
        "recorder:\n"
        "  db_url: !secret db\n"
        "  purge_keep_days: 90  # long\n"
        "  # a comment\n"
        "  exclude:\n"
        "    domains:\n"
        "      - sun\n"
        "\n"
        "http:\n"
        "  server_port: 8123\n"
    )
    root = _setup(tmp_path, config)
    result = rc.take_over(str(root), 90)
    assert result.state == "taken_over" and result.source == "inline"
    new = (root / "configuration.yaml").read_text()
    assert new == "default_config:\n\nrecorder: !include keepwise_recorder.yaml\n\nhttp:\n  server_port: 8123\n"
    managed = (root / rc.MANAGED_FILE).read_text()
    assert "db_url: !secret db\npurge_keep_days: 90  # long\n# a comment\nexclude:\n  domains:\n    - sun\n" in managed
    assert (root / "configuration.yaml.keepwise-backup").read_text() == config
    assert rc.is_managed(str(root))
    assert rc.take_over(str(root), 90).state == "managed"

    assert rc.write_keep_days(str(root), 365)
    assert "purge_keep_days: 365  # long\n" in (root / rc.MANAGED_FILE).read_text()
    assert not rc.write_keep_days(str(root), 365)

    rc.undo_take_over(str(root))
    assert (root / "configuration.yaml").read_text() == config
    assert not (root / rc.MANAGED_FILE).exists()


def test_include_of_another_app(tmp_path) -> None:
    root = _setup(
        tmp_path,
        "recorder: !include gui_recorder.yaml\nlogger:\n",
        **{"gui_recorder.yaml": "purge_keep_days: 30\nexclude:\n  entities:\n    - sensor.noisy\n"},
    )
    result = rc.take_over(str(root), 30)
    assert result.state == "taken_over" and result.source == "gui_recorder.yaml"
    assert (root / "configuration.yaml").read_text() == "recorder: !include keepwise_recorder.yaml\nlogger:\n"
    assert "sensor.noisy" in (root / rc.MANAGED_FILE).read_text()


def test_missing_section_is_added(tmp_path) -> None:
    root = _setup(tmp_path, "default_config:\n")
    result = rc.take_over(str(root), 10)
    assert result.state == "taken_over" and result.source == "none"
    assert (root / "configuration.yaml").read_text() == "default_config:\n\nrecorder: !include keepwise_recorder.yaml\n"
    assert (root / rc.MANAGED_FILE).read_text().endswith("purge_keep_days: 10\n")


def test_empty_section_gets_keep_days(tmp_path) -> None:
    root = _setup(tmp_path, "recorder:\nhttp:\n")
    assert rc.take_over(str(root), 10).state == "taken_over"
    assert (root / rc.MANAGED_FILE).read_text().endswith("purge_keep_days: 10\n")
    rc.write_keep_days(str(root), 20)
    assert (root / rc.MANAGED_FILE).read_text().endswith("purge_keep_days: 20\n")


def test_keep_days_inserted_after_header(tmp_path) -> None:
    root = _setup(tmp_path, "recorder:\n  auto_purge: true\n")
    assert rc.take_over(str(root), 10).state == "taken_over"
    assert rc.write_keep_days(str(root), 14)
    text = (root / rc.MANAGED_FILE).read_text()
    assert text.startswith("# Recorder settings")
    assert "purge_keep_days: 14\nauto_purge: true\n" in text


def test_packages_next_to_a_top_level_recorder(tmp_path) -> None:
    """Packages elsewhere do not stop the take-over of a top-level recorder section."""
    root = _setup(tmp_path, "homeassistant:\n  packages: !include_dir_named packages\n\nrecorder:\n  purge_keep_days: 90\n")
    assert rc.take_over(str(root), 90).state == "taken_over"
    assert "purge_keep_days: 90" in (root / rc.MANAGED_FILE).read_text()


def test_unknown_cases_are_left_alone(tmp_path) -> None:
    cases = {
        "packages": "homeassistant:\n  packages:\n    db:\n      recorder:\n        purge_keep_days: 5\n",
        "two sections": "recorder:\n  purge_keep_days: 5\nrecorder:\n  auto_purge: true\n",
        "flow style": "recorder: {purge_keep_days: 5}\n",
        "include dir": "recorder: !include_dir_named rec\n",
    }
    for name, config in cases.items():
        root = tmp_path / name.replace(" ", "_")
        root.mkdir()
        _setup(root, config)
        result = rc.take_over(str(root), 5)
        assert result.state == "manual", name
        assert (root / "configuration.yaml").read_text() == config, name
        assert not (root / rc.MANAGED_FILE).exists(), name


def test_required_keep_days() -> None:
    assert rc.required_keep_days([10]) == 10
    assert rc.required_keep_days([0.5]) == 1
    assert rc.required_keep_days([30.2]) == 31
    assert rc.required_keep_days([]) == 10


def test_release_puts_the_section_back(tmp_path) -> None:
    (tmp_path / "configuration.yaml").write_text(
        "default_config:\n\nrecorder:\n  purge_keep_days: 90\n  auto_purge: true\n\nhttp:\n  server_port: 8123\n",
        encoding="utf-8",
    )
    assert rc.take_over(str(tmp_path), None).state == "taken_over"
    rc.write_keep_days(str(tmp_path), 30)
    assert rc.release(str(tmp_path)) is True
    text = (tmp_path / "configuration.yaml").read_text(encoding="utf-8")
    assert "!include" not in text
    assert "recorder:\n  purge_keep_days: 30\n  auto_purge: true\n" in text
    assert "http:\n  server_port: 8123" in text
    assert not (tmp_path / rc.MANAGED_FILE).exists()
    assert rc.release(str(tmp_path)) is False
