# optsidian

`optsidian` connects LLM tools to your Obsidian vault.

It is not a second Obsidian UI. It is a small CLI and MCP bridge that lets
agents resolve your vault, search notes, read bounded file slices, edit files,
apply patches, and delegate native Obsidian or plugin commands when Obsidian is
already the right tool.

This README is intentionally short. After installation, Codex and Claude can
discover exact command syntax through MCP routing and `optsidian --help`.

## Install

**Requirements:** Windows, macOS, or Linux; Node.js 24.15.0+ with npm; and a working
`obsidian` CLI on `PATH`. Updating also needs the GitHub CLI (`gh`), which verifies
that a release was built by this repository.

```bash
curl -fLO https://github.com/kangig94/optsidian/releases/latest/download/optsidian.tgz
npm install -g ./optsidian.tgz
optsidian-mcp register
```

In Windows PowerShell 5.1, type `curl.exe` instead of `curl`.

npm puts `optsidian` and `optsidian-mcp` on `PATH`. `register` adds the MCP server to
the Claude and Codex CLIs it finds. To verify the download, run this before `npm install`:

```bash
curl -fLO https://github.com/kangig94/optsidian/releases/latest/download/attestation.json
gh attestation verify optsidian.tgz --repo kangig94/optsidian --signer-workflow kangig94/optsidian/.github/workflows/release.yml --bundle attestation.json
```

The package has no dependencies. For Korean search, turn on the Kiwi analyzer; it is
downloaded on first use:

```bash
optsidian config set search.extraLangs=ko
```

Pin MCP to one vault if you do not want it to follow the active Obsidian GUI vault:

```bash
optsidian-mcp register --vault-path /path/to/vault
```

Update, or repair by installing again:

```bash
optsidian update
```

Uninstall:

```bash
optsidian-mcp unregister
npm uninstall -g optsidian
```

Caches and downloaded models stay in `~/.cache/optsidian`, and settings in `~/.config/optsidian`,
until you delete those folders.

Versions before 0.3.0 cannot update to this package. Delete `optsidian` and `optsidian-mcp`
from `~/.local/bin`, then install as above.

## Try It Now

Restart Codex or Claude after installing, then ask the model to use optsidian:

```text
Search my Obsidian vault for notes about the Q3 plan and summarize the decisions.
```

For a quick local smoke test:

```bash
optsidian --help
optsidian search "project notes"
```

## Vault Selection

By default, optsidian asks the native Obsidian CLI which vault is active. This is
convenient when the GUI is open.

Set a fixed vault when Obsidian may be closed, automation should not depend on
the GUI state, or MCP must always use the same vault:

```bash
export OPTSIDIAN_VAULT_PATH=/path/to/vault
```

For a non-standard Obsidian binary:

```bash
export OPTSIDIAN_OBSIDIAN_BIN=/path/to/obsidian
```

On Windows this must be a program, not a `.cmd` or `.bat` wrapper.

## MCP

`optsidian-mcp` runs a local MCP server over stdio. `optsidian-mcp register`
adds it to the Codex and Claude CLIs.

Manual client config:

```json
{
  "mcpServers": {
    "optsidian": {
      "command": "optsidian-mcp"
    }
  }
}
```

Pinned-vault config:

```json
{
  "mcpServers": {
    "optsidian": {
      "command": "optsidian-mcp",
      "env": {
        "OPTSIDIAN_VAULT_PATH": "/path/to/vault"
      }
    }
  }
}
```

Claude Code stores MCP servers per config directory. If you use multiple Claude
config dirs, register each one:

```bash
CLAUDE_CONFIG_DIR=$HOME/.claude-work optsidian-mcp register
```

Add `--vault-path /path/to/vault` if that config should be pinned to one vault.

## Search And Cache

Search is served by a local daemon. It stores search indexes outside the vault
under `$XDG_CACHE_HOME/optsidian` or `~/.cache/optsidian`.

The cache is private (`0700` directories, `0600` files), stores the full index
data needed for search quality, and does not persist search query history.
Repeated query analysis is cached only in memory.

Unused search stores can be pruned:

```bash
optsidian index prune --dry-run
optsidian index prune unused-days=30
```

Pruning is based on when a vault cache was last used, not when the vault content
last changed. Read-only vaults that are searched regularly are kept.

Regex grep/edit uses a pinned RE2 wasm runtime. The wasm package is downloaded
on demand without credentials, verified by embedded hashes, and cached under the
optsidian cache root.

## Vector Search (Off By Default)

`retrieval=vector`, `retrieval=hybrid`, and `similarity` are off. They need the
coral-needle vector engine, which is not publicly available, and nothing for them is
installed or downloaded. To try them with your own copy of the engine:

```bash
npm install -g onnxruntime-node@1.26.0 @huggingface/tokenizers
export OPTSIDIAN_CORAL_NEEDLE_BINDING=/path/to/coral-needle.node
export OPTSIDIAN_SEARCH_EMBEDDING_PROVIDER=local-onnx
```

The first use then downloads the embedding model, about 2 GB for the default `bge-m3`.

Embedding uses ONNX Runtime. On Linux, GPU acceleration requires the
CUDA 12.x runtime and cuDNN 9 built for CUDA 12. Install cuDNN from NVIDIA's
CUDA repository, not the default Ubuntu package set. For Ubuntu 24.04 x86_64:

```bash
wget https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb
sudo dpkg -i cuda-keyring_1.1-1_all.deb
sudo apt-get update
sudo apt-get install -y libcudnn9-cuda-12
sudo ldconfig
```

`libcudnn9-cuda-12` is the minimal runtime package that provides
`libcudnn.so.9`. If you also need headers or development symlinks, install
`libcudnn9-dev-cuda-12`. cuDNN 9 must be the cu12 build to match
`onnxruntime-node`'s CUDA execution provider. macOS uses the CoreML/Metal
execution provider and does not require cuDNN. Windows uses DirectML, which
needs no extra runtime.

`OPTSIDIAN_SEARCH_MODEL_DEVICE` controls dense model placement. The default
`auto` policy probes real free memory (Linux and Windows GPU VRAM via `nvidia-smi`, macOS
free system RAM for unified memory), uses GPU when the model fits with
headroom, and otherwise uses CPU; if an auto-selected GPU load fails, it falls
back to CPU-only dense search. Set `OPTSIDIAN_SEARCH_MODEL_DEVICE=cpu` to force CPU for
measurements or isolation. Set `OPTSIDIAN_SEARCH_MODEL_DEVICE=gpu` for strict
GPU mode, which Windows needs for a GPU not made by NVIDIA: if the provider or GPU memory is unavailable, optsidian errors
instead of silently using CPU.

Dense query and document encodes share a daemon-global GPU owner. Queries pass
through a shared-session turnstile and are admitted before the next bulk unit;
bulk document encode is batched by worker-owned token budget. CPU is fallback
only, not a concurrent overflow lane. `OPTSIDIAN_SEARCH_CUDA_DEVICE_ID` selects
the CUDA device on CUDA platforms, and `OPTSIDIAN_SEARCH_EMBEDDING_WORKERS > 1`
is accepted without changing that fallback-only policy. Local ONNX clamps
`OPTSIDIAN_SEARCH_EMBEDDING_WORKERS=1` to the required two slots (GPU + CPU
fallback); values above 2 create extra worker threads that current scheduler
dispatch does not target, so raising it does not increase bulk encode
throughput.

Scheduler state, batching, runtime device state, and `auto|cpu|gpu` routing do
not change the dense index identity. Batched GPU/CPU fallback builds publish the
same kind of content-addressed MVCC generation; there is no reindex or
projection/precision change for scheduler changes.

## Native Commands And Plugins

Optsidian delegates native Obsidian commands when Obsidian already handles them
well. It adds LLM-friendly wrappers only where bounded output, structured edits,
ranked search, or vault-constrained file mutation matter.

Marketplace plugin installs stay native. Custom URL/path plugin installs exist
for trusted plugins that are not available through the marketplace, but they
install JavaScript into Obsidian. Treat custom plugin sources as code execution.
Release probing and asset downloads do not send GitHub credentials by default;
private plugin releases require an explicit authenticated install.

## Human CLI Reference

Humans should not need the full command catalog in this README:

```bash
optsidian --help
optsidian <command> --help
```

For agents, the MCP routing tool is the source of truth.

## Troubleshooting

- MCP connects but vault tools fail: open Obsidian GUI or set
  `OPTSIDIAN_VAULT_PATH`.
- A separate Claude config dir does not see optsidian: register that
  `CLAUDE_CONFIG_DIR` explicitly.
- Permission errors under `~/.cache/optsidian`: optsidian may have been run with
  `sudo` before; fix ownership or remove that cache path.
- `optsidian update` cannot find `gh`: install the GitHub CLI, or install the
  release package again with npm.

## Development

```bash
npm install
npm run build
npm test
```

## Documentation

- [Usage guide](docs/usage.md)
- [Native-first policy](docs/native-first-policy.md)
- [Development notes](docs/development.md)
