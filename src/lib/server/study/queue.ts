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
 * `parse/task.ts`; nothing else in the note is touched.
 *
 * The daily note carries the item too. The journal template has one study
 * line, `- [ ] Study` or `- [ ] Study Today Task`; `followDailyStudy` fills
 * today's with the item, as `- [ ] Study Today Task: <item>`, and from then
 * on that line and the queue item tick
 * together, whichever side is ticked (see `reconcileDaily`).
 */

import { FIELD, parseTaskLine, rewriteTaskLine, scanTasks, toTask, type TaskLine } from '../parse/task';
import { invalid, rewrite, type Written } from '../rewrite';
import { stepDetails } from './steps';
import { dailyNotePath, dayOfNote, today } from '../daily';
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
 * The words a daily note's study line opens with: `Study`, or the journal
 * template's `Study Today Task`. A line is the study line when its words are
 * one of these alone (waiting to be filled) or followed by `: <item>`.
 */
const STUDY_LINE = /^(study(?: today task)?)(?::\s*(.*))?$/i;

/** The day's study line: the first unfenced task whose words match `STUDY_LINE`. Pure. */
function studyLine(content: string): TaskLine | null {
	return scanTasks(content).find((t) => !t.fenced && STUDY_LINE.test(t.text)) ?? null;
}

/** The line's own opening words and the item it names, null while it names none. Pure. */
function studyWords(line: TaskLine): { lead: string; item: string | null } {
	const m = STUDY_LINE.exec(line.text)!;
	return { lead: m[1], item: m[2] ? m[2] : null };
}

/**
 * `content` with its study line ticked (`done`) or unticked, or null when it
 * has none in the other state. The line keeps its time range, quadrant and
 * words; an old per-subject line such as "Study Rust" is never one. Pure.
 */
export function withStudyLine(content: string, done: boolean): string | null {
	const found = studyLine(content);
	if (!found || (found.status === 'done') === done) return null;
	const lines = content.split('\n');
	lines[found.line] = rewriteTaskLine(found.raw, { status: done ? 'done' : 'todo' });
	return lines.join('\n');
}

/** What `reconcileDaily` asks for: a new daily note, a queue line to change, or nothing. */
export type DailyChange =
	| { kind: 'fill'; daily: string }
	| { kind: 'finish' | 'reopen'; line: number; raw: string }
	| null;

/**
 * Bring `day`'s note and the queue into step. Pure.
 *
 * - A study line naming no item yet is filled with the queue's item for the day: the one
 *   done today, ticked, if there is one, else the next open one. With
 *   neither, it stays bare.
 * - A filled `Study: <item>` line ticked while its item is open finishes the
 *   item on `day`; unticked while its item was done on `day` reopens it. An
 *   item the line names that the queue no longer has is left alone.
 *
 * Never changes the daily note and the queue at once; a caller applies the
 * one change, and the next event reconciles whatever is left.
 */
export function reconcileDaily(daily: string, queue: string, day: string): DailyChange {
	const line = studyLine(daily);
	if (!line) return null;
	const view = queueView(queue, day);
	const { lead, item: name } = studyWords(line);
	if (name === null) {
		const done = view.doneToday.at(-1);
		const item = done ?? view.next;
		if (!item) return null;
		const lines = daily.split('\n');
		lines[line.line] = rewriteTaskLine(line.raw, { text: `${lead}: ${item.task.text}`, ...(done ? { status: 'done' as const } : {}) });
		return { kind: 'fill', daily: lines.join('\n') };
	}
	const item = scanTasks(queue)
		.filter((t) => !t.fenced && t.indent === '' && t.text === name)
		.map((t) => ({ t, doneOn: t.spans.fields.find((f) => f.marker === FIELD.done)?.value || null }))[0];
	if (!item) return null;
	const ticked = line.status === 'done';
	if (ticked && (item.t.status === 'todo' || item.t.status === 'in-progress')) return { kind: 'finish', line: item.t.line, raw: item.t.raw };
	if (!ticked && line.status === 'todo' && item.t.status === 'done' && item.doneOn === day) return { kind: 'reopen', line: item.t.line, raw: item.t.raw };
	return null;
}

/**
 * Keep today's daily note and the queue in step from here on: after a change
 * to today's note (from Obsidian, a pull, or this app), apply
 * `reconcileDaily` once. Only today's note: an old day is history. Returns
 * the unsubscribe. Side effects: writes at most one line of the daily note
 * or the queue per change; logs, never throws.
 */
export function followDailyStudy(vault: Vault, delayMs = 1000): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const unsubscribe = vault.subscribe((change) => {
		const day = dayOfNote(change.path);
		if (change.kind === 'removed' || !day || day !== today()) return;
		clearTimeout(timer);
		timer = setTimeout(() => void syncDailyStudy(vault, day).catch((e) => console.error('[study queue] daily note', e)), delayMs);
	});
	return () => {
		unsubscribe();
		clearTimeout(timer);
	};
}

/** Apply `reconcileDaily` to `day`'s note and the queue once. */
export async function syncDailyStudy(vault: Vault, day: string): Promise<void> {
	const path = dailyNotePath(day);
	const [daily, queue] = await Promise.all([vault.read(path), vault.read(QUEUE_PATH)]);
	if (!daily.exists || !queue.exists) return;
	const change = reconcileDaily(daily.content, queue.content, day);
	if (!change) return;
	if (change.kind === 'fill') await vault.write(path, change.daily, daily.hash);
	else await setLine(vault, change.line, change.raw, change.kind === 'finish' ? { status: 'done', done: day } : { status: 'todo', done: null });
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
