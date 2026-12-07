import { today } from '$server/daily';
import { finishItem, reopenItem } from '$server/study/queue';
import { refuse, route, str } from '../../route';

/**
 * `{ action: 'done' | 'undo', line, raw }`: tick today's queue item, stamping
 * today as its done date, or open it again. `raw` is the line as the page saw
 * it; a line that has changed since is refused, never guessed at.
 */
export const POST = route(async ({ body, hub }) => {
	const raw = str(body.raw);
	const line = typeof body.line === 'number' && Number.isInteger(body.line) && body.line >= 0 ? body.line : null;
	if (line === null || raw === undefined) return refuse('invalid', 'line and raw are required');
	if (body.action === 'done') return finishItem(hub.vault, line, raw, today());
	if (body.action === 'undo') return reopenItem(hub.vault, line, raw);
	return refuse('invalid', `Unknown action: ${String(body.action)}`);
});
