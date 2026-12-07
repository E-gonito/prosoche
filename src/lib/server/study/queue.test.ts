import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../vault/index';
import { QUEUE_PATH, finishItem, queueView, readQueue, reopenItem } from './queue';

const DAY = '2026-12-08';

const NOTE = [
	'# Study queue',
	'',
	'One a day, top to bottom.',
	'',
	'- [x] Find one route in config/routes.rb #rails ✅ 2026-12-07',
	'- [ ] Read that action and say what it does #rails',
	'\t- est:: 30m',
	'\t- first:: Open the controller the route names',
	'\t- [ ] a nested sub-task is not an item',
	'- [-] Something let go #systems',
	'- [ ] Read APoSD chapter 5 #systems',
	'```',
	'- [ ] fenced, not an item',
	'```',
	''
].join('\n');

describe('queueView', () => {
	it('puts the first open item next, with its details and area', () => {
		const view = queueView(NOTE, DAY);
		expect(view.next?.task.text).toBe('Read that action and say what it does');
		expect(view.next?.task.line).toBe(5);
		expect(view.next?.area).toBe('rails');
		expect(view.next?.details).toEqual({ est: '30m', first: 'Open the controller the route names', parts: [] });
		expect(view.open).toBe(2);
		expect(view.upcoming).toEqual(['Read APoSD chapter 5']);
	});

	it('knows an item done on another day does not count for today', () => {
		expect(queueView(NOTE, DAY).doneToday).toEqual([]);
		expect(queueView(NOTE, '2026-12-07').doneToday.map((i) => i.task.line)).toEqual([4]);
	});

	it('reads an empty or missing queue as nothing to do', () => {
		expect(queueView('', DAY, false)).toEqual({ path: QUEUE_PATH, exists: false, next: null, doneToday: [], open: 0, upcoming: [] });
	});
});

describe('finishItem and reopenItem', () => {
	let root: string;
	let vault: Vault;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'hub-queue-'));
		vault = new Vault(root);
		await vault.write(QUEUE_PATH, NOTE);
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('ticks one line with the day stamped, and touches nothing else', async () => {
		const raw = '- [ ] Read that action and say what it does #rails';
		expect(await finishItem(vault, 5, raw, DAY)).toEqual({ ok: true, path: QUEUE_PATH });
		const after = (await vault.read(QUEUE_PATH)).content;
		expect(after).toBe(NOTE.replace(raw, '- [x] Read that action and say what it does #rails ✅ 2026-12-08'));

		const view = await readQueue(vault, DAY);
		expect(view.doneToday.map((i) => i.task.line)).toEqual([5]);
		expect(view.next?.task.text).toBe('Read APoSD chapter 5');

		expect((await reopenItem(vault, 5, '- [x] Read that action and say what it does #rails ✅ 2026-12-08')).ok).toBe(true);
		expect((await vault.read(QUEUE_PATH)).content).toBe(NOTE);
	});

	it('refuses, writing nothing, when the line has changed since the page loaded', async () => {
		const result = await finishItem(vault, 5, '- [ ] Something else', DAY);
		expect(result.ok).toBe(false);
		expect((await vault.read(QUEUE_PATH)).content).toBe(NOTE);
	});
});
