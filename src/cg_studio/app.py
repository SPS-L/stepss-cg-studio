"""
app.py
======
FastAPI server for the CODEGEN Visual Block Editor.

Start:
    cg-studio
    python -m cg_studio

Endpoints
---------
GET  /              -> serves frontend/index.html  (via StaticFiles html=True)
GET  /favicon.ico   -> returns frontend/favicon.svg (suppresses browser 404)
GET  /blocks        -> returns blocks.json catalogue
GET  /codegen_version -> the CODEGEN release bundled in this wheel
POST /parse         -> DSL text -> ModelProject JSON
POST /emit          -> ModelProject JSON -> DSL text
POST /run_codegen   -> DSL text -> run bundled CODEGEN -> return .f90 text
GET  /config        -> current config.json
PUT  /config        -> update config.json

Static serving strategy
-----------------------
FastAPI processes routes in registration order.  All API routes are registered
first.  The StaticFiles mount is added LAST at "/" with html=True so that:
  - /blocks, /parse, /emit, /run_codegen, /config  ->  handled by API routes
  - /css/style.css, /js/main.js, /blocks.json       ->  served from frontend/
  - /  (or any unknown path)                         ->  falls back to index.html
"""

from __future__ import annotations

import atexit
import importlib.resources
import json
import platform
import subprocess
import tempfile
from pathlib import Path
from typing import Literal, get_args

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from cg_studio.config import (
    load_config as _load_config,
    save_config as _save_config,
    resolve_codegen as _resolve_codegen,
    codegen_version as _codegen_version,
)
from cg_studio.dsl_parser import (
    parse_dsl as _parse,
    MANDATORY_OUTPUTS,
    RAMSES_INPUT_STATES,
    RAMSES_INPUTS,
)

# Visual-only block types that represent RAMSES I/O pins. They have no DSL
# footprint — the emitter skips them and relies on their wires to carry
# bracketed state literals (e.g. "[omega]") into the real blocks' inputStates.
_RAMSES_IO_TYPES = {"ramses_in", "ramses_out"}
from cg_studio.dsl_emitter import emit_dsl as _emit

# -- Paths -------------------------------------------------------------------
_PKG_FILES = importlib.resources.files("cg_studio")
FRONTEND_DIR = _PKG_FILES / "frontend"


# -- FastAPI app -------------------------------------------------------------
app = FastAPI(
    title="CODEGEN Visual Block Editor",
    description="STEPSS CODEGEN DSL visual editor backend",
    version="1.0.0",
)


# -- Pydantic models ---------------------------------------------------------
class ParseRequest(BaseModel):
    dsl_text: str

class EmitRequest(BaseModel):
    project: dict

class RunCodegenRequest(BaseModel):
    dsl_text: str
    model_type: str = ""
    model_name: str = ""

#: The theme preferences; config.py stores whichever one was saved.
Theme = Literal["system", "light", "dark"]

class ConfigUpdateRequest(BaseModel):
    workspace_dir: str | None = None
    host: str | None = None
    port: int | None = None
    theme: Theme | None = None


# -- API routes (must be registered BEFORE the static catch-all) -------------

@app.get("/favicon.ico", include_in_schema=False)
async def favicon():
    """Return favicon.svg for browsers that always request /favicon.ico."""
    with importlib.resources.as_file(_PKG_FILES / "frontend" / "favicon.svg") as favicon_path:
        if favicon_path.exists():
            return FileResponse(str(favicon_path), media_type="image/svg+xml")
    from fastapi.responses import Response
    return Response(status_code=204)


@app.get("/blocks")
async def get_blocks():
    """Return the full block catalogue from frontend/blocks.json."""
    with importlib.resources.as_file(_PKG_FILES / "frontend" / "blocks.json") as blocks_path:
        if not blocks_path.exists():
            raise HTTPException(status_code=404, detail="blocks.json not found")
        return JSONResponse(content=json.loads(blocks_path.read_text(encoding="utf-8")))


@app.get("/mandatory_outputs")
async def get_mandatory_outputs():
    """Return mandatory output states per model type."""
    return JSONResponse(content=MANDATORY_OUTPUTS)


@app.get("/ramses_inputs")
async def get_ramses_inputs():
    """Return optional RAMSES input-state signal names per model type."""
    return JSONResponse(content=RAMSES_INPUT_STATES)


@app.get("/ramses_reserved")
async def get_ramses_reserved():
    """Return the full list of RAMSES-reserved state names per model type.

    These include names that are NOT shown in the I/O palette but still
    cannot be used as internal states (e.g. ``if`` on an exc) — algeq
    blocks must treat them as literals, never promote them to outputs.
    """
    return JSONResponse(content=RAMSES_INPUTS)


@app.post("/parse")
async def parse_dsl(req: ParseRequest):
    """Parse CODEGEN DSL text -> ModelProject JSON."""
    try:
        result = _parse(req.dsl_text)
        return JSONResponse(content=result)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc))


def _normalise_project(proj: dict) -> dict:
    """Translate frontend store shape -> backend emitter shape if needed."""
    out = dict(proj)
    # Observables: the emitter takes {"name", "comment"}; a project saved
    # with bare names, in either shape, is read as names with no comment.
    out["observables"] = [
        {"name": o} if isinstance(o, str) else o
        for o in proj.get("observables", [])
    ]
    if "modelType" in proj:
        return out  # already backend shape
    out["modelType"] = proj.get("model_type", "exc")
    out["modelName"] = proj.get("model_name", "my_model")
    # Convert models[] (frontend) -> blocks[] (backend)
    fe_models = proj.get("models", [])
    wires = proj.get("wires", [])
    blocks = []
    for m in fe_models:
        # Visual-only I/O pins have no DSL footprint. The bracketed literal
        # they carry on outgoing wires has already been propagated into
        # downstream blocks' signal_name, so there is nothing to emit here.
        if m.get("block_type") in _RAMSES_IO_TYPES:
            continue
        # Seed inputStates with any literal signals stored in models[i].inputs[j]
        # (RAMSES inputs like "[omega]", parameter refs like "{KE}", or bare
        # state names that have no upstream block — these are preserved at load
        # time and have no corresponding wire). Wires then override each slot
        # they target, so user-drawn connections win over stale literals.
        stored_inputs = m.get("inputs", []) or []
        n_inputs = len(stored_inputs)
        input_states = [(v if isinstance(v, str) else "") for v in stored_inputs]
        for w in wires:
            if w.get("to_node") == m.get("id"):
                port = w.get("to_port", "input_1")
                idx = int(port.replace("input_", "")) - 1 if port.startswith("input_") else 0
                if 0 <= idx < n_inputs:
                    input_states[idx] = w.get("signal_name", "")
        blocks.append({
            "blockType": m.get("block_type", ""),
            "outputState": (m.get("outputs") or [""])[0],
            "inputStates": input_states,
            "args": m.get("args", {}),
            "comment": m.get("comment", ""),
            "rawArgLines": m.get("rawArgLines", []),
        })
    out["blocks"] = blocks
    # Normalise states initExpr
    out["states"] = [
        {**s, "initExpr": s.get("initExpr", s.get("init", ""))}
        for s in proj.get("states", [])
    ]
    return out


@app.post("/emit")
async def emit_dsl(req: EmitRequest):
    """Convert ModelProject JSON -> DSL .txt string."""
    try:
        dsl_text = _emit(_normalise_project(req.project))
        return JSONResponse(content={"dsl_text": dsl_text})
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc))


def _exec_failure_detail(exc: OSError) -> str:
    """Explain an exec that failed before CODEGEN ever ran.

    An unsupported CPU and a missing runtime both surface as an OSError rather
    than a returncode, and the message is only useful if it names the actual
    cause. There is no binary-path setting for the user to check, so the
    message has to carry the whole diagnosis itself.
    """
    machine = platform.machine()
    system = platform.system()
    if system == "Darwin":
        return (f"The bundled CODEGEN {_codegen_version()} could not be started on "
                f"this Mac ({machine}). It is an Apple Silicon build, so an Intel "
                f"Mac cannot run it. ({exc})")
    if system == "Linux":
        return (f"The bundled CODEGEN {_codegen_version()} could not be started on "
                f"this machine ({machine}). It is an x86-64 build; no CODEGEN is "
                f"published for other Linux architectures. ({exc})")
    return (f"The bundled CODEGEN {_codegen_version()} could not be started on this "
            f"machine ({system} {machine}). ({exc})")


@app.post("/run_codegen")
async def run_codegen(req: RunCodegenRequest):
    """
    Save DSL text to a temp file, invoke the bundled CODEGEN, return .f90 text.
    CODEGEN is called as: CODEGEN -t<path_to_dsl_file>
    """
    codegen_bin = _resolve_codegen()
    if codegen_bin is None:
        raise HTTPException(
            status_code=500,
            detail=(f"No CODEGEN is bundled for {platform.system()}. The wheel "
                    f"carries Linux x86-64, Windows x86-64 and macOS Apple "
                    f"Silicon builds."),
        )

    lines = [l.strip() for l in req.dsl_text.splitlines() if l.strip()]
    model_type = req.model_type or (lines[0] if lines else "exc")
    model_name = req.model_name or (lines[1] if len(lines) > 1 else "model")
    dsl_filename = f"{model_name}.txt"
    f90_filename = f"{model_type}_{model_name}.f90"

    with tempfile.TemporaryDirectory() as tmp_dir:
        dsl_path = Path(tmp_dir) / dsl_filename
        dsl_path.write_text(req.dsl_text, encoding="utf-8")

        try:
            result = subprocess.run(
                [str(codegen_bin), f"-t{dsl_path}"],
                cwd=tmp_dir,
                capture_output=True,
                text=True,
                timeout=30,
            )
        except FileNotFoundError:
            # resolve_codegen() checked the file exists, so reaching here means
            # the installation lost it between that check and the exec.
            raise HTTPException(
                status_code=500,
                detail=f"The bundled CODEGEN has gone missing from {str(codegen_bin)!r}. "
                       "Reinstall stepss-cg-studio with pip.",
            )
        except OSError as exc:
            # Exec format error (wrong CPU) and a missing shared library both
            # land here rather than in the returncode.
            raise HTTPException(status_code=500, detail=_exec_failure_detail(exc))
        except subprocess.TimeoutExpired:
            raise HTTPException(status_code=500, detail="CODEGEN timed out after 30 s")

        f90_path = Path(tmp_dir) / f90_filename
        f90_text = f90_path.read_text(encoding="utf-8") if f90_path.exists() else ""

        return JSONResponse(content={
            "f90_text": f90_text,
            "f90_filename": f90_filename,
            "stdout": result.stdout,
            "stderr": result.stderr,
            "returncode": result.returncode,
            "success": result.returncode == 0 and bool(f90_text),
        })


@app.get("/codegen_version")
async def get_codegen_version():
    """Report the CODEGEN bundled in this wheel, and whether it runs here.

    Read-only by design. The version is a property of the installed package,
    not a setting: the wheel's own version number is derived from it, so the
    only way to change the CODEGEN in use is to install a different
    stepss-cg-studio.
    """
    return JSONResponse(content={
        "version": _codegen_version(),
        "platform": platform.system(),
        "bundled": _resolve_codegen() is not None,
    })


@app.get("/config")
async def get_config():
    return JSONResponse(content=_load_config())


@app.put("/config")
async def update_config(req: ConfigUpdateRequest):
    cfg = _load_config()
    if req.workspace_dir is not None:
        cfg["workspace_dir"] = req.workspace_dir
    if req.host is not None:
        cfg["host"] = req.host
    if req.port is not None:
        cfg["port"] = req.port
    if req.theme is not None:
        cfg["theme"] = req.theme
    _save_config(cfg)
    return JSONResponse(content={"status": "ok", "config": cfg})


@app.get("/", include_in_schema=False)
async def index():
    """index.html with the saved theme preference on <html>, so the inline
    script in its head paints the right theme first time. The value is checked
    against the three the config accepts before it goes into the page."""
    theme = _load_config().get("theme")
    if theme not in get_args(Theme):
        theme = "system"
    html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    html = html.replace('<html lang="en">', f'<html lang="en" data-theme-pref="{theme}">', 1)
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


# -- Static file serving (MUST be last — catches everything else) ------------
# html=True makes StaticFiles serve index.html for unknown paths (SPA fallback).
_frontend_ctx = importlib.resources.as_file(FRONTEND_DIR)
_frontend_path = _frontend_ctx.__enter__()
atexit.register(_frontend_ctx.__exit__, None, None, None)
app.mount("/", StaticFiles(directory=str(_frontend_path), html=True), name="frontend")


# -- Entry point -------------------------------------------------------------
if __name__ == "__main__":
    from cg_studio.cli import main
    main()
