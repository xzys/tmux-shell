# pi-tmux-shell

Tmux-backed shell session manager for pi.

Creates managed panes **above the current pi pane**, so long-running or stateful terminal programs can live in a stack above the active session. New panes default to **10 rows tall**.

Typical use cases:

- dev servers (`npm run dev`, `vite`, `go run ./cmd/api`)
- debuggers (`gdb ./bin/app`, `lldb ./bin/app`)
- REPLs (`python`, `node`, `psql`, `redis-cli`)
- log tails (`tail -f server.log`)

## Layout

Repeated `start` calls stack upward above pi. Each new pane is created at a default height of 10 rows:

```text
session-3
session-2
session-1
pi
```

## Tool

`tmux_shell`

Actions:

- `start`
- `list`
- `capture`
- `send`
- `keys`
- `run`
- `kill`
- `kill_all`

## Examples

Start a dev server:

```ts
tmux_shell({
  action: "start",
  sessionId: "api-dev",
  command: "npm run dev",
  cwd: "/path/to/api",
})
```

Start a debugger:

```ts
tmux_shell({
  action: "start",
  sessionId: "gdb-debug",
  command: "gdb ./bin/app",
  cwd: "/path/to/project",
})
```

Capture output:

```ts
tmux_shell({
  action: "capture",
  sessionId: "api-dev",
  lines: 120,
})
```

Send input:

```ts
tmux_shell({
  action: "send",
  sessionId: "gdb-debug",
  text: "run",
  submit: true,
})
```

Run a command in an interactive shell and wait for its prompt:

```ts
tmux_shell({
  action: "start",
  sessionId: "project-shell",
  command: "zsh",
  cwd: "/path/to/project",
})

tmux_shell({
  action: "run",
  sessionId: "project-shell",
  text: "npm test",
})
```

`start` captures and stores the complete rendered prompt line for recognized interactive shells, including any right-aligned status prompt. `run` polls until that exact prompt is the last non-empty pane line, then sends a UI notification and returns the captured output. Exact matching prevents echoed commands or ordinary output ending in `$`, `%`, `#`, or `>` from producing false completion notifications. Pass `prompt` explicitly for an unrecognized shell or custom prompt; if a command changes the rendered prompt itself, capture and use the new exact prompt line.

`timeout` (default 30s) bounds only the *inline* wait, never the command. If the prompt has not returned by then, `run` returns the capture so far and keeps watching the pane in the background; when the prompt reappears it sends pi a `tmux_shell_run_done` follow-up message with the full capture and elapsed time — the same delivery path `tmux_shell_exit` uses when a pane dies. The agent should wait for that message rather than polling with `capture`.

Per session, one run is watched at a time: a new `run` supersedes the previous watcher, and a pane dying cancels it (the `tmux_shell_exit` message carries the output instead).

Interrupt with keys:

```ts
tmux_shell({
  action: "keys",
  sessionId: "api-dev",
  keys: ["C-c"],
})
```

## Testing

```sh
node --test --experimental-strip-types prompt.test.ts
```

## Notes

- The extension is only active when pi is running inside tmux.
- Managed panes are associated with the current pi pane via tmux user options.
- `kill_all` only affects panes created for the current pi pane.
