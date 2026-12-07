/**
 * The study queue: one small thing to study a day, taken from one list.
 *
 * Goals and subjects say where the study is heading; the queue says what to
 * do today, and only that. It is one note, `Study/Queue.md`, a plain
 * checklist read top to bottom, mixing subjects, each item small enough for
 * one sitting and carrying the same `est::` / `first::` / `part::`
 * sub-bullets a goal's steps do (see `steps.ts`):
 *
 *     # Study queue
 *     - [x] Find one route in config/routes.rb and name its action #rails ✅ 2026-12-08
 *     - [ ] Read that action and say in one sentence what it does #rails
 *     	- est:: 30m
 *     	- first:: Open the controller the route names
 *     - [ ] Read APoSD chapter 5 #systems
 *
 * Items carry no due dates, so a missed day never turns into a backlog: the
 * same item is simply still on top tomorrow. Ticking one here stamps the
 * Tasks plugin's done date, which is how a day knows it has had its item.
 * The first tag on an item names its area, for the label and the prompt.
 *
 * Only `finishItem` and `reopenItem` write, each a one-line rewrite through
 * `parse/task.ts`; nothing else in the note is touched. Each also ticks or
 * unticks the day's plain `Study` line in its daily note (see
 * `withStudyLine`), so the daily template's one study task follows the queue.
 */

import { FIELD, parseTaskLine, rewriteTaskLine, scanTasks, toTask, type TaskLine } from '../parse/task';
import { invalid, rewrite, type Written } from '../rewrite';
import { stepDetails } from './steps';
import { dailyNotePath } from '../daily';
import type { StepDetails } from '$lib/shared/study';
import type { Task } from '$lib/shared/task';
import type { Vault } from '../vault/index';

/** Where the queue lives. */
export const QUEUE_PATH = 'Study/Queue.md';

export interface QueueItem {
	task: Task;
	details: StepDetails;
	/** The first tag on the line, `rails`, or null. */
	area: string | null;
	/** The `✅` date as written, or null while the item is open. */
	doneOn: string | null;
}

export interface QueueView {
	path: string;
	/** Whether the note exists at all. */
	exists: boolean;
	/** The first open item: today's, unless one is already done today. */
	next: QueueItem | null;
	/** Items ticked on `day`, in file order. Non-empty means the day's study is done. */
	doneToday: QueueItem[];
	/** Open items left, `next` included. */
	open: number;
	/** The words of the two open items after `next`, so a tutor knows where it leads. */
	upcoming: string[];
}

/**
 * The queue as `day` sees it. Pure: `content` is the note's text, empty for
 * a note that is not there. Fenced lines and nested sub-tasks are ignored;
 * only top-level checklist lines are items. Skipped items (`- [-]`) are
 * neither open nor done.
 */
export function queueView(content: string, day: string, exists = true): QueueView {
	const items = scanTasks(content)
		.filter((t) => !t.fenced && t.indent === '')
		.map((t) => item(content, t));
	const open = items.filter((i) => i.task.status === 'todo' || i.task.status === 'in-progress');
	return {
		path: QUEUE_PATH,
		exists,
		next: open[0] ?? null,
		doneToday: items.filter((i) => i.task.status === 'done' && i.doneOn === day),
		open: open.length,
		upcoming: open.slice(1, 3).map((i) => i.task.text)
	};
}

function item(content: string, line: TaskLine): QueueItem {
	return {
		task: toTask(line, QUEUE_PATH),
		details: stepDetails(content, line.line),
		area: line.tags[0] ?? null,
		doneOn: line.spans.fields.find((f) => f.marker === FIELD.done)?.value || null
	};
}

/** Read the queue for `day`. A missing note reads as an empty queue. Never writes. */
export async function readQueue(vault: Vault, day: string): Promise<QueueView> {
	const note = await vault.read(QUEUE_PATH);
	return queueView(note.exists ? note.content : '', day, note.exists);
}

/**
 * Tick the item at `line`, stamping `day` as its done date. `raw` is the line
 * as the caller last saw it; if the line has changed since (an edit in
 * Obsidian moved things), nothing is written and the caller is told to
 * reload. Rewrites that one line only.
 */
export async function finishItem(vault: Vault, line: number, raw: string, day: string): Promise<Written> {
	const result = await setLine(vault, line, raw, { status: 'done', done: day });
	if (result.ok) await markDailyStudy(vault, day, true);
	return result;
}

/**
 * Undo `finishItem`: open the item again and drop its done date, and untick
 * the daily `Study` line of the day it was done. Same guard.
 */
export async function reopenItem(vault: Vault, line: number, raw: string): Promise<Written> {
	const doneOn = parseTaskLine(raw)?.spans.fields.find((f) => f.marker === FIELD.done)?.value;
	const result = await setLine(vault, line, raw, { status: 'todo', done: null });
	if (result.ok && doneOn) await markDailyStudy(vault, doneOn, false);
	return result;
}

/**
 * `content` with its first plain `Study` task ticked (`done`) or unticked,
 * or null when it has none to change. Plain means the words are exactly
 * "Study", whatever time range, quadrant or tags surround them: the daily
 * template's one study line, never an old "Study Rust". Pure.
 */
export function withStudyLine(content: string, done: boolean): string | null {
	const lines = content.split('\n');
	const found = scanTasks(content).find((t) => !t.fenced && t.text.toLowerCase() === 'study' && (t.status === 'done') !== done);
	if (!found) return null;
	lines[found.line] = rewriteTaskLine(found.raw, { status: done ? 'done' : 'todo' });
	return lines.join('\n');
}

/** Best effort: a missing note or a clash leaves the daily note as it was. */
async function markDailyStudy(vault: Vault, day: string, done: boolean): Promise<void> {
	const path = dailyNotePath(day);
	if ((await vault.read(path)).exists) await rewrite(vault, path, (c) => withStudyLine(c, done), 3);
}

async function setLine(vault: Vault, line: number, raw: string, edit: Parameters<typeof rewriteTaskLine>[1]): Promise<Written> {
	let stale = false;
	const result = await rewrite(
		vault,
		QUEUE_PATH,
		(content) => {
			const lines = content.split('\n');
			if (lines[line] !== raw || !parseTaskLine(raw)) {
				stale = true;
				return null;
			}
			lines[line] = rewriteTaskLine(raw, edit);
			return lines.join('\n');
		},
		3
	);
	return stale ? invalid('The queue changed since this page loaded. Reload and try again.') : result;
}
