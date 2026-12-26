# deepepisteme (Python)

Zero-dependency Python 3.10+ client for the standalone `deepepisteme-kernel`
Rust CLI. Use it to run deterministic DeepEpisteme checks, canonical
projections, SHA-256 hashes, and double-encoding detection from Python.

## Requirements

- Python 3.10 or newer
- The `deepepisteme-kernel` binary, built with
  `cargo build --release -p deepepisteme-cli`

## Installation

From this directory:

```bash
pip install -e bindings/python
```

Or run directly from the repository without installing:

```bash
PYTHONPATH=bindings/python python3 your_script.py
```

## Binary resolution

`find_kernel_binary()` uses the first executable it finds in this order:

1. An explicit path passed to `DeepEpistemeKernel(binary=...)` or
   `find_kernel_binary(path)`.
2. The `DEEPEPISTEME_KERNEL_BIN` environment variable.
3. `target/release/deepepisteme-kernel` or `target/debug/deepepisteme-kernel`
   in an ancestor of the current working directory or the package directory.
4. `deepepisteme-kernel` on `PATH`.

If nothing is found, `KernelNotFoundError` is raised. It subclasses
`KernelError`, which subclasses `RuntimeError`.

## Quick start

```python
from deepepisteme import DeepEpistemeKernel

kernel = DeepEpistemeKernel()

print(kernel.version())
# deepepisteme-kernel 2.3.0

digest = kernel.canonical_hash({"b": 1, "a": 2})
projected = kernel.canonical_project({"b": 1, "a": 2}, drops=["b"])
```

Key order does not affect the canonical hash. The projection is sorted
recursively, replaces `meta.generated` with the canonical timestamp, and
formats JSON the same way the kernel CLI does.

### Run checks on a data directory

```python
result = kernel.check("examples/ruritania/data", cutoff="2026-06-01")

if result.ok:
    print("clean", len(result.findings), "finding(s)")
else:
    for finding in result.errors:
        print(finding["rule"], finding["message"])
```

`check()` returns a `CheckResult` with:

- `ok`: `True` when the CLI exit code is `0`
- `exit_code`: `0` (pass) or `1` (error findings)
- `findings`: list of finding dictionaries from the CLI JSON output
- `raw_output`: raw JSON stdout
- `errors`, `warnings`, `error_count`, `warning_count` convenience properties

Arguments map to CLI flags:

- `cutoff`, `floor`: ISO dates (`YYYY-MM-DD`)
- `langs`, `locales`: sequence of codes or comma-separated string

Usage and IO errors (exit code `2`) raise `KernelError`.

### Check encoding

```python
result = kernel.encoding_check("Caf\u00e9 ferm\u00e9")
print(result.ok)  # True

mojibake = kernel.encoding_check("caf\u00c3\u00a9")
print(mojibake.ok)  # False
print(mojibake.details)  # details such as '"caf\u00c3\u00a9" (...) decodes to "caf\u00e9"'
```

`encoding_check()` returns an `EncodingCheckResult` with `ok`, `exit_code`,
`findings`, `raw_output`, and a `details` property.

### Canonical hashing from a file

`canonical_hash()` and `canonical_project()` accept a `dict`, `list`, JSON
string, or an existing path (`str` or `Path`):

```python
from pathlib import Path

digest = kernel.canonical_hash(Path("dataset.json"), drops=["meta.datasetKB"])
text = kernel.canonical_project("dataset.json")
```

Passing a non-existent `Path` or invalid JSON raises `KernelError`.

### Module-level shortcuts

Every operation is also available as a module function:

```python
import deepepisteme

deepepisteme.version()
deepepisteme.canonical_hash({"a": 1})
deepepisteme.canonical_project({"a": 1})
deepepisteme.check("examples/ruritania/data", cutoff="2026-06-01")
deepepisteme.encoding_check("plain ASCII text")
```

Each shortcut accepts an optional `binary=...` argument.

## Error handling

```python
from deepepisteme import KernelError, KernelNotFoundError

try:
    kernel.canonical_hash("{not json")
except KernelError as exc:
    print(exc.returncode, str(exc))
```

- `KernelNotFoundError`: no executable binary could be resolved
- `KernelError`: CLI usage/IO failure (exit code `2`) or execution failure

## Tests

```bash
cargo build --release -p deepepisteme-cli
PYTHONPATH=bindings/python python3 -m unittest discover -s bindings/python/tests -v
```
