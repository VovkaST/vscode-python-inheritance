# Python Inheritance Visualizer 🐍✨

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Visualize Python class inheritance and method overrides right in your editor's gutter. A powerful PyCharm-like feature for VS Code and Cursor.

![Demo](./resources/demo.png)

## Main Features

- **Gutter Icons** — Instant visual cues (↑, ↓, ↕) in the gutter to see if a method is an override or has implementations in subclasses.
- **CodeLens Links** — Clickable links above methods/variables for quick navigation to parents or children.
- **Smart Hops** — Support for re-exports and deep resolution through `__init__.py` (Standard & Third-party libraries support).
- **Class Variables Support** — Visualize overrides for class fields and constants.
- **High Performance** — Custom graph-based indexing engine that works in the background and respects your CPU/RAM.
- **Configurable** — Choose what to visualize and when to index.

## Customization

Configure indexing and inheritance visibility in the extension settings.

- **Semantic resolution** (`pythonInheritance.semanticResolution`) — `onOpen` (default) builds a local workspace graph first, then asks a compatible language provider, if available, about unresolved relationships in visible Python files and reachable ancestors. `background` requests resolution throughout the workspace and can take considerably longer.
- **Analyze External Libraries** — Enable/disable deep analysis of system and third-party packages.
- **Visualize Variables/Methods** — Separately toggle visibility for class fields and methods.
- **Indexing Strategy** —
    - `onType` — Real-time updates as you type (with a smart 1.5s delay).
    - `onSave` — Update index only when you save a file.
    - `manual` — For maximum control, update only via command or on file open.
- **Index on Startup** — Background scan of the whole workspace on extension start.
- **Index exclusions** (`pythonInheritance.exclude`) uses a per-workspace-folder glob-to-boolean map to exclude paths from the background workspace scan. By default, `.git`, `node_modules`, `.venv`, `venv`, `.tox`, `.nox`, and `__pycache__` are excluded at any depth. Set a default pattern such as `"**/.venv/**": false` to include it, or add patterns set to `true`. VS Code's `files.exclude` and boolean `search.exclude` settings also apply and can still exclude a pattern that is enabled here. Add paths listed only in `.gitignore` to these settings as needed.

When external library analysis is disabled, targets outside the workspace and targets inside the excluded standard Python environment directories are hidden.

## How it works
Gutter icons and CodeLens include indirect overrides. Go to Sub navigates to a direct subclass. Each workspace has its own saved index, which is updated for changed files.

The extension parses workspace files locally and builds an inheritance graph using unambiguous declarations and imports. It calculates relations in memory without sending per-method requests to the language server. Without a compatible language provider, the local graph remains available, but some external, dynamic or ambiguous inheritance relationships may be missing.

---

## Example

### `base.py`
```python
class BaseService:
    def process(self):  # [↓ overridden in 1 subclasses]
        print("Base processing")
```

### `service.py`
```python
from base import BaseService

class PaymentService(BaseService):
    def process(self):  # [↑ overrides BaseService.process]
        print("Payment processing")
        super().process()
```

In the editor, you will see clickable links and gutter icons:
- In `base.py`: `↓ overridden in 1 subclasses`
- In `service.py`: `↑ overrides BaseService.process (base.py)`

## Installation

1. Download the `.vsix` file from [Releases](https://github.com/KorotkoVladimir/vscode-inheritance/releases).
2. In VS Code, run: `Extensions: Install from VSIX...`.
3. Open any Python project and wait for the initial indexing (see notification/Output Channel).

## Requirements
- **Python** extension (ms-python.python)
- An optional Python language provider, such as Pylance in VS Code, can resolve additional relationships.

## License
MIT. See [LICENSE](LICENSE) for details.

---
Built with love for Python developers. ❤️

### Index updates and tests

In `onSave` and `onType` modes, Python file changes in the workspace are coalesced and indexed in the background, including file creation and deletion. The same folder-specific exclusions apply to the initial scan and watched changes. Dirty editors are deferred until saved or closed. In `onType` mode, edits are displayed after a short debounce using a temporary in-memory preview. Only saved content is persisted. `manual` mode updates through reindexing or opening a file.

Run the automated Node tests with `yarn test`.
