"""
tests/test_theme.py
===================
The colour theme preference: `system` (follow the machine), `light` or `dark`,
kept in config.json beside the other settings.
"""

import json

import pytest
from fastapi.testclient import TestClient

from cg_studio.app import app
from cg_studio.config import load_config


def test_a_new_config_follows_the_system(tmp_path):
    assert load_config(config_path=tmp_path / "config.json")["theme"] == "system"


def test_a_config_written_before_the_theme_existed_still_loads(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"host": "127.0.0.1", "port": 8765}))
    assert "theme" not in load_config(config_path=path)


@pytest.mark.parametrize("theme", ["light", "dark", "system"])
def test_put_config_saves_the_theme(isolated_config, theme):
    client = TestClient(app)
    r = client.put("/config", json={"theme": theme})
    assert r.status_code == 200
    assert client.get("/config").json()["theme"] == theme
    assert json.loads(isolated_config.read_text())["theme"] == theme


def test_put_config_refuses_an_unknown_theme(isolated_config):
    client = TestClient(app)
    client.put("/config", json={"theme": "dark"})
    r = client.put("/config", json={"theme": "sepia"})
    assert r.status_code == 422
    assert client.get("/config").json()["theme"] == "dark"


@pytest.mark.parametrize("theme", ["system", "light", "dark"])
def test_the_page_carries_the_saved_theme(isolated_config, theme):
    """index.html names the saved preference, so the first paint can use it."""
    client = TestClient(app)
    client.put("/config", json={"theme": theme})
    page = client.get("/")
    assert page.status_code == 200
    assert f'<html lang="en" data-theme-pref="{theme}">' in page.text
