"""Standalone Python SDK for kco-sandbox (zero-write external KCO test sandbox).

Provides:
- ``KcoSandboxInstance``: Context manager for tri-isolated sandbox runs (free ports,
  isolated work directory, copied seed SQLite DB, clean process-tree teardown on
  Windows and POSIX). Never writes inside ``KCO_ROOT``.
- ``KcoSandboxController``: Typed HTTP client wrapping all ``/__sandbox/*`` control
  plane endpoints and standard KCPS terminal endpoints (``/data``, ``/response``,
  ``/request``, ``/capture``, ``/mouse``, ``/reload``, ``/hello``, ``/version``).
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

import httpx

DEFAULT_KCO_ROOT: Path | None = None
DEFAULT_SANDBOX_ROOT = Path(__file__).resolve().parents[2]

_DEFAULT_VANILLA_MODS: dict[str, Any] = {
    "schemaVersion": 1,
    "workshop": {"enabled": False, "consumeEquipment": True, "allEquipment": False},
    "seasonalExchangeLimits": False,
    "guaranteedRescue": False,
    "easyMode": False,
    "tripleMaterialRecovery": False,
    "tripleRepairSpeed": False,
    "tripleExpeditionSpeed": False,
    "preserveAircraftProficiency": False,
    "practice": {"consumeSupply": True, "aircraftLoss": True, "proficiencyLoss": True},
}


class SandboxApiError(RuntimeError):
    """Raised when a sandbox HTTP control or KCPS terminal request fails."""

    def __init__(
        self,
        status_code: int,
        method: str,
        path: str,
        body: str,
    ) -> None:
        self.status_code = status_code
        self.method = method
        self.path = path
        self.body = body
        super().__init__(f"kco-sandbox {method} {path} returned HTTP {status_code}: {body[:300]}")


@dataclass(frozen=True)
class SandboxInstanceInfo:
    """Connection metadata for a running ``KcoSandboxInstance``."""

    kco_root: Path
    sandbox_root: Path
    work_dir: Path
    db_path: Path
    game_port: int
    kcps_port: int
    token: str
    chs_enabled: bool
    headless: bool
    offscreen: bool

    @property
    def game_url(self) -> str:
        return f"http://127.0.0.1:{self.game_port}"

    @property
    def kcps_url(self) -> str:
        return f"http://127.0.0.1:{self.kcps_port}"


def _find_free_port(exclude: int | None = None) -> int:
    for _ in range(32):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0))
            port = int(sock.getsockname()[1])
        if port != exclude:
            return port
    raise RuntimeError("Unable to allocate a free local TCP port")


def _is_path_inside(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _kill_process_tree(proc: subprocess.Popen[bytes] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    else:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        except OSError:
            proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        if os.name != "nt":
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
        else:
            proc.kill()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            pass


def _is_backend_status_ok(status_payload: Mapping[str, Any]) -> bool:
    backend = status_payload.get("backend")
    if not isinstance(backend, Mapping):
        return False
    if backend.get("ok") is True:
        return True
    kcps = backend.get("kcps")
    if isinstance(kcps, Mapping) and kcps.get("ok") is True:
        return True
    return False


def _drop_none(mapping: Mapping[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in mapping.items() if v is not None}


class KcoSandboxController:
    """Typed HTTP client for the kco-sandbox control plane and KCPS terminal APIs.

    All requests talk to the Electron shell's local HTTP server (``kcps_port``),
    which serves ``/__sandbox/status``, ``/__sandbox/fault``, ``/__sandbox/reload``,
    standard KCPS endpoints, and transparently proxies all backend ``/__sandbox/*``
    routes.
    """

    def __init__(
        self,
        base_url: str,
        *,
        token: str = "",
        timeout: float = 15.0,
        client: httpx.Client | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token
        self._owns_client = client is None
        self._client = client or httpx.Client(
            base_url=self.base_url,
            timeout=httpx.Timeout(timeout),
        )

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def __enter__(self) -> KcoSandboxController:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def _token_params(self, include_token: bool = True) -> dict[str, str]:
        if include_token and self.token:
            return {"token": self.token}
        return {}

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        json_body: Any = None,
        timeout: float | None = None,
    ) -> httpx.Response:
        query = {k: str(v) for k, v in (params or {}).items() if v is not None}
        kwargs: dict[str, Any] = {}
        if query:
            kwargs["params"] = query
        if json_body is not None:
            kwargs["json"] = json_body
        if timeout is not None:
            kwargs["timeout"] = timeout
        resp = self._client.request(method, path, **kwargs)
        if resp.status_code >= 400:
            raise SandboxApiError(resp.status_code, method, path, resp.text)
        return resp

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        json_body: Any = None,
        timeout: float | None = None,
    ) -> Any:
        resp = self._request(method, path, params=params, json_body=json_body, timeout=timeout)
        if not resp.content.strip():
            return {}
        return resp.json()

    # ------------------------------------------------------------------
    # Status, contract & health
    # ------------------------------------------------------------------

    def status(self) -> dict[str, Any]:
        """GET /__sandbox/status."""
        return self._request_json("GET", "/__sandbox/status")

    def check_contract(self) -> dict[str, Any]:
        """GET /__sandbox/contract."""
        return self._request_json("GET", "/__sandbox/contract")

    def hello(self) -> dict[str, Any]:
        """GET /hello."""
        return self._request_json("GET", "/hello", params=self._token_params())

    def version(self) -> dict[str, Any]:
        """GET /version."""
        return self._request_json("GET", "/version", params=self._token_params())

    # ------------------------------------------------------------------
    # Virtual clock
    # ------------------------------------------------------------------

    def clock(self) -> dict[str, Any]:
        """GET /__sandbox/clock."""
        return self._request_json("GET", "/__sandbox/clock")

    def advance_clock(
        self,
        *,
        seconds: float = 0.0,
        minutes: float = 0.0,
        hours: float = 0.0,
        ms: int = 0,
    ) -> dict[str, Any]:
        """POST /__sandbox/clock/advance with ``{ deltaMs }``."""
        delta_ms = int(round((hours * 3600.0 + minutes * 60.0 + seconds) * 1000.0)) + int(ms)
        return self._request_json("POST", "/__sandbox/clock/advance", json_body={"deltaMs": delta_ms})

    def set_clock(
        self,
        *,
        offset_ms: int | None = None,
        now_ms: int | None = None,
    ) -> dict[str, Any]:
        """POST /__sandbox/clock/set with ``{ offsetMs?, nowMs? }``."""
        payload = _drop_none({"offsetMs": offset_ms, "nowMs": now_ms})
        if not payload:
            raise ValueError("set_clock requires at least one of offset_ms or now_ms")
        return self._request_json("POST", "/__sandbox/clock/set", json_body=payload)

    def freeze_clock(self, epoch_ms: int | None = None) -> dict[str, Any]:
        """POST /__sandbox/clock/freeze with optional ``{ epochMs }``."""
        payload = _drop_none({"epochMs": epoch_ms})
        return self._request_json("POST", "/__sandbox/clock/freeze", json_body=payload)

    def unfreeze_clock(self) -> dict[str, Any]:
        """POST /__sandbox/clock/unfreeze."""
        return self._request_json("POST", "/__sandbox/clock/unfreeze", json_body={})

    def reset_clock(self) -> dict[str, Any]:
        """POST /__sandbox/clock/reset."""
        return self._request_json("POST", "/__sandbox/clock/reset", json_body={})

    # ------------------------------------------------------------------
    # State manipulation
    # ------------------------------------------------------------------

    def state_summary(self) -> dict[str, Any]:
        """GET /__sandbox/state/summary."""
        return self._request_json("GET", "/__sandbox/state/summary")

    def set_ship(
        self,
        ship_id: int,
        *,
        hp: int | None = None,
        max_hp: int | None = None,
        damage_state: Literal["healthy", "shoha", "chuha", "taiha"] | None = None,
        cond: int | None = None,
        condition: int | None = None,
        fuel: int | None = None,
        ammo: int | None = None,
        bull: int | None = None,
        level: int | None = None,
        locked: bool | int | None = None,
        sally_area: int | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/state/ship."""
        resolved_cond = condition if condition is not None else cond
        resolved_ammo = ammo if ammo is not None else bull
        payload = _drop_none(
            {
                "shipId": ship_id,
                "hp": hp,
                "maxHp": max_hp,
                "damageState": damage_state,
                "condition": resolved_cond,
                "fuel": fuel,
                "ammo": resolved_ammo,
                "level": level,
                "locked": locked,
                "sallyArea": sally_area,
            }
        )
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/state/ship", json_body=payload)

    def set_fleet(
        self,
        deck_id: int,
        *,
        ship_ids: Sequence[int] | None = None,
        ships: Sequence[int] | None = None,
        cond: int | None = None,
        condition: int | None = None,
        fill_supply: bool | None = None,
        resupply: bool | None = None,
        damage_state: Literal["healthy", "shoha", "chuha", "taiha"] | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/state/fleet."""
        resolved_ships = ship_ids if ship_ids is not None else ships
        resolved_cond = condition if condition is not None else cond
        resolved_supply = fill_supply if fill_supply is not None else resupply
        payload = _drop_none(
            {
                "deckId": deck_id,
                "shipIds": list(resolved_ships) if resolved_ships is not None else None,
                "condition": resolved_cond,
                "fillSupply": resolved_supply,
                "damageState": damage_state,
            }
        )
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/state/fleet", json_body=payload)

    def set_dock(
        self,
        dock_id: int,
        *,
        kind: Literal["repair", "build"] = "repair",
        state: int | None = None,
        ship_id: int | None = None,
        result_master_id: int | None = None,
        complete_time: int | None = None,
        remaining_seconds: float | None = None,
        finish_now: bool | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/state/dock."""
        resolved_remaining = remaining_seconds
        if finish_now and resolved_remaining is None and complete_time is None:
            resolved_remaining = 0
        payload = _drop_none(
            {
                "kind": kind,
                "dockId": dock_id,
                "state": state,
                "shipId": ship_id,
                "resultMasterId": result_master_id,
                "completeTime": complete_time,
                "remainingSeconds": resolved_remaining,
            }
        )
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/state/dock", json_body=payload)

    def set_expedition(
        self,
        deck_id: int,
        *,
        status: str | None = None,
        complete_time: int | None = None,
        remaining_seconds: float | None = None,
        finish_now: bool | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/state/expedition."""
        resolved_remaining = remaining_seconds
        resolved_status = status
        if finish_now:
            if resolved_remaining is None and complete_time is None:
                resolved_remaining = 0
            if resolved_status is None:
                resolved_status = "returning"
        payload = _drop_none(
            {
                "deckId": deck_id,
                "status": resolved_status,
                "completeTime": complete_time,
                "remainingSeconds": resolved_remaining,
            }
        )
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/state/expedition", json_body=payload)

    def set_quest(
        self,
        quest_id: int,
        *,
        active: bool | int | None = None,
        progress: int | None = None,
        completed: bool | int | None = None,
        period_key: str | None = None,
        progress_json: Any = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/state/quest."""
        payload = _drop_none(
            {
                "questId": quest_id,
                "active": active,
                "progress": progress,
                "completed": completed,
                "periodKey": period_key,
                "progressJson": progress_json,
            }
        )
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/state/quest", json_body=payload)

    def set_materials(
        self,
        *,
        fuel: int | None = None,
        ammo: int | None = None,
        steel: int | None = None,
        bauxite: int | None = None,
        build_kit: int | None = None,
        repair_kit: int | None = None,
        devmat: int | None = None,
        screw: int | None = None,
        instant_build: int | None = None,
        instant_repair: int | None = None,
        dev_mat: int | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/state/materials."""
        payload = _drop_none(
            {
                "fuel": fuel,
                "ammo": ammo,
                "steel": steel,
                "bauxite": bauxite,
                "buildKit": build_kit if build_kit is not None else instant_build,
                "repairKit": repair_kit if repair_kit is not None else instant_repair,
                "devmat": devmat if devmat is not None else dev_mat,
                "screw": screw,
            }
        )
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/state/materials", json_body=payload)

    def set_airbase(
        self,
        area_id: int,
        base_id: int,
        *,
        squadron_id: int | None = None,
        action_kind: int | None = None,
        condition: int | None = None,
        cond: int | None = None,
        count: int | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/state/airbase."""
        resolved_cond = condition if condition is not None else cond
        payload = _drop_none(
            {
                "areaId": area_id,
                "baseId": base_id,
                "squadronId": squadron_id,
                "actionKind": action_kind,
                "condition": resolved_cond,
                "count": count,
            }
        )
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/state/airbase", json_body=payload)

    # ------------------------------------------------------------------
    # KCSAPI director rules & fault injection
    # ------------------------------------------------------------------

    def add_director_rule(
        self,
        rule: Mapping[str, Any] | None = None,
        *,
        rule_type: Literal["kcsapi_fault", "force_battle_damage", "override_response"] | None = None,
        path_prefix: str | None = None,
        remaining: int | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """POST /__sandbox/director/rules."""
        payload: dict[str, Any] = dict(rule or {})
        if rule_type is not None:
            payload["type"] = rule_type
        if path_prefix is not None:
            payload["pathPrefix"] = path_prefix
        if remaining is not None:
            payload["remaining"] = remaining
        payload.update(extra)
        return self._request_json("POST", "/__sandbox/director/rules", json_body=payload)

    def list_director_rules(self) -> dict[str, Any]:
        """GET /__sandbox/director/rules."""
        return self._request_json("GET", "/__sandbox/director/rules")

    def clear_director_rules(self, *, rule_id: str | None = None) -> dict[str, Any]:
        """DELETE /__sandbox/director/rules (optionally by ``id``)."""
        params = {"id": rule_id} if rule_id is not None else None
        return self._request_json("DELETE", "/__sandbox/director/rules", params=params)

    def inject_kcsapi_fault(
        self,
        path_prefix: str,
        *,
        http_status: int | None = None,
        status: int | None = None,
        delay_ms: int | None = None,
        remaining: int | None = 1,
        api_result: int | None = None,
        api_result_msg: str | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """Add a ``kcsapi_fault`` director rule targeting ``path_prefix``."""
        if status is not None:
            resolved_status = status
        elif http_status is not None:
            resolved_status = http_status
        else:
            resolved_status = 200 if api_result is not None else 500
        payload = _drop_none(
            {
                "type": "kcsapi_fault",
                "pathPrefix": path_prefix,
                "httpStatus": resolved_status,
                "delayMs": delay_ms,
                "apiResult": api_result,
                "apiResultMsg": api_result_msg,
                "remaining": remaining,
            }
        )
        payload.update(extra)
        return self.add_director_rule(payload)

    def inject_battle_damage(
        self,
        *,
        slot_index: int = 1,
        damage_state: Literal["taiha", "chuha", "shoha", "healthy"] | None = "taiha",
        target_hp: int | None = None,
        path_prefix: str | None = None,
        remaining: int | None = 1,
        **extra: Any,
    ) -> dict[str, Any]:
        """Add a ``force_battle_damage`` director rule (1-based ``slot_index`` 1..7)."""
        payload = _drop_none(
            {
                "type": "force_battle_damage",
                "slotIndex": slot_index,
                "damageState": damage_state,
                "targetHp": target_hp,
                "pathPrefix": path_prefix,
                "remaining": remaining,
            }
        )
        payload.update(extra)
        return self.add_director_rule(payload)

    def inject_terminal_fault(
        self,
        *,
        path_prefix: str = "",
        status: int = 500,
        delay_ms: int = 0,
        remaining: int | None = 1,
    ) -> dict[str, Any]:
        """POST /__sandbox/fault on the Electron KCPS terminal."""
        payload: dict[str, Any] = {
            "pathPrefix": path_prefix,
            "status": status,
            "delayMs": delay_ms,
            "remaining": remaining,
        }
        return self._request_json("POST", "/__sandbox/fault", json_body=payload)

    def list_terminal_faults(self) -> dict[str, Any]:
        """GET /__sandbox/fault on the Electron KCPS terminal."""
        return self._request_json("GET", "/__sandbox/fault")

    def clear_terminal_faults(self) -> dict[str, Any]:
        """DELETE /__sandbox/fault on the Electron KCPS terminal."""
        return self._request_json("DELETE", "/__sandbox/fault")

    # ------------------------------------------------------------------
    # Snapshots
    # ------------------------------------------------------------------

    def save_snapshot(self, name: str) -> dict[str, Any]:
        """POST /__sandbox/snapshots/save with ``{ name }``."""
        return self._request_json("POST", "/__sandbox/snapshots/save", json_body={"name": name})

    def restore_snapshot(
        self,
        name: str,
        *,
        reload_game: bool = True,
        restore_clock: bool = True,
        wait_ready: bool = True,
        timeout_ms: int = 15000,
    ) -> dict[str, Any]:
        """POST /__sandbox/snapshots/restore and optionally reload the Electron game view."""
        result = self._request_json(
            "POST",
            "/__sandbox/snapshots/restore",
            json_body={"name": name, "restoreClock": restore_clock},
        )
        if reload_game:
            reload_res = self.reload_game(wait=wait_ready, timeout_ms=timeout_ms)
            if isinstance(result, dict):
                result["reload"] = reload_res
        return result

    def list_snapshots(self) -> dict[str, Any]:
        """GET /__sandbox/snapshots."""
        return self._request_json("GET", "/__sandbox/snapshots")

    # ------------------------------------------------------------------
    # Trace & Reload
    # ------------------------------------------------------------------

    def get_trace(
        self,
        *,
        limit: int | None = None,
        since: int | None = None,
        prefix: str | None = None,
        path_prefix: str | None = None,
    ) -> dict[str, Any]:
        """GET /__sandbox/trace."""
        resolved_prefix = prefix if prefix is not None else path_prefix
        params = _drop_none({"limit": limit, "since": since, "prefix": resolved_prefix})
        return self._request_json("GET", "/__sandbox/trace", params=params)

    def clear_trace(self) -> dict[str, Any]:
        """DELETE /__sandbox/trace."""
        return self._request_json("DELETE", "/__sandbox/trace")

    def reload_game(
        self,
        *,
        wait: bool = True,
        timeout_ms: int = 15000,
    ) -> dict[str, Any]:
        """POST /__sandbox/reload to reload the Electron game view cleanly."""
        http_timeout = max(15.0, timeout_ms / 1000.0 + 5.0)
        return self._request_json(
            "POST",
            "/__sandbox/reload",
            json_body={"wait": wait, "timeoutMs": timeout_ms},
            timeout=http_timeout,
        )

    # ------------------------------------------------------------------
    # Standard KCPS terminal protocol endpoints
    # ------------------------------------------------------------------

    def get_data(self, slice_name: str) -> Any:
        """GET /data?type=<slice_name>[&token=...]."""
        params = self._token_params()
        params["type"] = slice_name
        return self._request_json("GET", "/data", params=params)

    def get_response(self, api_path: str) -> Any:
        """GET /response?type=<api_path>[&token=...]."""
        params = self._token_params()
        params["type"] = api_path
        return self._request_json("GET", "/response", params=params)

    def get_request(self, api_path: str) -> Any:
        """GET /request?type=<api_path>[&token=...]."""
        params = self._token_params()
        params["type"] = api_path
        return self._request_json("GET", "/request", params=params)

    def capture(
        self,
        *,
        fmt: Literal["jpeg", "png"] = "jpeg",
        width: int | None = None,
        height: int | None = None,
        include_token: bool = True,
    ) -> bytes:
        """GET /capture returning raw JPEG or PNG bytes."""
        params = self._token_params(include_token=include_token)
        if fmt == "png":
            params["format"] = "png"
        if width is not None:
            params["width"] = str(int(width))
        if height is not None:
            params["height"] = str(int(height))
        resp = self._request("GET", "/capture", params=params)
        return resp.content

    def send_mouse(
        self,
        action: Literal["enter", "move", "down", "up", "leave"],
        x: float,
        y: float,
    ) -> None:
        """GET /mouse?type=<action>&x=<float>&y=<float>[&token=...]."""
        if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
            raise ValueError(f"Normalized mouse coordinates out of [0, 1]: ({x}, {y})")
        params = self._token_params()
        params["type"] = action
        params["x"] = f"{x:.8f}"
        params["y"] = f"{y:.8f}"
        self._request("GET", "/mouse", params=params)

    def click(self, x: float, y: float, *, hold_seconds: float = 0.04) -> None:
        """Convenience normalized click sequence (enter -> move -> down -> up -> leave)."""
        self.send_mouse("enter", x, y)
        self.send_mouse("move", x, y)
        self.send_mouse("down", x, y)
        if hold_seconds > 0:
            time.sleep(hold_seconds)
        self.send_mouse("up", x, y)
        self.send_mouse("leave", x, y)


class KcoSandboxInstance:
    """Tri-isolated kco-sandbox lifecycle manager (context manager).

    Spawns the external ``backend/entry.ts`` and ``shell/main.cjs`` against any
    upstream KCO directory using free local ports, an isolated working directory,
    and a private copy of the seed SQLite database. Never writes inside ``kco_root``.
    """

    def __init__(
        self,
        *,
        kco_root: Path | str | None = None,
        sandbox_root: Path | str | None = None,
        work_dir: Path | str | None = None,
        seed_db_path: Path | str | None = None,
        token: str | None = None,
        chs_enabled: bool = False,
        headless: bool = False,
        offscreen: bool = False,
        game_port: int | None = None,
        kcps_port: int | None = None,
        ready_timeout_seconds: float = 40.0,
        keep_work_dir: bool = False,
        http_timeout_seconds: float = 15.0,
    ) -> None:
        raw_kco = kco_root if kco_root is not None else os.environ.get("KCO_ROOT", "").strip()
        if not raw_kco:
            raise ValueError(
                "kco_root is required. Pass kco_root=... explicitly or set the KCO_ROOT "
                "environment variable to your upstream KCO directory."
            )
        self._kco_root = Path(raw_kco).resolve()
        if sandbox_root is not None:
            self._sandbox_root = Path(sandbox_root).resolve()
        else:
            env_sandbox_root = os.environ.get("KCO_SANDBOX_ROOT", "").strip()
            self._sandbox_root = (
                Path(env_sandbox_root).resolve() if env_sandbox_root else DEFAULT_SANDBOX_ROOT
            )
        self._explicit_work_dir = Path(work_dir).resolve() if work_dir is not None else None
        self._owns_work_dir = work_dir is None
        self._work_dir: Path | None = self._explicit_work_dir
        self._seed_db_path = Path(seed_db_path).resolve() if seed_db_path is not None else None
        self._token = f"sb-{uuid4().hex[:12]}" if token is None else token
        self._chs_enabled = bool(chs_enabled)
        self._headless = bool(headless)
        self._offscreen = bool(offscreen)
        self._requested_game_port = game_port
        self._requested_kcps_port = kcps_port
        self._ready_timeout_seconds = float(ready_timeout_seconds)
        self._keep_work_dir = bool(keep_work_dir)
        self._http_timeout_seconds = float(http_timeout_seconds)

        self._server_proc: subprocess.Popen[bytes] | None = None
        self._browser_proc: subprocess.Popen[bytes] | None = None
        self.info: SandboxInstanceInfo | None = None
        self._controller: KcoSandboxController | None = None

    @property
    def controller(self) -> KcoSandboxController:
        if self._controller is None:
            raise RuntimeError("KcoSandboxInstance is not started yet")
        return self._controller

    @property
    def game_port(self) -> int:
        return self._require_info().game_port

    @property
    def kcps_port(self) -> int:
        return self._require_info().kcps_port

    @property
    def token(self) -> str:
        return self._require_info().token

    @property
    def db_path(self) -> Path:
        return self._require_info().db_path

    @property
    def work_dir(self) -> Path:
        return self._require_info().work_dir

    @property
    def game_url(self) -> str:
        return self._require_info().game_url

    @property
    def kcps_url(self) -> str:
        return self._require_info().kcps_url

    def _require_info(self) -> SandboxInstanceInfo:
        if self.info is None:
            raise RuntimeError("KcoSandboxInstance is not started yet")
        return self.info

    def _resolve_seed_db(self) -> Path | None:
        if self._seed_db_path is not None:
            if not self._seed_db_path.is_file():
                raise FileNotFoundError(f"Seed DB file not found: {self._seed_db_path}")
            return self._seed_db_path
        candidates = (
            self._kco_root / "game" / ".local" / "kcps-sandbox" / "save.sqlite",
            self._kco_root / "saves" / "save.sqlite",
            self._kco_root / "game" / ".local" / "save.sqlite",
        )
        for candidate in candidates:
            if candidate.is_file():
                return candidate
        return None

    def _resolve_node_exe(self) -> Path:
        bundled = self._kco_root / "runtime" / "node" / ("node.exe" if os.name == "nt" else "node")
        if bundled.is_file():
            return bundled
        system_node = shutil.which("node")
        if system_node:
            return Path(system_node)
        raise FileNotFoundError(f"Node.js executable not found: {bundled}")

    def _resolve_electron_exe(self) -> Path:
        browser_nm = self._kco_root / "tools" / "browser" / "node_modules"
        candidates = (
            browser_nm / "electron" / "dist" / "electron.exe",
            browser_nm / "electron" / "dist" / "electron",
            browser_nm / ".bin" / "electron",
        )
        for candidate in candidates:
            if candidate.is_file():
                return candidate
        raise FileNotFoundError(f"KCO Electron executable not found under {browser_nm}")

    def start(self, *, ready_timeout_seconds: float | None = None) -> KcoSandboxInstance:
        if self.info is not None:
            return self

        timeout = (
            self._ready_timeout_seconds
            if ready_timeout_seconds is None
            else float(ready_timeout_seconds)
        )

        if not self._kco_root.is_dir():
            raise FileNotFoundError(f"KCO root directory not found: {self._kco_root}")

        game_dir = self._kco_root / "game"
        tsx_cli = game_dir / "node_modules" / "tsx" / "dist" / "cli.mjs"
        backend_entry = self._sandbox_root / "backend" / "entry.ts"
        shell_dir = self._sandbox_root / "shell"
        shell_entry = shell_dir / "main.cjs"

        if not tsx_cli.is_file():
            raise FileNotFoundError(f"Missing KCO tsx CLI: {tsx_cli}")
        if not backend_entry.is_file():
            raise FileNotFoundError(f"Missing sandbox backend entry: {backend_entry}")
        if not shell_entry.is_file():
            raise FileNotFoundError(f"Missing sandbox Electron shell entry: {shell_entry}")

        node_exe = self._resolve_node_exe()
        electron_exe = self._resolve_electron_exe()

        if self._work_dir is None:
            self._work_dir = Path(tempfile.mkdtemp(prefix="kco-sandbox-")).resolve()
        if _is_path_inside(self._work_dir, self._kco_root):
            raise ValueError(
                f"Refusing to place work_dir inside kco_root (zero-write guarantee): {self._work_dir}"
            )

        work_dir = self._work_dir
        work_dir.mkdir(parents=True, exist_ok=True)
        mod_pack_dir = work_dir / "mod-packs"
        profile_dir = work_dir / "browser-profile"
        mod_pack_dir.mkdir(exist_ok=True)
        profile_dir.mkdir(exist_ok=True)

        shutter_file = work_dir / "shutter-settings.json"
        if not shutter_file.exists():
            shutter_file.write_text('{"shutterEnabled":false}', encoding="utf-8")
        mods_file = work_dir / "gameplay-mods.json"
        if not mods_file.exists():
            mods_file.write_text(json.dumps(_DEFAULT_VANILLA_MODS, indent=2), encoding="utf-8")

        db_path = work_dir / "save.sqlite"
        seed = self._resolve_seed_db()
        if seed is not None and (self._seed_db_path is not None or not db_path.exists()):
            if seed.resolve() != db_path.resolve():
                for suffix in ("-wal", "-shm"):
                    sidecar = Path(f"{db_path}{suffix}")
                    if sidecar.exists():
                        sidecar.unlink()
                shutil.copy2(seed, db_path)

        game_port = (
            self._requested_game_port
            if self._requested_game_port is not None
            else _find_free_port()
        )
        kcps_port = (
            self._requested_kcps_port
            if self._requested_kcps_port is not None
            else _find_free_port(exclude=game_port)
        )
        if game_port == kcps_port:
            raise ValueError(f"game_port and kcps_port must be different ({game_port})")

        chs_flag = "1" if self._chs_enabled else "0"
        headless_flag = "1" if self._headless else "0"
        offscreen_flag = "1" if self._offscreen else "0"

        server_env = dict(os.environ)
        server_env.update(
            {
                "KCO_ROOT": str(self._kco_root),
                "HOST": "127.0.0.1",
                "PORT": str(game_port),
                "SANDBOX_WORK_DIR": str(work_dir),
                "KANCOLLE_DB_PATH": str(db_path),
                "KANCOLLE_UNKNOWN_LOG": str(work_dir / "unknown-api.jsonl"),
                "KANCOLLE_SYNTHETIC_EVENTS": "1",
                "KANCOLLE_TEST_MUTE": "1",
                "KANCOLLE_GAMEPLAY_MOD_FILE": str(mods_file),
                "KANCOLLE_MOD_PACK_ROOT": str(mod_pack_dir),
                "KANCOLLE_SHUTTER_SETTINGS_PATH": str(shutter_file),
                "SANDBOX_CHS": chs_flag,
            }
        )

        popen_extra: dict[str, Any] = {}
        if os.name == "nt":
            popen_extra["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        else:
            popen_extra["start_new_session"] = True

        server_log = work_dir / "server.log"
        with server_log.open("wb") as srv_fp:
            self._server_proc = subprocess.Popen(
                [str(node_exe), "node_modules/tsx/dist/cli.mjs", str(backend_entry)],
                cwd=str(game_dir),
                env=server_env,
                stdout=srv_fp,
                stderr=subprocess.STDOUT,
                **popen_extra,
            )

        deadline = time.monotonic() + timeout
        server_ready = False
        while time.monotonic() < deadline:
            if self._server_proc.poll() is not None:
                break
            for probe_path in ("/__sandbox/contract", "/__sandbox/kcps/status"):
                try:
                    resp = httpx.get(
                        f"http://127.0.0.1:{game_port}{probe_path}",
                        timeout=1.5,
                    )
                    if resp.status_code == 200:
                        server_ready = True
                        break
                except httpx.HTTPError:
                    pass
            if server_ready:
                break
            time.sleep(0.25)

        if not server_ready:
            log_tail = (
                server_log.read_text(encoding="utf-8", errors="replace")[-1200:]
                if server_log.exists()
                else ""
            )
            self.stop()
            raise RuntimeError(
                f"kco-sandbox backend failed to start on port {game_port}:\n{log_tail}"
            )

        browser_env = dict(os.environ)
        browser_env.update(
            {
                "KC_GAME_URL": f"http://127.0.0.1:{game_port}/",
                "KC_KCPS_PORT": str(kcps_port),
                "KC_KCPS_TOKEN": self._token,
                "KC_BROWSER_PROFILE": str(profile_dir),
                "SANDBOX_WORK_DIR": str(work_dir),
                "KC_HEADLESS": headless_flag,
                "KC_OFFSCREEN": offscreen_flag,
                "KC_MUTE": "1",
                "KC_CHS": chs_flag,
            }
        )

        browser_popen_extra: dict[str, Any] = {}
        if os.name != "nt":
            browser_popen_extra["start_new_session"] = True

        browser_log = work_dir / "browser.log"
        with browser_log.open("wb") as brw_fp:
            self._browser_proc = subprocess.Popen(
                [str(electron_exe), str(shell_entry)],
                cwd=str(shell_dir),
                env=browser_env,
                stdout=brw_fp,
                stderr=subprocess.STDOUT,
                **browser_popen_extra,
            )

        bridge_ready = False
        while time.monotonic() < deadline:
            if self._browser_proc.poll() is not None:
                break
            try:
                resp = httpx.get(
                    f"http://127.0.0.1:{kcps_port}/__sandbox/status",
                    timeout=1.5,
                )
                if resp.status_code == 200:
                    st = resp.json()
                    rect = st.get("stageRect") or {}
                    if _is_backend_status_ok(st) and int(rect.get("width", 0)) >= 300:
                        bridge_ready = True
                        break
            except Exception:
                pass
            time.sleep(0.3)

        if not bridge_ready:
            log_tail = (
                browser_log.read_text(encoding="utf-8", errors="replace")[-1200:]
                if browser_log.exists()
                else ""
            )
            self.stop()
            raise RuntimeError(
                f"kco-sandbox Electron shell failed readiness on port {kcps_port}:\n{log_tail}"
            )

        self.info = SandboxInstanceInfo(
            kco_root=self._kco_root,
            sandbox_root=self._sandbox_root,
            work_dir=work_dir,
            db_path=db_path,
            game_port=game_port,
            kcps_port=kcps_port,
            token=self._token,
            chs_enabled=self._chs_enabled,
            headless=self._headless,
            offscreen=self._offscreen,
        )
        self._controller = KcoSandboxController(
            self.info.kcps_url,
            token=self._token,
            timeout=self._http_timeout_seconds,
        )
        return self

    def stop(self) -> None:
        if self._controller is not None:
            try:
                self._controller.close()
            finally:
                self._controller = None

        _kill_process_tree(self._browser_proc)
        _kill_process_tree(self._server_proc)
        self._browser_proc = None
        self._server_proc = None
        self.info = None

        if self._owns_work_dir and not self._keep_work_dir and self._work_dir is not None:
            shutil.rmtree(self._work_dir, ignore_errors=True)
            self._work_dir = None

    def __enter__(self) -> KcoSandboxInstance:
        return self.start()

    def __exit__(self, *_: object) -> None:
        self.stop()


__all__ = [
    "DEFAULT_KCO_ROOT",
    "DEFAULT_SANDBOX_ROOT",
    "KcoSandboxController",
    "KcoSandboxInstance",
    "SandboxApiError",
    "SandboxInstanceInfo",
]
