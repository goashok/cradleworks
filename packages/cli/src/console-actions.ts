// The console's buttons as CLI commands. Shared by the local console and any hosted one, so a
// button always runs the same command, with the same rules, as typing it.

/** Maps a button to the CLI command it stands for. Unknown actions or missing fields are refused. */
export function commandFor(form: Record<string, string>): string[] | undefined {
  const id = form.id ?? '';
  if (!/^(wi|task)_[A-Za-z0-9-]+$/.test(id)) return undefined;
  const reason = form.reason?.trim();
  switch (form.action) {
    case 'approve':
      return ['approve', id, ...(reason ? ['--reason', reason] : [])];
    // Merging is for tasks only: `approve <wi> --merge` would mean nothing at the spec gate.
    case 'approve_merge':
      return id.startsWith('task_') ? ['approve', id, '--merge', ...(reason ? ['--reason', reason] : [])] : undefined;
    case 'merge':
      return id.startsWith('task_') ? ['approve', id, '--merge'] : undefined;
    case 'reject':
      return reason ? ['reject', id, '--reason', reason, '--no-run'] : undefined;
    // `reason` here is what to do differently; it reaches the agent as feedback.
    case 'retry':
      return ['retry', id, ...(reason ? [`--note=${reason}`] : []), '--no-run'];
    case 'extend': {
      const usd = Number(form.usd);
      return Number.isFinite(usd) && usd > 0 ? ['budget', 'extend', id, '--usd', String(usd), '--no-run'] : undefined;
    }
    // A stopped work item carries on from where it stopped: the same as `/retry` on the issue.
    case 'resume':
      return id.startsWith('wi_') ? ['resume', id] : undefined;
    case 'cancel':
      return reason ? ['cancel', id, '--reason', reason] : undefined;
    // The steps a merged work item left for a person are done: closes its issue.
    case 'follow_ups_done':
      return id.startsWith('wi_') ? ['done', id] : undefined;
    // One request of an approved breakdown, by its number; `anyway` starts it before the ones it comes after.
    case 'submit_request': {
      const n = Number(form.n);
      return id.startsWith('wi_') && Number.isInteger(n) && n >= 1 ? ['breakdown', 'submit', id, String(n), ...(form.anyway === 'yes' ? ['--anyway'] : [])] : undefined;
    }
    // A request too big for one: ask for a breakdown of it instead, and cancel it.
    case 'break_down_instead':
      return id.startsWith('wi_') ? ['request', '--breakdown', '--instead-of', id] : undefined;
    default:
      return undefined;
  }
}

/** A new request as the CLI command that opens it: to build, or to break down. */
export function requestCommandFor(form: { title?: string; body?: string; kind?: string }): string[] | undefined {
  const title = form.title?.trim() ?? '';
  if (!title || title.length > 200 || (form.kind !== 'build' && form.kind !== 'breakdown')) return undefined;
  const body = form.body?.trim() ?? '';
  if (body.length > 60_000) return undefined;
  // `--body=` and `--` so text starting with a dash is never read as an option.
  return ['request', `--body=${body}`, ...(form.kind === 'breakdown' ? ['--breakdown'] : []), '--json', '--', title];
}
