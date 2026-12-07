import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../vault/index';
import { QUEUE_PATH, finishItem, queueView, readQueue, reconcileDaily, reopenItem, syncDailyStudy, withStudyLine } from './queue';
import { dailyNotePath } from '../daily';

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

describe('withStudyLine', () => {
	const NOTE = '# Tasks\n- [ ] Study Rust `Q2`\n- [ ] 21:00 - 21:30 Study `Q2`\n- [ ] Walk the dogs\n';

	it('ticks only the plain Study line, keeping its time and quadrant', () => {
		expect(withStudyLine(NOTE, true)).toBe(NOTE.replace('- [ ] 21:00 - 21:30 Study', '- [x] 21:00 - 21:30 Study'));
	});

	it('unticks it again, and has nothing to do without one', () => {
		expect(withStudyLine(withStudyLine(NOTE, true)!, false)).toBe(NOTE);
		expect(withStudyLine(NOTE, false)).toBeNull();
		expect(withStudyLine('- [ ] Study Rust\n', true)).toBeNull();
	});
});

describe('reconcileDaily', () => {
	const daily = (line: string) => `# Tasks\n- [ ] Walk the dogs\n${line}\n`;

	it('fills a bare Study line with the next item, keeping time and quadrant', () => {
		expect(reconcileDaily(daily('- [ ] 21:00 - 21:30 Study `Q2`'), NOTE, DAY)).toEqual({
			kind: 'fill',
			daily: daily('- [ ] 21:00 - 21:30 Study: Read that action and say what it does `Q2`')
		});
	});

	it('keeps the template’s own words, Study Today Task, when it fills the line', () => {
		expect(reconcileDaily(daily('- [ ] Study Today Task `Q2`'), NOTE, DAY)).toEqual({
			kind: 'fill',
			daily: daily('- [ ] Study Today Task: Read that action and say what it does `Q2`')
		});
		expect(reconcileDaily(daily('- [x] Study Today Task: Read that action and say what it does'), NOTE, DAY)?.kind).toBe('finish');
	});

	it('fills it ticked with the item already done today', () => {
		expect(reconcileDaily(daily('- [ ] Study'), NOTE, '2026-12-07')).toEqual({ kind: 'fill', daily: daily('- [x] Study: Find one route in config/routes.rb') });
	});

	it('finishes the item when its line is ticked, and reopens it when unticked the same day', () => {
		expect(reconcileDaily(daily('- [x] Study: Read that action and say what it does'), NOTE, DAY)).toEqual({
			kind: 'finish',
			line: 5,
			raw: '- [ ] Read that action and say what it does #rails'
		});
		expect(reconcileDaily(daily('- [ ] Study: Find one route in config/routes.rb'), NOTE, '2026-12-07')).toEqual({
			kind: 'reopen',
			line: 4,
			raw: '- [x] Find one route in config/routes.rb #rails ✅ 2026-12-07'
		});
	});

	it('leaves alone a line already in step, an item done another day, an unknown item and old per-subject lines', () => {
		expect(reconcileDaily(daily('- [ ] Study: Read that action and say what it does'), NOTE, DAY)).toBeNull();
		expect(reconcileDaily(daily('- [ ] Study: Find one route in config/routes.rb'), NOTE, DAY)).toBeNull();
		expect(reconcileDaily(daily('- [x] Study: Something long gone'), NOTE, DAY)).toBeNull();
		expect(reconcileDaily(daily('- [ ] Study Rust `Q2`'), NOTE, DAY)).toBeNull();
		expect(reconcileDaily(daily('- [ ] Study Tagalog'), NOTE, DAY)).toBeNull();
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

	it('ticks the day’s Study line in its daily note, and Undo unticks it', async () => {
		const daily = dailyNotePath(DAY);
		await vault.write(daily, '# Tasks\n- [ ] Study `Q2`\n');
		const raw = '- [ ] Read that action and say what it does #rails';
		await finishItem(vault, 5, raw, DAY);
		expect((await vault.read(daily)).content).toBe('# Tasks\n- [x] Study `Q2`\n');
		await reopenItem(vault, 5, '- [x] Read that action and say what it does #rails ✅ 2026-12-08');
		expect((await vault.read(daily)).content).toBe('# Tasks\n- [ ] Study `Q2`\n');
	});

	it('fills today’s note, then ticks the queue when the note is ticked in Obsidian', async () => {
		const path = dailyNotePath(DAY);
		await vault.write(path, '# Tasks\n- [ ] Study `Q2`\n');
		await syncDailyStudy(vault, DAY);
		expect((await vault.read(path)).content).toBe('# Tasks\n- [ ] Study: Read that action and say what it does `Q2`\n');
		await vault.write(path, '# Tasks\n- [x] Study: Read that action and say what it does `Q2`\n');
		await syncDailyStudy(vault, DAY);
		expect((await vault.read(QUEUE_PATH)).content).toContain('- [x] Read that action and say what it does #rails ✅ 2026-12-08');
		await syncDailyStudy(vault, DAY);
		expect((await readQueue(vault, DAY)).doneToday.map((i) => i.task.line)).toEqual([5]);
	});

	it('refuses, writing nothing, when the line has changed since the page loaded', async () => {
		const result = await finishItem(vault, 5, '- [ ] Something else', DAY);
		expect(result.ok).toBe(false);
		expect((await vault.read(QUEUE_PATH)).content).toBe(NOTE);
	});
});
