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

Interrupt with keys:

```ts
tmux_shell({
  action: "keys",
  sessionId: "api-dev",
  keys: ["C-c"],
})
```

## Notes

- The extension is only active when pi is running inside tmux.
- Managed panes are associated with the current pi pane via tmux user options.
- `kill_all` only affects panes created for the current pi pane.
