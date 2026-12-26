"""Python client for the standalone ``deepepisteme-kernel`` Rust CLI.

The package has no third-party dependencies. It locates the kernel binary,
runs its deterministic subcommands, and returns plain Python dataclasses and
JSON-compatible dictionaries.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator, Sequence

__all__ = [
    "CheckResult",
    "DeepEpistemeKernel",
    "EncodingCheckResult",
    "KernelError",
    "KernelNotFoundError",
    "canonical_hash",
    "canonical_project",
    "check",
    "encoding_check",
    "find_kernel_binary",
    "version",
]

_KERNEL_COMMAND = "deepepisteme-kernel"
_EXECUTABLE_NAME = _KERNEL_COMMAND + (".exe" if os.name == "nt" else "")


class KernelError(RuntimeError):
    """Raised when the kernel binary cannot run or reports a failure."""

    def __init__(
        self,
        message: str,
        *,
        returncode: int | None = None,
        stderr: str = "",
    ) -> None:
        super().__init__(message)
        self.returncode = returncode
        self.stderr = stderr


class KernelNotFoundError(KernelError):
    """Raised when no executable ``deepepisteme-kernel`` binary is found."""


def _is_executable(path: Path) -> bool:
    try:
        return path.is_file() and os.access(path, os.X_OK)
    except OSError:
        return False


def _resolve_configured_binary(value: str | Path, source: str) -> Path:
    raw = Path(value).expanduser()
    if _is_executable(raw):
        return raw.resolve()
    found = shutil.which(str(value))
    if found:
        return Path(found).resolve()
    raise KernelNotFoundError(
        f"{source} does not point to an executable {_KERNEL_COMMAND}: {value}"
    )


def _search_starts() -> list[Path]:
    starts: list[Path] = []
    candidates = [Path.cwd(), Path(__file__).resolve().parent]
    for candidate in candidates:
        try:
            resolved = candidate.resolve()
        except OSError:
            resolved = candidate
        if resolved not in starts:
            starts.append(resolved)
    return starts


def find_kernel_binary(explicit_path: str | Path | None = None) -> Path:
    """Locate the ``deepepisteme-kernel`` executable.

    Resolution order:

    1. ``explicit_path`` when provided.
    2. The ``DEEPEPISTEME_KERNEL_BIN`` environment variable.
    3. ``target/release/deepepisteme-kernel`` or
       ``target/debug/deepepisteme-kernel`` in an ancestor of the current
       working directory or the package directory.
    4. ``deepepisteme-kernel`` on ``PATH``.

    Raises:
        KernelNotFoundError: If no executable can be found.
    """

    if explicit_path is not None:
        return _resolve_configured_binary(explicit_path, "explicit kernel path")

    env_value = os.environ.get("DEEPEPISTEME_KERNEL_BIN", "").strip()
    if env_value:
        return _resolve_configured_binary(env_value, "DEEPEPISTEME_KERNEL_BIN")

    seen: set[Path] = set()
    for start in _search_starts():
        for ancestor in (start, *start.parents):
            if ancestor in seen:
                continue
            seen.add(ancestor)
            for profile in ("release", "debug"):
                candidate = ancestor / "target" / profile / _EXECUTABLE_NAME
                if _is_executable(candidate):
                    return candidate.resolve()

    found = shutil.which(_KERNEL_COMMAND)
    if found:
        return Path(found).resolve()

    raise KernelNotFoundError(
        f"could not find {_KERNEL_COMMAND}; build it with "
        "`cargo build --release -p deepepisteme-cli`, set "
        "DEEPEPISTEME_KERNEL_BIN, or pass an explicit binary path"
    )


@dataclass(frozen=True)
class CheckResult:
    """Outcome of ``deepepisteme-kernel check --json``."""

    ok: bool
    exit_code: int
    findings: list[dict[str, Any]]
    raw_output: str

    @property
    def errors(self) -> list[dict[str, Any]]:
        return [item for item in self.findings if item.get("severity") == "error"]

    @property
    def warnings(self) -> list[dict[str, Any]]:
        return [item for item in self.findings if item.get("severity") == "warning"]

    @property
    def error_count(self) -> int:
        return len(self.errors)

    @property
    def warning_count(self) -> int:
        return len(self.warnings)


@dataclass(frozen=True)
class EncodingCheckResult:
    """Outcome of ``deepepisteme-kernel encoding-check --json``."""

    ok: bool
    exit_code: int
    findings: list[dict[str, Any]]
    raw_output: str

    @property
    def details(self) -> list[str]:
        return [str(item.get("detail", "")) for item in self.findings]


def _command_error(command: str, proc: subprocess.CompletedProcess[str]) -> KernelError:
    message = (
        proc.stderr.strip()
        or proc.stdout.strip()
        or f"{_KERNEL_COMMAND} {command} exited with code {proc.returncode}"
    )
    return KernelError(message, returncode=proc.returncode, stderr=proc.stderr)


def _normalize_csv(flag: str, value: str | Sequence[str]) -> str:
    if isinstance(value, str):
        parts = [part.strip() for part in value.split(",") if part.strip()]
    else:
        parts = [str(part).strip() for part in value if str(part).strip()]
    if not parts:
        raise KernelError(f"flag {flag} needs at least one value")
    return ",".join(parts)


def _parse_json_list(command: str, stdout: str) -> list[dict[str, Any]]:
    try:
        parsed = json.loads(stdout or "[]")
    except json.JSONDecodeError as exc:
        raise KernelError(
            f"{_KERNEL_COMMAND} {command} returned invalid JSON: {exc}"
        ) from exc
    if not isinstance(parsed, list):
        raise KernelError(
            f"{_KERNEL_COMMAND} {command} returned JSON {type(parsed).__name__}, expected a list"
        )
    findings: list[dict[str, Any]] = []
    for item in parsed:
        if not isinstance(item, dict):
            raise KernelError(
                f"{_KERNEL_COMMAND} {command} returned a non-object finding"
            )
        findings.append(dict(item))
    return findings


@contextmanager
def _materialize_json(data: Any) -> Iterator[Path]:
    if isinstance(data, Path):
        yield data
        return
    if isinstance(data, os.PathLike):
        yield Path(data)
        return
    if isinstance(data, str):
        candidate = Path(data)
        try:
            is_file = candidate.is_file()
        except OSError:
            is_file = False
        if is_file:
            yield candidate
            return
        text = data
    else:
        try:
            text = json.dumps(data, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise KernelError(f"data is not JSON serializable: {exc}") from exc

    with tempfile.TemporaryDirectory(prefix="deepepisteme-") as tmp:
        path = Path(tmp) / "input.json"
        try:
            path.write_text(text, encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            raise KernelError(f"cannot prepare JSON input: {exc}") from exc
        yield path


@contextmanager
def _materialize_text(text: str) -> Iterator[Path]:
    if not isinstance(text, str):
        raise TypeError("text must be a str")
    with tempfile.TemporaryDirectory(prefix="deepepisteme-encoding-") as tmp:
        path = Path(tmp) / "input.yaml"
        try:
            path.write_text(text, encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            raise KernelError(f"cannot prepare text input: {exc}") from exc
        yield path


class DeepEpistemeKernel:
    """Thin wrapper around the standalone ``deepepisteme-kernel`` binary."""

    def __init__(self, binary: str | Path | None = None) -> None:
        self.binary = find_kernel_binary(binary)

    def _exec(self, args: Sequence[str]) -> subprocess.CompletedProcess[str]:
        try:
            return subprocess.run(
                [str(self.binary), *args],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
        except OSError as exc:
            raise KernelError(f"failed to execute {self.binary}: {exc}") from exc

    def version(self) -> str:
        """Return the kernel version line, for example ``deepepisteme-kernel 2.3.0``."""

        proc = self._exec(["version"])
        if proc.returncode != 0:
            raise _command_error("version", proc)
        return proc.stdout.strip()

    def check(
        self,
        data_dir: str | Path,
        *,
        cutoff: str | None = None,
        floor: str | None = None,
        langs: str | Sequence[str] | None = None,
        locales: str | Sequence[str] | None = None,
    ) -> CheckResult:
        """Run kernel rules over a data directory.

        Exit code ``0`` means the check passed, ``1`` means error findings
        were reported. Usage and IO failures raise :class:`KernelError`.
        """

        args: list[str] = ["check", str(data_dir), "--json"]
        if cutoff is not None:
            args.extend(["--cutoff", str(cutoff)])
        if floor is not None:
            args.extend(["--floor", str(floor)])
        if langs is not None:
            args.extend(["--lang", _normalize_csv("--lang", langs)])
        if locales is not None:
            args.extend(["--locales", _normalize_csv("--locales", locales)])

        proc = self._exec(args)
        if proc.returncode not in (0, 1):
            raise _command_error("check", proc)
        findings = _parse_json_list("check", proc.stdout)
        return CheckResult(
            ok=proc.returncode == 0,
            exit_code=proc.returncode,
            findings=findings,
            raw_output=proc.stdout,
        )

    def _canonical(
        self,
        command: str,
        data: Any,
        drops: Sequence[str] | str | None,
    ) -> str:
        if drops is None:
            drop_list: list[str] = []
        elif isinstance(drops, str):
            drop_list = [drops]
        else:
            drop_list = [str(drop) for drop in drops]

        with _materialize_json(data) as path:
            args: list[str] = [command, str(path)]
            for drop in drop_list:
                args.extend(["--drop", drop])
            proc = self._exec(args)

        if proc.returncode != 0:
            raise _command_error(command, proc)
        return proc.stdout

    def canonical_hash(
        self,
        data: Any,
        *,
        drops: Sequence[str] | str | None = None,
    ) -> str:
        """Return the canonical SHA-256 hex digest of JSON data or a JSON file."""

        return self._canonical("canonical-hash", data, drops).strip()

    def canonical_project(
        self,
        data: Any,
        *,
        drops: Sequence[str] | str | None = None,
    ) -> str:
        """Return the canonical JSON projection of data or a JSON file."""

        return self._canonical("canonical-project", data, drops)

    def encoding_check(self, text: str) -> EncodingCheckResult:
        """Check text for double-encoded (mojibake) runs."""

        with _materialize_text(text) as path:
            proc = self._exec(["encoding-check", str(path), "--json"])
        if proc.returncode not in (0, 1):
            raise _command_error("encoding-check", proc)
        findings = _parse_json_list("encoding-check", proc.stdout)
        return EncodingCheckResult(
            ok=proc.returncode == 0,
            exit_code=proc.returncode,
            findings=findings,
            raw_output=proc.stdout,
        )


def version(binary: str | Path | None = None) -> str:
    """Module-level shortcut for :meth:`DeepEpistemeKernel.version`."""

    return DeepEpistemeKernel(binary).version()


def check(
    data_dir: str | Path,
    *,
    cutoff: str | None = None,
    floor: str | None = None,
    langs: str | Sequence[str] | None = None,
    locales: str | Sequence[str] | None = None,
    binary: str | Path | None = None,
) -> CheckResult:
    """Module-level shortcut for :meth:`DeepEpistemeKernel.check`."""

    return DeepEpistemeKernel(binary).check(
        data_dir,
        cutoff=cutoff,
        floor=floor,
        langs=langs,
        locales=locales,
    )


def canonical_hash(
    data: Any,
    *,
    drops: Sequence[str] | str | None = None,
    binary: str | Path | None = None,
) -> str:
    """Module-level shortcut for :meth:`DeepEpistemeKernel.canonical_hash`."""

    return DeepEpistemeKernel(binary).canonical_hash(data, drops=drops)


def canonical_project(
    data: Any,
    *,
    drops: Sequence[str] | str | None = None,
    binary: str | Path | None = None,
) -> str:
    """Module-level shortcut for :meth:`DeepEpistemeKernel.canonical_project`."""

    return DeepEpistemeKernel(binary).canonical_project(data, drops=drops)


def encoding_check(
    text: str,
    *,
    binary: str | Path | None = None,
) -> EncodingCheckResult:
    """Module-level shortcut for :meth:`DeepEpistemeKernel.encoding_check`."""

    return DeepEpistemeKernel(binary).encoding_check(text)
