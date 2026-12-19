"""
tests/test_comment_roundtrip.py
===============================
Comments survive import then export unchanged, over every shipped example.

The parser stores a comment as its text, without the `!` marker, and the
emitter writes the marker. The project model carries the comments of %data
lines, of %states lines and of `& block` header lines, so those are the ones
compared here: the comment text must be byte for byte the same in the source
and in the emitted DSL, and a second round trip must change nothing. The
emitter puts a `!` before a %data or header comment that had none, which
CODEGEN reads the same way, so the text is compared without its marker.
"""

import glob
import os

import pytest

from cg_studio.dsl_parser import parse_dsl
from cg_studio.dsl_emitter import emit_dsl

EXAMPLES_DIR = os.path.join(os.path.dirname(__file__), "..", "examples")
EXAMPLES = sorted(glob.glob(os.path.join(EXAMPLES_DIR, "*.txt")))

_SECTIONS = ("%data", "%parameters", "%states", "%observables", "%models")


def _comments(text: str) -> dict[str, list[str]]:
    """The comment text of every %data, %states and block header line."""
    found: dict[str, list[str]] = {"%data": [], "%states": [], "%models": []}
    section = None
    for line in text.splitlines():
        stripped = line.strip()
        if stripped in _SECTIONS:
            section = stripped
            continue
        if section not in found or not stripped or stripped.startswith("!"):
            continue
        if section == "%models" and not stripped.startswith("&"):
            continue
        if section == "%states":
            excl = stripped.find("!")
            text = stripped[excl:] if excl >= 0 else ""
        else:
            # CODEGEN reads the first word of a %data line and the block name
            # of a header line, and ignores the rest, marked with `!` or not.
            words = stripped.lstrip("&").split(None, 1)
            text = words[1] if len(words) > 1 else ""
        if text.startswith("!"):
            text = text[1:]
        found[section].append(text.strip())
    return found


def _export(text: str) -> str:
    return emit_dsl(parse_dsl(text))


def test_examples_are_present():
    assert len(EXAMPLES) >= 6


@pytest.mark.parametrize("path", EXAMPLES, ids=os.path.basename)
def test_comments_survive_import_then_export(path):
    with open(path, encoding="utf-8") as fh:
        source = fh.read()
    assert _comments(_export(source)) == _comments(source)


@pytest.mark.parametrize("path", EXAMPLES, ids=os.path.basename)
def test_second_round_trip_changes_nothing(path):
    with open(path, encoding="utf-8") as fh:
        once = _export(fh.read())
    assert _export(once) == once


@pytest.mark.parametrize("path", EXAMPLES, ids=os.path.basename)
def test_parsed_comments_carry_no_marker(path):
    with open(path, encoding="utf-8") as fh:
        project = parse_dsl(fh.read())
    for item in project["data"] + project["states"] + project["blocks"]:
        assert not item["comment"].startswith("!"), item


def test_emitter_adds_one_marker_to_data_and_state_comments():
    project = {
        "modelType": "exc", "modelName": "m",
        "data": [{"name": "KA", "comment": "gain"},
                 {"name": "TA", "comment": "! saved with its marker"}],
        "parameters": [],
        "states": [{"name": "x", "initExpr": "0", "comment": "a state"},
                   {"name": "y", "initExpr": "0", "comment": "! marked"}],
        "observables": [], "blocks": [],
    }
    lines = emit_dsl(project).splitlines()
    assert "KA  ! gain" in lines
    assert "TA  ! saved with its marker" in lines
    assert f"{'x':<16} = 0  ! a state" in lines
    assert f"{'y':<16} = 0  ! marked" in lines
