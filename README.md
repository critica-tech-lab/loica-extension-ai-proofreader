# loica-extension-ai-proofreader

An **on-demand AI proofreader** for Loica. To the user it's just a spell/grammar
checker — no "AI" branding. Select a passage → **Improve** (in Loica's native
text-selection menu) → the fixes appear as **inline underlines**; click one to
apply.

**Improve** fixes errors and tightens wordy/redundant/weak phrasing, in place.
It rewrites text: on a benchmark of correct sentences it changed 42 to 51% of
them. An earlier grammar-only **Check** action was removed because it overlapped
LanguageTool, which underlines spelling and grammar as you type. The route
still accepts `mode: "fix"` for that minimal pass, but the editor no longer
offers it.

**Read-until-accepted** — the document only changes when you click a suggestion.

Pairs with `loica-extension-languagetool`: LanguageTool underlines errors
continuously (cheap, rule-based, automatic); this extension is the on-demand LLM
pass that also improves phrasing — the part LanguageTool can't do, and the real
lever for Spanish.

## How it works

1. **Trigger** — "Improve" in the selection menu runs on the selection (never on
   keystroke; the LLM is too slow/expensive for that).
2. **Pending state** — the selection collapses and the passage gets a pulsing
   highlight + a spinner chip for the whole request, so the user sees which
   paragraph is being worked on.
3. **Rewrite → diff** — the passage is sent to an LLM (Ollama) with an *in-place
   line-editor* prompt; the returned rewrite is **word-diffed** against the
   original (client-side, self-contained) to recover **discrete, phrase-level
   changes** with exact positions. Rewrite+diff is used because small local
   models rewrite reliably but are incomplete at emitting per-edit lists.
4. **Inline underlines** — each change is a violet underline; clicking shows a
   short type/reason (heuristic — zero extra LLM call) + the fix.
5. **Cache** — results are cached by exact selection text; re-checking is instant.

| File | Role |
|------|------|
| `index.ts` / `index.server.ts` | Registry entries (`export default`). |
| `routes.ts` | `export default` the `/api/proofread/:id` route, pointing straight at `proofread.ts` (no shim). |
| `proofread-plugin.ts` | Decorations, click-to-fix popover, pending UX, selection→diff, cache. |
| `proofread.ts` | Route `action`: auth + POST to Ollama, returns `{ improved, model }`. |

### How it plugs into loica (zero core edits)

Uses only generic extension seams — core names no extension:

- **Discovery** — `export default` in `index.ts` / `index.server.ts` / `routes.ts`;
  the host globs `app/extensions/<name>/*` and registers it. *(seam: PR #89)*
- **`editorPlugins`** — renders the underlines + popover in the editor. *(PR #89)*
- **`selectionMenuItems`** — the "Improve" action in the native selection bubble. *(PR #90)*

## Config (env, on the loica server)

| Var | Default | Meaning |
|-----|---------|---------|
| `OLLAMA_URL` | `http://localhost:11434` | Ollama base URL |
| `OLLAMA_PROOFREAD_MODEL` | `gemma4:12b` | model tag for every mode |
| `OLLAMA_IMPROVE_MODEL` | same as above | overrides the model for Improve |
| `OLLAMA_KEEP_ALIVE` | `30m` | how long Ollama keeps the model resident |
| `OLLAMA_TIMEOUT_MS` | `120000` | give up on a request after this long (Ollama queues with no timeout) |
| `OLLAMA_MAX_CONCURRENT` | `2` | Loica requests sent to Ollama at once |
| `OLLAMA_MAX_QUEUE` | `4` | Loica requests allowed to wait; more fail at once with 503 "AI server is busy" |

Quotes: the route restores straight quotes when the original had none. Gemma
rewrites `It's` as `It’s`, which the client diff would underline as a fix.

`gemma4:12b` is the default (requests send `think: false`; with thinking on it
takes minutes per paragraph): fixes real errors and tightens phrasing, ~1–3.5s
per paragraph warm on an M4 (4 Spanish samples, 2026-12-20; `gemma3:12b` took
4–6s with similar fidelity). `qwen2.5:7b` is faster but paraphrases more.
Language is auto-detected per request.

### Efficiency

- **`num_ctx` is sized to the selection** per request (2048–8192) instead of
  leaving gemma3's 128K default — a small selection gets a small KV cache (less
  VRAM, faster); big ones still fit without truncation.
- **`keep_alive`** keeps the model loaded so an on-demand check after a pause
  doesn't pay a cold reload (the biggest per-request latency win).
- Server-side Ollama tuning on limited hardware: `OLLAMA_FLASH_ATTENTION=1`,
  `OLLAMA_KV_CACHE_TYPE=q8_0`.

## Outcome counters

The editor counts how suggestions are used, to show whether they are worth their
noise: `check_improve` (a run started; `check_fix` is only counted for the
API's `fix` mode, which the editor no longer offers), `suggested` (underlines
produced), `clean` (a run found nothing), `accepted`, `dismissed` and `error`.
Only counts per day and language (`en`, `es`, `other`) are stored in `pr_stats`;
there is no text and no user id. Anonymous share-link viewers are not counted.
Share of suggestions that were applied, by language:

```sql
SELECT lang,
       SUM(CASE WHEN event = 'accepted'  THEN count END) * 1.0 /
       SUM(CASE WHEN event = 'suggested' THEN count END) AS acceptance
FROM pr_stats GROUP BY lang;
```

## Access control

`POST /api/proofread/:id` fronts an Ollama instance that has **no authentication
of its own**, so this route is the only thing between a caller and your GPU. It
grants access to exactly three cases:

1. A session user who is a member of the document's workspace (or a site admin).
2. A session user the document, or a folder above it, is shared with.
3. A caller who **presents a valid share token for that same document** — the
   `shareToken` body field, resolved through `getDocumentByToken`, which also
   enforces `share_expires_at`. Password-protected shares additionally require
   the `__share_pwd_<token>` cookie that `routes/s.$token.tsx` sets.

Everything else gets a `404`. On top of that, `language` is matched against an
allowlist (it is interpolated into the *system* prompt, so a free-form value
would let a caller rewrite the model's instructions), and each credential gets
20 checks per 5 minutes.

> **If you run a fork of this from before this was fixed, update.** The earlier
> `authorizeDoc` treated "the document has a share token" as "no auth needed"
> without the caller ever proving they held it — knowing a document id was
> enough to reach the LLM anonymously with an arbitrary prompt, and expired or
> password-protected links kept working.

**The rate limiter is in-memory, so it counts per process.** On a single-process
deployment (pm2 `fork` mode, a lone container) the limit holds exactly. Run N
instances — pm2 `cluster` mode, a replicated container, several machines behind
a load balancer — and each keeps its own counter, so the effective limit becomes
20 × N per credential. This is deliberate: the alternative is a shared store,
and nothing else in this extension touches the host database, which is what
keeps loica core agnostic of it. If you scale out and the limit matters, move
the counter to a store both processes can see before you do.

## Isolating the LLM from other Ollama clients

Ollama serves `OLLAMA_NUM_PARALLEL` requests at once (2 by default) and holds
the rest in a queue with no timeout. If other apps share the instance, one
runaway generation can hold a slot indefinitely: a stuck 35,000-token
completion once left every Loica check spinning. `OLLAMA_TIMEOUT_MS` and the
gate above make Loica fail fast, but only a dedicated instance keeps other
clients out of its slots.

Run a second Ollama on its own port, sharing the model files:

```bash
OLLAMA_HOST=127.0.0.1:11435 \
OLLAMA_NUM_PARALLEL=2 \
OLLAMA_MAX_QUEUE=8 \
OLLAMA_KEEP_ALIVE=30m \
OLLAMA_FLASH_ATTENTION=1 \
ollama serve
```

and point Loica at it: `OLLAMA_URL=http://127.0.0.1:11435`. Both instances
draw on the same GPU memory, so a model resident in each counts twice. On
macOS wrap the command in a launchd agent; on Linux, a systemd unit.

## Topology — running the LLM on a separate host

The LLM is heavy but on-demand, so run it on a **GPU host** (e.g. an M4 Mac),
separate from the loica server. `assertSafeUrl` refuses to send text over
plaintext to the open internet: it allows **https anywhere**, and **http only**
for loopback (`localhost`) or the Tailscale CGNAT range (`100.64.0.0/10`,
WireGuard-encrypted).

Three ways to connect a loica server to a remote Ollama:

| Method | loica `OLLAMA_URL` |
|--------|--------------------|
| Same Tailscale tailnet | `http://100.x.y.z:11434` (the LLM host's Tailscale IP) |
| **Reverse SSH tunnel** (LLM host behind NAT, server not on Tailscale) | `http://localhost:11434` |
| Public HTTPS (e.g. Cloudflare Tunnel + Access) | `https://ollama.example.com` |

### Reverse SSH tunnel (recommended when the loica server isn't on the LLM's network)

The LLM host initiates an outbound SSH tunnel that publishes Ollama on the loica
server's own `localhost:11434`. Ollama stays bound to the LLM host's localhost —
nothing is exposed; SSH provides the encryption.

On the **LLM host** (persistent via `launchd` on macOS / `systemd` on Linux, with
`autossh` to auto-reconnect):

```bash
autossh -M 0 -N \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes \
  -R 127.0.0.1:11434:127.0.0.1:11434 user@loica-server
```

- `-R 127.0.0.1:11434:...` → the server listens on **its** localhost:11434 and
  forwards to the LLM host's Ollama. Binding to `127.0.0.1` keeps it reachable
  only by processes on the server (i.e. loica).
- Needs a passwordless SSH key from the LLM host to the server.
- **Host must not sleep** and should **auto-login** (so the launchd agent starts
  after a reboot); otherwise the tunnel won't come back up unattended.

Verify from the loica server: `curl http://localhost:11434/api/tags`.

## Install

Requires a loica build with the generic seams (auto-discovery, `editorPlugins`,
`selectionMenuItems`) and `getUserDocAccess` from `~/lib/doc-access.server`
(loica #136 or later). No loica core edits.

Installed as a git submodule, so the extension lives physically under `app/` and
its `routes.ts` points straight at `proofread.ts` — no symlink, no route shim:

```bash
cd /path/to/loica
git submodule add git@github.com:critica-tech-lab/loica-extension-ai-proofreader.git \
  app/extensions/ai-proofreader
bun run build && restart
# then enable "ai-proofreader" in the Extensions admin panel, with OLLAMA_URL set.
```

Anyone cloning loica afterward gets it with `git submodule update --init
app/extensions/ai-proofreader`. The pinned commit is tracked in loica, so the
installed version travels with the repo.

> Earlier installs symlinked this repo into `app/extensions/` and copied a shim
> into `app/routes/`, kept out of git via `.git/info/exclude`. That worked but
> left no versioned record of what was installed, and the out-of-root symlink
> broke React Router's server/client split unless the shim was present. The
> submodule layout removes both problems.
