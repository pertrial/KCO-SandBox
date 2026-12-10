"""Comprehensive full-stack E2E integration verification for KCO-SandBox.

Usage (PowerShell):
  $env:KCO_ROOT = "C:\\path\\to\\KCO"
  $env:KCPS_DATA_DIR = "C:\\path\\to\\kcps-data"  # optional; enables OpenCV template matching
  python tests/verify_sandbox.py

Or via CLI flags:
  python tests/verify_sandbox.py --kco-root "C:\\path\\to\\KCO" --kcps-data-dir "C:\\path\\to\\kcps-data"
"""

from __future__ import annotations

import argparse
import ctypes
import json
import math
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import cv2
import httpx
import numpy as np

SANDBOX_ROOT = Path(__file__).resolve().parents[1]
SDK_PYTHON_DIR = SANDBOX_ROOT / "sdk" / "python"
if str(SDK_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(SDK_PYTHON_DIR))

from kco_sandbox_client import KcoSandboxController, KcoSandboxInstance  # noqa: E402

ALL_DATA_SLICES = [
    "ships",
    "equips",
    "fleets",
    "repairs",
    "constructions",
    "landBasedAirCorps",
    "basic",
    "resources",
    "maps",
    "const",
    "preSets",
    "miscellaneous",
    "sortie",
    "battle",
]


@dataclass
class SuiteResult:
    suite_id: int
    name: str
    passed: bool
    detail: str
    duration_s: float


def parse_relaxed_json(text: str) -> Any:
    """Parse KCPS Newtonsoft.Json unquoted-key JSON files."""
    fixed = re.sub(r'(?m)^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:', r'\1"\2":', text)
    return json.loads(fixed)


def load_kcps_assets(
    kcps_data_dir: Path,
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    patterns_path = kcps_data_dir / "patterns.json"
    points_path = kcps_data_dir / "points.json"
    if not patterns_path.is_file() or not points_path.is_file():
        raise FileNotFoundError(
            f"KCPS asset files (patterns.json / points.json) not found under: {kcps_data_dir}"
        )
    patterns_raw = parse_relaxed_json(patterns_path.read_text(encoding="utf-8-sig"))
    points_raw = parse_relaxed_json(points_path.read_text(encoding="utf-8-sig"))
    patterns = {p["Name"]: p for p in patterns_raw}
    points = {p["Name"]: p for p in points_raw}
    return patterns, points


def decode_image(raw: bytes) -> np.ndarray:
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise RuntimeError("Failed to decode captured image")
    return img


def compute_pattern_diff(
    frame_bgr: np.ndarray,
    pattern: dict[str, Any],
    kcps_images_dir: Path,
) -> dict[str, Any]:
    """Compare live frame against KCPS template PNG (1200x720 alpha-masked or full-frame)."""
    tpl_path = kcps_images_dir / pattern["Path"]
    tpl = cv2.imdecode(np.fromfile(str(tpl_path), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    if tpl is None:
        raise FileNotFoundError(f"Template not found: {tpl_path}")

    th, tw = tpl.shape[:2]
    fh, fw = frame_bgr.shape[:2]
    if (fw, fh) != (tw, th):
        interp = cv2.INTER_AREA if fw > tw else cv2.INTER_LINEAR
        frame_scaled = cv2.resize(frame_bgr, (tw, th), interpolation=interp)
    else:
        frame_scaled = frame_bgr

    has_alpha = tpl.ndim == 3 and tpl.shape[2] == 4
    if has_alpha:
        mask = tpl[:, :, 3] > 128
        tpl_bgr = tpl[:, :, :3]
    else:
        mask = np.ones((th, tw), dtype=bool)
        tpl_bgr = tpl

    if pattern.get("Gray", False):
        f_vals = cv2.cvtColor(frame_scaled, cv2.COLOR_BGR2GRAY).astype(np.float32)[mask]
        t_vals = cv2.cvtColor(tpl_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)[mask]
    else:
        f_vals = frame_scaled.astype(np.float32)[mask].reshape(-1)
        t_vals = tpl_bgr.astype(np.float32)[mask].reshape(-1)

    delta = f_vals - t_vals
    mse = float(np.mean(delta ** 2))
    mae = float(np.mean(np.abs(delta)))

    f_c = f_vals - float(np.mean(f_vals))
    t_c = t_vals - float(np.mean(t_vals))
    denom = float(np.linalg.norm(f_c) * np.linalg.norm(t_c))
    corr = float(np.dot(f_c, t_c) / denom) if denom > 1e-6 else 0.0

    threshold = float(pattern.get("DifferenceThreshold", 25.0))
    return {
        "name": pattern["Name"],
        "threshold": threshold,
        "mae": round(mae, 2),
        "mse": round(mse, 2),
        "corr": round(corr, 4),
        "roi_pixels": int(mask.sum()),
        "matched": (corr >= 0.90 and mae <= 20.0) or (mse <= threshold and corr >= 0.80),
    }


def click_point_5step(ctl: KcoSandboxController, point: dict[str, Any]) -> None:
    x = float(point["Left"]) + float(point["Width"]) * 0.5
    y = float(point["Top"]) + float(point["Height"]) * 0.5
    steps = [
        ("enter", 0.002),
        ("move", 0.045),
        ("down", 0.020),
        ("up", 0.005),
        ("leave", 0.002),
    ]
    for action, delay in steps:
        ctl.send_mouse(action, x, y)  # type: ignore[arg-type]
        if delay:
            time.sleep(delay)


def wait_for_pattern(
    ctl: KcoSandboxController,
    pattern: dict[str, Any],
    kcps_images_dir: Path,
    *,
    timeout_s: float = 25.0,
) -> tuple[bool, dict[str, Any], bytes]:
    deadline = time.time() + timeout_s
    last_eval: dict[str, Any] = {}
    last_bytes = b""
    while time.time() < deadline:
        try:
            raw = ctl.capture(fmt="jpeg")
            if raw:
                last_bytes = raw
                frame = decode_image(raw)
                last_eval = compute_pattern_diff(frame, pattern, kcps_images_dir)
                if last_eval["matched"]:
                    return True, last_eval, last_bytes
        except Exception as exc:
            last_eval = {"error": str(exc), "matched": False}
        time.sleep(0.35)
    return False, last_eval, last_bytes


def wait_for_nonblank_frame(
    ctl: KcoSandboxController,
    *,
    timeout_s: float = 25.0,
    min_std: float = 15.0,
) -> tuple[bool, dict[str, Any], bytes]:
    deadline = time.time() + timeout_s
    last_eval: dict[str, Any] = {}
    last_bytes = b""
    while time.time() < deadline:
        try:
            raw = ctl.capture(fmt="jpeg")
            if raw:
                last_bytes = raw
                frame = decode_image(raw)
                std_val = round(float(frame.std()), 2)
                last_eval = {"std": std_val, "shape": list(frame.shape[:2]), "matched": std_val > min_std}
                if last_eval["matched"]:
                    return True, last_eval, last_bytes
        except Exception as exc:
            last_eval = {"error": str(exc), "matched": False}
        time.sleep(0.35)
    return False, last_eval, last_bytes


def parse_svdata(text: str) -> dict[str, Any]:
    s = text.strip()
    if s.startswith("svdata="):
        s = s[7:]
    return json.loads(s)


def extract_live_api_token(ctl: KcoSandboxController) -> str:
    st = ctl.status()
    game_url = st.get("gameUrl") or ""
    parsed = urlparse(game_url)
    tokens = parse_qs(parsed.query).get("api_token", [])
    if not tokens or not tokens[0]:
        raise RuntimeError(f"Could not extract api_token from gameUrl={game_url!r}")
    return tokens[0]


def snapshot_directory(root: Path) -> dict[str, Any]:
    files: dict[str, int] = {}
    latest_mtime_ns = 0
    for dirpath, _dirnames, filenames in os.walk(root):
        for fname in filenames:
            fp = Path(dirpath) / fname
            try:
                st = fp.stat()
            except OSError:
                continue
            rel = str(fp.relative_to(root))
            files[rel] = st.st_mtime_ns
            if st.st_mtime_ns > latest_mtime_ns:
                latest_mtime_ns = st.st_mtime_ns
    return {
        "root": str(root),
        "file_count": len(files),
        "latest_mtime_ns": latest_mtime_ns,
        "files": files,
    }


def diff_directory_snapshots(before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    diffs: list[str] = []
    if before["file_count"] != after["file_count"]:
        diffs.append(f"file_count changed: {before['file_count']} -> {after['file_count']}")
    if before["latest_mtime_ns"] != after["latest_mtime_ns"]:
        diffs.append(f"latest_mtime_ns changed: {before['latest_mtime_ns']} -> {after['latest_mtime_ns']}")
    b_files = before["files"]
    a_files = after["files"]
    added = sorted(set(a_files) - set(b_files))
    removed = sorted(set(b_files) - set(a_files))
    modified = sorted(k for k in (set(a_files) & set(b_files)) if a_files[k] != b_files[k])
    if added:
        diffs.append(f"added files: {added[:5]}")
    if removed:
        diffs.append(f"removed files: {removed[:5]}")
    if modified:
        diffs.append(f"modified files: {modified[:5]}")
    return diffs


def find_free_port(exclude: int | None = None) -> int:
    for _ in range(32):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0))
            port = int(sock.getsockname()[1])
        if port != exclude:
            return port
    raise RuntimeError("Failed to allocate free port")


def is_pid_running(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        SYNCHRONIZE = 0x00100000
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        handle = ctypes.windll.kernel32.OpenProcess(
            SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid)
        )
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return exit_code.value == STILL_ACTIVE
            return True
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def ensure_account_ready(sb: KcoSandboxInstance) -> None:
    ctl = sb.controller
    st = ctl.status()
    kcps = st["backend"]["kcps"]
    need_reload = False
    with httpx.Client(timeout=15.0) as raw_client:
        if not kcps.get("hasAccount"):
            now = int(time.time() * 1000)
            r = raw_client.post(f"{sb.game_url}/kcsapi/api_world/register/local-viewer/1/{now}", json={})
            r.raise_for_status()
            need_reload = True

        basic = ctl.get_data("basic")
        if basic and basic.get("api_firstflag", 0) == 0:
            now = int(time.time() * 1000)
            login_res = parse_svdata(
                raw_client.get(f"{sb.game_url}/kcsapi/api_auth_member/dmmlogin/local-viewer/1/{now}").text
            )
            api_token = login_res["api_token"]
            raw_client.post(
                f"{sb.game_url}/kcsapi/api_req_init/firstship",
                data={"api_token": api_token, "api_ship_id": "9"},
            ).raise_for_status()
            raw_client.post(f"{sb.game_url}/debug/api/ships/add", json={"masterId": 1, "level": 10})
            raw_client.post(
                f"{sb.game_url}/debug/api/materials/set",
                json={"fuel": 30000, "ammo": 30000, "steel": 30000, "bauxite": 30000},
            )
            raw_client.post(f"{sb.game_url}/debug/api/unlock/all", json={})
            need_reload = True
        elif basic and basic.get("api_count_deck", 1) < 4:
            raw_client.post(f"{sb.game_url}/debug/api/unlock/all", json={})
            need_reload = True

    if need_reload:
        ctl.reload_game(wait=True, timeout_ms=20000)
        time.sleep(2.0)


def probe_render_mode(
    kco_root: Path,
    mode_name: str,
    pattern_gamestart: dict[str, Any] | None,
    kcps_images_dir: Path | None,
    *,
    offscreen: bool,
    headless: bool,
) -> dict[str, Any]:
    with KcoSandboxInstance(
        kco_root=kco_root,
        offscreen=offscreen,
        headless=headless,
        chs_enabled=False,
    ) as sb:
        ctl = sb.controller
        contract = ctl.check_contract()
        st = ctl.status()
        assert contract.get("ok") is True, f"[{mode_name}] contract.ok is not True: {contract}"
        assert st.get("backend", {}).get("ok") is True, f"[{mode_name}] backend.ok is not True: {st.get('backend')}"
        assert int((st.get("stageRect") or {}).get("width", 0)) >= 300, f"[{mode_name}] invalid stageRect: {st.get('stageRect')}"
        if pattern_gamestart is not None and kcps_images_dir is not None:
            matched, eval_gs, raw = wait_for_pattern(ctl, pattern_gamestart, kcps_images_dir, timeout_s=25.0)
        else:
            matched, eval_gs, raw = wait_for_nonblank_frame(ctl, timeout_s=25.0)
        img = decode_image(raw) if raw else None
        std_val = round(float(img.std()), 2) if img is not None else 0.0
        return {
            "mode": mode_name,
            "contract_ok": contract["ok"],
            "schema_version": contract.get("schemaVersion"),
            "backend_ok": st["backend"]["ok"],
            "stage_rect": st["stageRect"],
            "gamestart_matched": matched,
            "eval": eval_gs,
            "frame_std": std_val,
        }


def run_all_suites(kco_root: Path, kcps_data_dir: Path | None = None) -> int:
    patterns: dict[str, dict[str, Any]] | None = None
    points: dict[str, dict[str, Any]] | None = None
    kcps_images_dir: Path | None = None
    p_gamestart: dict[str, Any] | None = None
    p_home: dict[str, Any] | None = None
    p_sortie: dict[str, Any] | None = None

    if kcps_data_dir is not None:
        patterns, points = load_kcps_assets(kcps_data_dir)
        kcps_images_dir = kcps_data_dir / "images"
        p_gamestart = patterns["GameStart_Button_Normal"]
        p_home = patterns["Home_SortieButton_Normal"]
        p_sortie = patterns["Home_Sortie"]
    else:
        print(
            "[info] KCPS_DATA_DIR not set; running without external KCPS OpenCV templates (non-blank frame checks enabled).",
            flush=True,
        )

    results: list[SuiteResult] = []
    mode_reports: dict[str, dict[str, Any]] = {}

    def record(suite_id: int, name: str, passed: bool, detail: str, started: float) -> None:
        dur = round(time.monotonic() - started, 2)
        results.append(SuiteResult(suite_id, name, passed, detail, dur))
        tag = "PASS" if passed else "FAIL"
        print(f"[{tag}] Suite {suite_id}: {name} ({dur}s) - {detail}", flush=True)

    # ------------------------------------------------------------------
    # Suite 1 (Pre-snapshot): Zero-pollution pre-snapshot
    # ------------------------------------------------------------------
    t0 = time.monotonic()
    src_dir = kco_root / "game" / "src"
    tools_dir = kco_root / "tools"
    assert src_dir.is_dir(), f"Missing {src_dir}"
    assert tools_dir.is_dir(), f"Missing {tools_dir}"
    pre_src = snapshot_directory(src_dir)
    pre_tools = snapshot_directory(tools_dir)
    print(
        f"[info] Pre-snapshot recorded: game/src={pre_src['file_count']} files, tools={pre_tools['file_count']} files",
        flush=True,
    )

    # ------------------------------------------------------------------
    # Suite 2: SDK + Offscreen & Headless Full-Stack Boot
    # ------------------------------------------------------------------
    t2 = time.monotonic()
    primary_mode_kwargs: dict[str, bool] = {"offscreen": True, "headless": False}
    try:
        off_report = probe_render_mode(
            kco_root, "offscreen", p_gamestart, kcps_images_dir, offscreen=True, headless=False
        )
        mode_reports["offscreen"] = off_report
        hdl_report = probe_render_mode(
            kco_root, "headless", p_gamestart, kcps_images_dir, offscreen=False, headless=True
        )
        mode_reports["headless"] = hdl_report

        if not off_report["gamestart_matched"] and hdl_report["gamestart_matched"]:
            primary_mode_kwargs = {"offscreen": False, "headless": True}

        both_rendered = off_report["gamestart_matched"] and hdl_report["gamestart_matched"]
        any_rendered = off_report["gamestart_matched"] or hdl_report["gamestart_matched"]
        detail = (
            f"offscreen(matched={off_report['gamestart_matched']}, corr={off_report['eval'].get('corr')}, std={off_report['frame_std']}); "
            f"headless(matched={hdl_report['gamestart_matched']}, corr={hdl_report['eval'].get('corr')}, std={hdl_report['frame_std']}); "
            f"schema=v{off_report['schema_version']}"
        )
        assert any_rendered, f"Neither offscreen nor headless rendered GameStart cleanly: {detail}"
        record(2, "SDK + Offscreen/Headless Full-Stack Boot", True, detail, t2)
    except Exception as exc:
        record(2, "SDK + Offscreen/Headless Full-Stack Boot", False, str(exc), t2)
        both_rendered = False

    # ------------------------------------------------------------------
    # Suites 3 - 8 on a single live tri-isolated KcoSandboxInstance
    # ------------------------------------------------------------------
    try:
        with KcoSandboxInstance(
            kco_root=kco_root,
            chs_enabled=False,
            **primary_mode_kwargs,
        ) as sb:
            ctl = sb.controller
            ensure_account_ready(sb)

            # ----------------------------------------------------------
            # Suite 3: Visual Capture + Mouse Interaction + OpenCV Match
            # ----------------------------------------------------------
            t3 = time.monotonic()
            try:
                if p_gamestart is not None and kcps_images_dir is not None:
                    # Match GameStart first so canvas is fully rendered, then verify JPEG & PNG captures
                    ok_gs, ev_gs, _ = wait_for_pattern(ctl, p_gamestart, kcps_images_dir, timeout_s=25.0)
                    assert ok_gs, f"Failed to match GameStart_Button_Normal: {ev_gs}"
                else:
                    ok_gs, ev_gs, _ = wait_for_nonblank_frame(ctl, timeout_s=25.0)
                    assert ok_gs, f"Failed to capture non-blank initial frame: {ev_gs}"

                # Verify JPEG 900x540 (with token)
                jpg_bytes = ctl.capture(fmt="jpeg", include_token=True)
                img_j = decode_image(jpg_bytes)
                assert img_j.shape[:2] == (540, 900), f"Unexpected JPEG shape: {img_j.shape}"
                assert float(img_j.std()) > 15.0, f"JPEG frame appears blank (std={img_j.std():.2f})"

                # Verify PNG 1200x720 WITHOUT token (DelayCapturer compatibility)
                raw_png_resp = httpx.get(f"{sb.kcps_url}/capture", params={"format": "png"}, timeout=15.0)
                assert raw_png_resp.status_code == 200, f"PNG without token returned {raw_png_resp.status_code}"
                assert raw_png_resp.headers["content-type"].startswith("image/png")
                img_p = decode_image(raw_png_resp.content)
                assert img_p.shape[:2] == (720, 1200), f"Unexpected PNG shape: {img_p.shape}"
                assert float(img_p.std()) > 15.0, f"PNG frame appears blank (std={img_p.std():.2f})"

                if (
                    points is not None
                    and p_home is not None
                    and p_sortie is not None
                    and kcps_images_dir is not None
                ):
                    # Click GameStart -> Home -> click Sortie -> Home_Sortie -> click Home -> Home
                    click_point_5step(ctl, points["GameStart_GameStartButton"])
                    ok_home1, ev_home1, _ = wait_for_pattern(ctl, p_home, kcps_images_dir, timeout_s=25.0)
                    assert ok_home1, f"Failed to reach Home_SortieButton_Normal: {ev_home1}"

                    click_point_5step(ctl, points["Home_SortieButton"])
                    ok_sortie, ev_sortie, _ = wait_for_pattern(ctl, p_sortie, kcps_images_dir, timeout_s=15.0)
                    assert ok_sortie, f"Failed to reach Home_Sortie: {ev_sortie}"

                    click_point_5step(ctl, points["Home_Menu_HomeButton"])
                    ok_home2, ev_home2, _ = wait_for_pattern(ctl, p_home, kcps_images_dir, timeout_s=15.0)
                    assert ok_home2, f"Failed to return to Home_SortieButton_Normal: {ev_home2}"

                    suite3_detail = (
                        f"JPEG 900x540 ({len(jpg_bytes)}B), PNG 1200x720 no-token ({len(raw_png_resp.content)}B); "
                        f"corr(GS={ev_gs['corr']}, Home={ev_home1['corr']}, Sortie={ev_sortie['corr']}, BackHome={ev_home2['corr']})"
                    )
                else:
                    # Without KCPS asset templates, click the standard GameStart coordinates to enter Home/port
                    ctl.click(0.66, 0.72)
                    deadline = time.time() + 20.0
                    port_seen = False
                    while time.time() < deadline:
                        entries = ctl.get_trace().get("entries", [])
                        if any(e.get("pathname") == "/kcsapi/api_port/port" for e in entries):
                            port_seen = True
                            break
                        time.sleep(0.4)
                    assert port_seen, "Clicked GameStart (0.66, 0.72) but /kcsapi/api_port/port was not observed"
                    suite3_detail = (
                        f"JPEG 900x540 ({len(jpg_bytes)}B), PNG 1200x720 no-token ({len(raw_png_resp.content)}B); "
                        "click entered port (KCPS templates omitted)"
                    )

                record(
                    3,
                    "Visual Capture + Mouse + OpenCV Matching",
                    True,
                    suite3_detail,
                    t3,
                )
            except Exception as exc:
                record(3, "Visual Capture + Mouse + OpenCV Matching", False, str(exc), t3)

            # ----------------------------------------------------------
            # Suite 4: All 14 /data Slices + /response + /request + trace
            # ----------------------------------------------------------
            t4 = time.monotonic()
            try:
                slice_types: dict[str, str] = {}
                for slice_name in ALL_DATA_SLICES:
                    payload = ctl.get_data(slice_name)
                    assert payload is not None, f"/data?type={slice_name} returned null"
                    slice_types[slice_name] = type(payload).__name__

                ships_data = ctl.get_data("ships")
                fleets_data = ctl.get_data("fleets")
                resources_data = ctl.get_data("resources")
                sortie_data = ctl.get_data("sortie")
                battle_data = ctl.get_data("battle")
                assert isinstance(ships_data, dict) and len(ships_data) >= 1
                assert isinstance(fleets_data, list) and len(fleets_data) >= 1
                assert isinstance(resources_data, list) and len(resources_data) == 8
                assert "sortieStatus" in sortie_data and "currentNode" in sortie_data
                assert "_status" in battle_data and "result" in battle_data

                # /response checks (both canonical /kcsapi/... and shorthand api_...)
                resp_start2 = ctl.get_response("/kcsapi/api_start2/getData")
                resp_start2_short = ctl.get_response("api_start2/getData")
                resp_port = ctl.get_response("/kcsapi/api_port/port")
                assert isinstance(resp_start2, dict) and len(resp_start2) > 0, "Missing cached api_start2/getData"
                assert resp_start2_short == resp_start2, "Shorthand api_start2/getData mismatch"
                assert isinstance(resp_port, dict) and len(resp_port) > 0, "Missing cached api_port/port"

                # /request check + api_token stripping
                req_port = ctl.get_request("/kcsapi/api_port/port")
                assert isinstance(req_port, dict) and isinstance(req_port.get("body"), dict), f"Invalid /request: {req_port}"
                assert "api_token" not in req_port["body"], f"api_token leaked in /request: {req_port}"

                # /__sandbox/trace check + api_token stripping + clear_trace()
                trace_before = ctl.get_trace()
                entries = trace_before.get("entries", [])
                assert len(entries) >= 2, f"Expected >=2 trace entries, got {len(entries)}"
                assert any(e["pathname"] == "/kcsapi/api_port/port" for e in entries), "Missing api_port/port in trace"
                for entry in entries:
                    assert entry["pathname"].startswith("/kcsapi/"), f"Unexpected trace pathname: {entry}"
                    assert "api_token" not in (entry.get("requestBody") or {}), f"api_token leaked in trace: {entry}"

                cleared_res = ctl.clear_trace()
                assert cleared_res.get("ok") is True and int(cleared_res.get("cleared", 0)) >= 2
                trace_after = ctl.get_trace()
                assert trace_after.get("total") == 0 and len(trace_after.get("entries", [])) == 0

                record(
                    4,
                    "14 /data Slices + /response + /request + Trace",
                    True,
                    f"14 slices ok ({len(ships_data)} ships); /response & /request verified (api_token stripped); trace {cleared_res['cleared']}->0",
                    t4,
                )
            except Exception as exc:
                record(4, "14 /data Slices + /response + /request + Trace", False, str(exc), t4)

            # ----------------------------------------------------------
            # Suite 5: State Seeding (/state/*)
            # ----------------------------------------------------------
            t5 = time.monotonic()
            seeded_ship_id: int | None = None
            seeded_ship_maxhp: int = 0
            try:
                ships_map = ctl.get_data("ships")
                repairs_before = ctl.get_data("repairs")
                busy_ships = {int(d.get("api_ship_id", 0)) for d in repairs_before if int(d.get("api_state", 0)) == 1}
                # Pick a ship with maxhp >= 12 not currently in a repair dock
                for sid_str, sdata in ships_map.items():
                    sid = int(sid_str)
                    mhp = int(sdata.get("api_maxhp", 0))
                    if sid not in busy_ships and mhp >= 12:
                        seeded_ship_id = sid
                        seeded_ship_maxhp = mhp
                        break
                assert seeded_ship_id is not None, "Could not find an eligible ship in /data?type=ships"

                # set_ship(taiha, condition=85)
                ctl.set_ship(seeded_ship_id, damage_state="taiha", condition=85)
                ship_after = ctl.get_data("ships")[str(seeded_ship_id)]
                expected_taiha_max = max(1, math.floor(seeded_ship_maxhp * 0.25))
                assert int(ship_after["api_nowhp"]) <= expected_taiha_max, (
                    f"Expected taiha hp <= {expected_taiha_max}, got {ship_after['api_nowhp']}"
                )
                assert int(ship_after["api_cond"]) == 85, f"Expected cond=85, got {ship_after['api_cond']}"

                # set_materials(fuel=12345, ammo=23456)
                ctl.set_materials(fuel=12345, ammo=23456)
                res_after = ctl.get_data("resources")
                assert res_after[0] == 12345 and res_after[1] == 23456, f"Unexpected resources: {res_after}"

                # set_dock(kind="repair", dock_id=1, state=1, ship_id=ship_id, remaining_seconds=120)
                now_before_dock = int(ctl.clock()["nowMs"])
                ctl.set_dock(kind="repair", dock_id=1, state=1, ship_id=seeded_ship_id, remaining_seconds=120)
                repairs_after = ctl.get_data("repairs")
                dock1 = next((d for d in repairs_after if int(d["api_id"]) == 1), None)
                assert dock1 is not None, f"Dock 1 not found in repairs: {repairs_after}"
                assert int(dock1["api_state"]) == 1, f"Expected dock1 state=1, got {dock1}"
                assert int(dock1["api_ship_id"]) == seeded_ship_id, f"Expected dock1 ship_id={seeded_ship_id}, got {dock1}"
                assert int(dock1["api_complete_time"]) > now_before_dock, f"Expected complete_time > {now_before_dock}, got {dock1}"

                # set_quest(quest_id=201, active=1, progress=1)
                ctl.set_quest(quest_id=201, active=1, progress=1)
                summary = ctl.state_summary()
                q201 = next((q for q in summary.get("activeQuests", []) if int(q["id"]) == 201), None)
                assert q201 is not None and int(q201["active"]) == 1 and int(q201["progress"]) == 1, (
                    f"Quest 201 not reflected in state_summary: {summary.get('activeQuests')}"
                )

                record(
                    5,
                    "State Seeding (/state/*)",
                    True,
                    (
                        f"ship#{seeded_ship_id} hp={ship_after['api_nowhp']}/{seeded_ship_maxhp} cond=85; "
                        f"materials=[12345,23456]; repair dock1 active; quest#201 active/progress=1"
                    ),
                    t5,
                )
            except Exception as exc:
                record(5, "State Seeding (/state/*)", False, str(exc), t5)

            # ----------------------------------------------------------
            # Suite 6: Virtual Clock (/__sandbox/clock/*)
            # ----------------------------------------------------------
            t6 = time.monotonic()
            try:
                clk_before = ctl.clock()
                assert clk_before.get("installed") is True
                clk_adv = ctl.advance_clock(seconds=300)
                assert int(clk_adv["offsetMs"]) >= 300000, f"Expected offsetMs >= 300000, got {clk_adv}"

                # Trigger /kcsapi/api_port/port using the live session token so KCO runs settleState(Date.now())
                live_token = extract_live_api_token(ctl)
                port_resp = httpx.post(
                    f"{sb.game_url}/kcsapi/api_port/port",
                    data={"api_token": live_token},
                    timeout=15.0,
                )
                assert port_resp.status_code == 200, f"api_port/port returned {port_resp.status_code}"
                port_json = parse_svdata(port_resp.text)
                assert port_json.get("api_result") == 1, f"api_port/port failed: {port_json}"

                # Verify repair dock 1 completed and ship healed to max HP
                repairs_settled = ctl.get_data("repairs")
                dock1_after = next((d for d in repairs_settled if int(d["api_id"]) == 1), None)
                assert dock1_after is not None and int(dock1_after["api_state"]) == 0 and int(dock1_after["api_ship_id"]) == 0, (
                    f"Expected repair dock 1 to complete after +300s clock advance, got {dock1_after}"
                )
                assert seeded_ship_id is not None
                healed_ship = ctl.get_data("ships")[str(seeded_ship_id)]
                assert int(healed_ship["api_nowhp"]) == seeded_ship_maxhp, (
                    f"Expected ship#{seeded_ship_id} healed to {seeded_ship_maxhp}, got {healed_ship['api_nowhp']}"
                )

                clk_reset = ctl.reset_clock()
                assert int(clk_reset["offsetMs"]) == 0 and clk_reset["frozen"] is False, f"Clock reset failed: {clk_reset}"

                record(
                    6,
                    "Virtual Clock (/__sandbox/clock/*)",
                    True,
                    f"offsetMs={clk_adv['offsetMs']} settled dock1->idle & healed ship#{seeded_ship_id} to {healed_ship['api_nowhp']}/{seeded_ship_maxhp}; reset->0",
                    t6,
                )
            except Exception as exc:
                record(6, "Virtual Clock (/__sandbox/clock/*)", False, str(exc), t6)

            # ----------------------------------------------------------
            # Suite 7: Hot Snapshot Save & Restore (/__sandbox/snapshots/*)
            # ----------------------------------------------------------
            t7 = time.monotonic()
            try:
                assert sb._server_proc is not None and sb._browser_proc is not None
                srv_pid_before = sb._server_proc.pid
                brw_pid_before = sb._browser_proc.pid

                # Ensure baseline fuel=12345 (in case natural material recovery ticked during +300s clock advance)
                ctl.set_materials(fuel=12345, ammo=23456)
                assert ctl.get_data("resources")[0] == 12345

                save_res = ctl.save_snapshot("baseline")
                assert save_res.get("ok") is True
                snaps = ctl.list_snapshots().get("snapshots", [])
                assert any(s.get("name") == "baseline" for s in snaps), f"baseline missing from {snaps}"

                ctl.set_materials(fuel=777)
                assert ctl.get_data("resources")[0] == 777, "Failed to mutate fuel to 777"

                restore_res = ctl.restore_snapshot("baseline", reload_game=True, wait_ready=True, timeout_ms=20000)
                assert restore_res.get("ok") is True
                assert sb._server_proc.pid == srv_pid_before and sb._server_proc.poll() is None
                assert sb._browser_proc.pid == brw_pid_before and sb._browser_proc.poll() is None

                res_restored = ctl.get_data("resources")
                assert res_restored[0] == 12345, f"Expected restored fuel=12345, got {res_restored}"

                # Verify stage reloaded cleanly to GameStart screen
                if p_gamestart is not None and kcps_images_dir is not None:
                    ok_gs_reload, ev_gs_reload, _ = wait_for_pattern(
                        ctl, p_gamestart, kcps_images_dir, timeout_s=25.0
                    )
                    assert ok_gs_reload, f"Stage did not reload cleanly to GameStart: {ev_gs_reload}"
                    reload_note = f"reloaded GameStart corr={ev_gs_reload['corr']}"
                else:
                    ok_gs_reload, ev_gs_reload, _ = wait_for_nonblank_frame(ctl, timeout_s=25.0)
                    assert ok_gs_reload, f"Stage did not reload cleanly to non-blank frame: {ev_gs_reload}"
                    reload_note = f"reloaded frame std={ev_gs_reload['std']}"

                record(
                    7,
                    "Hot Snapshot Save & Restore",
                    True,
                    f"fuel 12345->777->12345 without restarting PIDs ({srv_pid_before}/{brw_pid_before}); {reload_note}",
                    t7,
                )
            except Exception as exc:
                record(7, "Hot Snapshot Save & Restore", False, str(exc), t7)

            # ----------------------------------------------------------
            # Suite 8: Dual-Layer Fault Injection
            # ----------------------------------------------------------
            t8 = time.monotonic()
            try:
                # 8a. Terminal layer fault (/capture -> 500 once, then 200)
                tf_res = ctl.inject_terminal_fault(path_prefix="/capture", status=500, remaining=1)
                assert tf_res.get("ok") is True
                r_cap_500 = httpx.get(f"{sb.kcps_url}/capture", params={"token": sb.token}, timeout=15.0)
                assert r_cap_500.status_code == 500, f"Expected terminal fault 500, got {r_cap_500.status_code}"
                r_cap_200 = httpx.get(f"{sb.kcps_url}/capture", params={"token": sb.token}, timeout=15.0)
                assert r_cap_200.status_code == 200 and len(r_cap_200.content) > 1000, (
                    f"Expected recovery 200 JPEG, got {r_cap_200.status_code}"
                )

                # 8b. Backend director fault (/kcsapi/api_get_member/material -> api_result 201 once, then 1)
                kf_res = ctl.inject_kcsapi_fault(
                    path_prefix="/kcsapi/api_get_member/material",
                    api_result=201,
                    api_result_msg="cat error",
                    remaining=1,
                )
                assert kf_res.get("ok") is True

                live_token2 = extract_live_api_token(ctl)
                r_mat_fault = httpx.post(
                    f"{sb.game_url}/kcsapi/api_get_member/material",
                    data={"api_token": live_token2},
                    timeout=15.0,
                )
                assert r_mat_fault.status_code == 200, f"Expected HTTP 200 cat-error envelope, got {r_mat_fault.status_code}"
                mat_fault_json = parse_svdata(r_mat_fault.text)
                assert mat_fault_json.get("api_result") == 201 and mat_fault_json.get("api_result_msg") == "cat error", (
                    f"Unexpected director fault payload: {mat_fault_json}"
                )

                r_mat_ok = httpx.post(
                    f"{sb.game_url}/kcsapi/api_get_member/material",
                    data={"api_token": live_token2},
                    timeout=15.0,
                )
                assert r_mat_ok.status_code == 200
                mat_ok_json = parse_svdata(r_mat_ok.text)
                assert mat_ok_json.get("api_result") == 1 and isinstance(mat_ok_json.get("api_data"), list), (
                    f"Expected clean recovery api_result=1, got {mat_ok_json}"
                )

                record(
                    8,
                    "Dual-Layer Fault Injection",
                    True,
                    "terminal /capture 500->200; backend /kcsapi/api_get_member/material api_result 201('cat error')->1",
                    t8,
                )
            except Exception as exc:
                record(8, "Dual-Layer Fault Injection", False, str(exc), t8)
    except Exception as exc:
        if len(results) < 7:
            record(3, "Sandbox Runtime Session", False, f"Session aborted: {exc}", time.monotonic())

    # ------------------------------------------------------------------
    # Suite 9: PowerShell Launcher Lifecycle (start-sandbox.ps1)
    # ------------------------------------------------------------------
    t9 = time.monotonic()
    ps_work_dir = Path(tempfile.mkdtemp(prefix="KCO-SandBox-ps1-")).resolve()
    ps_script = SANDBOX_ROOT / "start-sandbox.ps1"
    ps_started = False
    try:
        free_game_port = find_free_port()
        free_kcps_port = find_free_port(exclude=free_game_port)
        start_cmd = [
            "powershell",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(ps_script),
            "-KcoRoot",
            str(kco_root),
            "-GamePort",
            str(free_game_port),
            "-KcpsPort",
            str(free_kcps_port),
            "-WorkDir",
            str(ps_work_dir),
            "-Headless",
            "-WaitReady",
        ]
        start_proc = subprocess.run(start_cmd, capture_output=True, text=True, timeout=90, check=False)
        ps_started = True
        assert start_proc.returncode == 0, (
            f"start-sandbox.ps1 start failed (rc={start_proc.returncode}):\nSTDOUT:\n{start_proc.stdout}\nSTDERR:\n{start_proc.stderr}"
        )

        pids_path = ps_work_dir / "pids.json"
        assert pids_path.is_file(), f"pids.json not created at {pids_path}"
        pids_data = json.loads(pids_path.read_text(encoding="utf-8-sig"))
        srv_pid = int(pids_data["serverPid"])
        brw_pid = int(pids_data["browserPid"])
        assert is_pid_running(srv_pid) and is_pid_running(brw_pid), (
            f"Expected both serverPid={srv_pid} and browserPid={brw_pid} running"
        )

        st_resp = httpx.get(f"http://127.0.0.1:{free_kcps_port}/__sandbox/status", timeout=10.0)
        assert st_resp.status_code == 200, f"/__sandbox/status returned {st_resp.status_code}"
        st_json = st_resp.json()
        assert st_json.get("backend", {}).get("ok") is True, f"backend.ok not True: {st_json.get('backend')}"
        assert int((st_json.get("stageRect") or {}).get("width", 0)) >= 300, f"Invalid stageRect: {st_json.get('stageRect')}"

        stop_cmd = [
            "powershell",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(ps_script),
            "-WorkDir",
            str(ps_work_dir),
            "-Stop",
        ]
        stop_proc = subprocess.run(stop_cmd, capture_output=True, text=True, timeout=30, check=False)
        assert stop_proc.returncode == 0, f"start-sandbox.ps1 -Stop failed: {stop_proc.stderr}"

        # Wait briefly for Windows process handles to finalize teardown
        deadline = time.time() + 5.0
        while time.time() < deadline and (is_pid_running(srv_pid) or is_pid_running(brw_pid)):
            time.sleep(0.2)

        assert not pids_path.exists(), "pids.json still exists after -Stop"
        assert not is_pid_running(srv_pid), f"serverPid={srv_pid} still running after -Stop"
        assert not is_pid_running(brw_pid), f"browserPid={brw_pid} still running after -Stop"

        record(
            9,
            "PowerShell Launcher Lifecycle",
            True,
            f"started ports {free_game_port}/{free_kcps_port} (PIDs {srv_pid}/{brw_pid}), status=200, -Stop terminated both PIDs cleanly",
            t9,
        )
    except Exception as exc:
        if ps_started:
            subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(ps_script),
                    "-WorkDir",
                    str(ps_work_dir),
                    "-Stop",
                ],
                capture_output=True,
                timeout=20,
                check=False,
            )
        record(9, "PowerShell Launcher Lifecycle", False, str(exc), t9)
    finally:
        shutil.rmtree(ps_work_dir, ignore_errors=True)

    # ------------------------------------------------------------------
    # Suite 1 (Post-snapshot assertion): Zero-pollution check
    # ------------------------------------------------------------------
    try:
        post_src = snapshot_directory(src_dir)
        post_tools = snapshot_directory(tools_dir)
        src_diffs = diff_directory_snapshots(pre_src, post_src)
        tools_diffs = diff_directory_snapshots(pre_tools, post_tools)
        assert not src_diffs and not tools_diffs, f"KCO directory mutated! game/src={src_diffs}, tools={tools_diffs}"
        record(
            1,
            "Zero-Pollution Snapshot (KCO)",
            True,
            f"game/src ({post_src['file_count']} files) & tools ({post_tools['file_count']} files) untouched (0 changes)",
            t0,
        )
    except Exception as exc:
        record(1, "Zero-Pollution Snapshot (KCO)", False, str(exc), t0)

    # ------------------------------------------------------------------
    # Summary table
    # ------------------------------------------------------------------
    results.sort(key=lambda r: r.suite_id)
    print("\n" + "=" * 96)
    print(f"{'Suite':<7} {'Status':<8} {'Time':<8} {'Name':<42} Detail")
    print("-" * 96)
    for r in results:
        status_str = "PASS" if r.passed else "FAIL"
        print(f"{r.suite_id:<7} {status_str:<8} {r.duration_s:>5.2f}s  {r.name:<42} {r.detail}")
    print("=" * 96)

    if mode_reports:
        print("\nRender Mode Report:")
        for mname, mdata in mode_reports.items():
            print(f"  - {mname}: {json.dumps(mdata, ensure_ascii=False)}")

    failed = [r for r in results if not r.passed]
    if failed:
        print(f"\nFAILED: {len(failed)}/{len(results)} suites failed.")
        return 1
    print(f"\nALL {len(results)} VERIFICATION SUITES PASSED!")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Run full-stack E2E verification for KCO-SandBox.")
    parser.add_argument(
        "--kco-root",
        default=os.environ.get("KCO_ROOT", ""),
        help="Path to upstream KCO root directory (or set KCO_ROOT env var)",
    )
    parser.add_argument(
        "--kcps-data-dir",
        default=os.environ.get("KCPS_DATA_DIR", ""),
        help="Optional path to KCPS data directory containing patterns.json, points.json, and images/ (or set KCPS_DATA_DIR env var)",
    )
    args = parser.parse_args()
    raw_kco_root = str(args.kco_root or "").strip()
    if not raw_kco_root:
        parser.error(
            "KCO root directory is required. Pass --kco-root <path> or set the KCO_ROOT environment variable."
        )
    raw_kcps_data_dir = str(args.kcps_data_dir or "").strip()
    kcps_data_path = Path(raw_kcps_data_dir).resolve() if raw_kcps_data_dir else None
    return run_all_suites(Path(raw_kco_root).resolve(), kcps_data_dir=kcps_data_path)


if __name__ == "__main__":
    sys.exit(main())
