/**
 * Git implementation of SyncProvider.
 *
 * Shape of the loop:
 *  - A save marks the file dirty and returns immediately. Git never blocks an
 *    edit; if the network is down the user keeps working.
 *  - Some minutes after the last save, everything dirty becomes one commit and
 *    is pushed.
 *  - A pull runs on a timer and always before a commit.
 *
 * Every method resolves with a status rather than throwing. A sync layer that
 * throws into request handlers would make every caller defensive; instead the
 * failure is data, shown on the Sync page.
 */

import { simpleGit, type SimpleGit } from 'simple-git';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { config } from '../config';
import { isPrivate, toAbsolute } from './paths';
import type { ConflictDetail, DiscardResult, PendingFile, SyncProvider, SyncStatus } from './sync';

/**
 * A git command that prints nothing for this long is killed and the operation
 * fails with an error on the Sync page. Without it a stalled network (a DNS
 * resolver that never answers, an ssh handshake that never finishes) holds
 * the serialised queue forever, and every pull, commit and push behind it
 * hangs with it.
 */
const GIT_SILENCE_MS = 90_000;

/**
 * Paths inside the hub folder that hold state rather than content. They are
 * written through the vault so they survive a restart, but they are never
 * committed and never pulled.
 */
const TRANSIENT = [`${config.hubFolder}/timer.json`, `${config.hubFolder}/.state/`];

export function isTransient(path: string): boolean {
	return TRANSIENT.some((t) => path === t || path.startsWith(t));
}

/**
 * Paths git must never see: transient state, and the private folder, which
 * stays on this machine however a caller names it.
 */
function isUnsynced(path: string): boolean {
	return isTransient(path) || isPrivate(path);
}

/** The same paths as git wants them on a command line: no trailing slash. */
const TRANSIENT_ROOTS = TRANSIENT.map((t) => t.replace(/\/$/, ''));

/** Subject of the one commit this module makes on its own initiative. */
export const UNTRACK_SUBJECT = 'hub: stop tracking transient state';

export class GitSync implements SyncProvider {
	private git: SimpleGit;
	private dirty = new Set<string>();
	private commitTimer: NodeJS.Timeout | null = null;
	private pullTimer: NodeJS.Timeout | null = null;
	private running: Promise<unknown> = Promise.resolve();
	private state = {
		conflicts: [] as string[],
		lastPull: null as Date | null,
		lastPush: null as Date | null,
		error: null as string | null,
		busy: false
	};

	constructor(private vaultPath: string = config.vaultPath) {
		this.git = simpleGit({ baseDir: vaultPath, timeout: { block: GIT_SILENCE_MS } });
	}

	async status(): Promise<SyncStatus> {
		try {
			const s = await this.git.status();
			const pending = [...new Set([...s.not_added, ...s.modified, ...s.created, ...s.deleted, ...this.dirty])].filter((p) => !isUnsynced(p));
			return {
				...this.snapshot(),
				pending,
				conflicts: s.conflicted.length ? s.conflicted : this.state.conflicts,
				ahead: s.ahead,
				behind: s.behind
			};
		} catch (e) {
			this.state.error = message(e);
			return { ...this.snapshot(), pending: [...this.dirty] };
		}
	}

	/**
	 * Both versions of a file that would not merge: what is on this machine and
	 * what is on the remote.
	 *
	 * Read-only on purpose. Resolving a divergence means discarding somebody's
	 * work, so this shows the two texts and leaves the decision, and the
	 * command, to the user rather than offering a one-click destructive git
	 * operation.
	 */
	async conflictDetail(path: string): Promise<ConflictDetail | null> {
		try {
			const [mine, theirs] = await Promise.all([
				this.git.show([`HEAD:${path}`]).catch(() => ''),
				this.git.show([`origin/${config.git.branch}:${path}`]).catch(() => '')
			]);
			return { path, mine, theirs };
		} catch {
			return null;
		}
	}

	pull(): Promise<SyncStatus> {
		return this.serialise(async () => {
			await this.rebaseOnRemote();
			this.state.error = null;
			// Pushed here rather than left for the next commit, because the
			// next commit comes only after the user changes something, and
			// until then every other device keeps re-committing the state.
			if (await this.untrackTransient()) await this.git.push(['-u', 'origin', config.git.branch]);
			return this.status();
		});
	}

	push(reason: string, paths: string[] = []): Promise<SyncStatus> {
		return this.serialise(async () => {
			const before = await this.git.status();
			if (before.isClean() && before.ahead === 0) {
				if (!paths.length) this.dirty.clear();
				return this.status();
			}
			await this.pullInline();
			if (this.state.conflicts.length) return this.status();
			await this.untrackTransient();

			// Stage only what this app wrote. `add -A` would sweep up changes the
			// user made in their editor and commit them under a message that
			// claims otherwise.
			if (await this.stage(paths.length ? paths : [...this.dirty])) {
				const diff = await this.git.diff(['--cached', '--name-only']);
				if (diff.trim()) await this.git.commit(reason);
			}
			// `-u` so a fresh clone gains tracking on first push.
			await this.git.push(['-u', 'origin', config.git.branch]);
			this.state.lastPush = new Date();
			this.state.error = null;
			if (paths.length) for (const path of paths) this.dirty.delete(path);
			else this.dirty.clear();
			return this.status();
		});
	}

	/** Local changes, labelled by whether this app or the editor made them. */
	async pending(): Promise<PendingFile[]> {
		try {
			const s = await this.git.status();
			const seen = new Map<string, PendingFile>();
			const add = (path: string, status: PendingFile['status']) => {
				// Never offered for commit: see `isUnsynced`.
				if (isUnsynced(path)) return;
				if (!seen.has(path)) seen.set(path, { path, status, byApp: this.dirty.has(path) });
			};
			for (const path of s.deleted) add(path, 'deleted');
			for (const path of s.renamed.map((r) => r.to)) add(path, 'renamed');
			for (const path of s.created) add(path, 'added');
			for (const path of s.modified) add(path, 'modified');
			for (const path of s.not_added) add(path, 'untracked');
			return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
		} catch (e) {
			this.state.error = message(e);
			return [];
		}
	}

	/** Unified diff for one file. An untracked file is shown in full. */
	async diff(path: string): Promise<string> {
		try {
			const tracked = await this.git.raw(['ls-files', '--error-unmatch', '--', path]).then(
				() => true,
				() => false
			);
			if (tracked) {
				const out = await this.git.diff(['--', path]);
				return out || '(no textual change)';
			}
			const content = await this.git.raw(['--no-pager', 'diff', '--no-index', '/dev/null', path]).catch(() => '');
			return content || '(new file)';
		} catch (e) {
			return `Could not read a diff: ${message(e)}`;
		}
	}

	/**
	 * Commit and push exactly these paths. Transient state is dropped from the
	 * list even when named outright: the Sync page once listed it as pending,
	 * a person committed everything, and every other device then fought over
	 * a file that means nothing off the machine that wrote it.
	 */
	async commit(paths: string[], subject: string): Promise<SyncStatus> {
		const safe = paths.filter((p) => this.isInsideVault(p) && !isUnsynced(p));
		if (!safe.length) return this.status();
		return this.push(subject || commitSubject(safe), safe);
	}

	/**
	 * Throw away local changes to these paths.
	 *
	 * Copies each file to an undo directory first. Discarding is the one
	 * irreversible thing this module does, so it is made reversible.
	 */
	async discard(paths: string[]): Promise<DiscardResult> {
		const safe = paths.filter((p) => this.isInsideVault(p));
		if (!safe.length) return { discarded: [], snapshot: null, error: 'Nothing to discard' };

		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const snapshot = join(config.undoPath, `discard-${stamp}`);

		try {
			for (const path of safe) {
				const from = toAbsolute(path, this.vaultPath);
				const to = join(snapshot, path);
				await mkdir(dirname(to), { recursive: true });
				await copyFile(from, to).catch(() => {});
			}

			const status = await this.git.status();
			const untracked = new Set(status.not_added);
			const tracked = safe.filter((p) => !untracked.has(p));
			const fresh = safe.filter((p) => untracked.has(p));

			if (tracked.length) await this.git.checkout(['HEAD', '--', ...tracked]);
			for (const path of fresh) await rm(toAbsolute(path, this.vaultPath), { force: true });
			for (const path of safe) this.dirty.delete(path);

			return { discarded: safe, snapshot, error: null };
		} catch (e) {
			return { discarded: [], snapshot, error: message(e) };
		}
	}

	private isInsideVault(path: string): boolean {
		try {
			toAbsolute(path, this.vaultPath);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Note that the app wrote `path`, so the next commit includes it.
	 *
	 * Transient state is skipped. A running timer, for instance, is a file only
	 * because it has to survive a restart; committing it would put a stream of
	 * meaningless commits into the user's history and conflict on every device.
	 * It is not a source of truth, so losing it costs nothing.
	 */
	markDirty(path: string): void {
		if (isUnsynced(path)) return;
		this.dirty.add(path);
		this.scheduleCommit();
	}

	start(): void {
		if (this.pullTimer) return;
		this.pullTimer = setInterval(() => void this.pull().catch(() => {}), config.git.pullIntervalMs);
		this.pullTimer.unref?.();
		void this.pull().catch(() => {});
	}

	async stop(): Promise<void> {
		if (this.pullTimer) clearInterval(this.pullTimer);
		if (this.commitTimer) clearTimeout(this.commitTimer);
		this.pullTimer = this.commitTimer = null;
		if (this.dirty.size) await this.flush();
		await this.running;
	}

	/** Commit and push everything dirty now, ignoring the debounce. */
	flush(): Promise<SyncStatus> {
		const files = [...this.dirty];
		if (files.length === 0) return this.status();
		return this.push(commitSubject(files));
	}

	private scheduleCommit(): void {
		if (this.commitTimer) clearTimeout(this.commitTimer);
		this.commitTimer = setTimeout(() => {
			this.commitTimer = null;
			void this.flush().catch(() => {});
		}, config.git.commitDebounceMs);
		this.commitTimer.unref?.();
	}

	/** Pull inside an already-serialised operation. Records conflicts instead of throwing. */
	private async pullInline(): Promise<void> {
		try {
			await this.rebaseOnRemote();
		} catch (e) {
			const s = await this.git.status().catch(() => null);
			if (s?.conflicted.length) {
				this.state.conflicts = s.conflicted;
				await this.git.rebase(['--abort']).catch(() => {});
			}
			this.state.error = message(e);
		}
	}

	/**
	 * Fetch and rebase onto the remote branch. Throws when that leaves a
	 * conflict, after recording the conflicted paths.
	 *
	 * Uncommitted edits are stashed around the rebase. Without that, any file
	 * modified but not yet committed (the debounce window, or edits a restart
	 * left behind after emptying `dirty`) makes every pull refuse until someone
	 * commits. When re-applying the stash clashes with an incoming change, git
	 * still exits 0 and leaves conflict markers on disk with the edit kept in
	 * the stash; this throws so that nothing commits those markers.
	 */
	private async rebaseOnRemote(): Promise<void> {
		await this.git.fetch();
		await this.dropIncomingTransient();
		// Naming the remote and branch explicitly: a vault whose branch has
		// no upstream configured would otherwise fail with git's "no
		// tracking information" error, which is not the user's problem.
		await this.git.pull('origin', config.git.branch, ['--rebase', '--autostash']);
		this.state.lastPull = new Date();
		const { conflicted } = await this.git.status();
		this.state.conflicts = conflicted;
		if (conflicted.length) {
			throw new Error(
				`Your uncommitted edits to ${conflicted.join(', ')} clash with changes pulled from the remote. ` +
					'Your version is kept in `git stash`; resolve the file, then run `git stash drop`.'
			);
		}
	}

	/**
	 * Delete the local, untracked copies of transient files that the fetched
	 * commits are about to bring in, so git does not refuse the pull for them.
	 *
	 * Another device's hub may have committed `_hub/.state/` before it learned
	 * not to. The local copy is rebuildable state: a schedule stamp, a pending
	 * proposal. Losing it costs at most one duplicate run, while a pull that
	 * fails every five minutes costs the user every other change. Tracked files
	 * and everything outside the transient paths are left alone; a repository
	 * with no upstream yet has nothing incoming and nothing is deleted.
	 */
	private async dropIncomingTransient(): Promise<void> {
		const incoming = await this.git
			.raw(['diff', '--name-only', `HEAD..origin/${config.git.branch}`, '--', ...TRANSIENT_ROOTS])
			.then((out) => out.split('\n').filter(Boolean), () => [] as string[]);
		for (const path of incoming) {
			const tracked = await this.git.raw(['ls-files', '--error-unmatch', '--', path]).then(
				() => true,
				() => false
			);
			if (!tracked) await rm(join(this.vaultPath, path), { force: true });
		}
	}

	/**
	 * Stop tracking transient state that some device committed, and ignore it
	 * from now on. Returns true when this made a commit; the caller pushes.
	 *
	 * The one file this touches outside the hub folder is the vault's
	 * `.gitignore`, where the transient paths are appended only when absent;
	 * an existing file keeps every line it had. The state files themselves
	 * stay on disk: `rm --cached` takes them out of the index, not off the
	 * disk. Never runs when nothing transient is tracked, so a vault that was
	 * always clean never gains a commit or a `.gitignore` it did not have.
	 */
	private async untrackTransient(): Promise<boolean> {
		const tracked = await this.git
			.raw(['ls-files', '--', ...TRANSIENT_ROOTS])
			.then((out) => out.split('\n').filter(Boolean), () => [] as string[]);
		if (!tracked.length) return false;

		await this.git.raw(['rm', '--cached', '--quiet', '--', ...tracked]);
		const ignore = join(this.vaultPath, '.gitignore');
		const current = await readFile(ignore, 'utf8').catch(() => '');
		const missing = TRANSIENT.filter((t) => !current.split('\n').includes(t));
		if (missing.length) {
			const head = current === '' || current.endsWith('\n') ? current : `${current}\n`;
			await writeFile(ignore, `${head}${missing.join('\n')}\n`);
		}
		await this.git.add(['--', '.gitignore']);
		await this.git.commit(UNTRACK_SUBJECT);
		return true;
	}

	/**
	 * Stage `paths`, and say whether there was anything to stage.
	 *
	 * Plain `git add` refuses a path the vault's .gitignore covers, and fails
	 * the whole add over it, even for a file git already tracks: this vault
	 * ignores `Journal/` yet tracks its notes and template, so a daily note
	 * the app wrote stopped every push. Tracked paths are therefore staged
	 * with `add -u`, which takes them whatever .gitignore says; untracked ones
	 * the .gitignore covers are dropped, never forced in; the rest are added.
	 */
	private async stage(paths: string[]): Promise<boolean> {
		if (!paths.length) return false;
		const tracked = new Set((await this.git.raw(['ls-files', '-z', '--', ...paths])).split('\0').filter(Boolean));
		const known = paths.filter((p) => tracked.has(p));
		const fresh = paths.filter((p) => !tracked.has(p));
		// Exit 1 means nothing is ignored, which simple-git reports as an error.
		const ignored = new Set(fresh.length ? (await this.git.raw(['check-ignore', '--', ...fresh]).catch(() => '')).split('\n').filter(Boolean) : []);
		const added = fresh.filter((p) => !ignored.has(p));
		if (known.length) await this.git.raw(['add', '-u', '--', ...known]);
		if (added.length) await this.git.add(['--', ...added]);
		return known.length + added.length > 0;
	}

	/** Run git operations one at a time; concurrent pull and push corrupt each other. */
	private serialise(work: () => Promise<SyncStatus>): Promise<SyncStatus> {
		const next = this.running.then(async () => {
			this.state.busy = true;
			try {
				return await work();
			} catch (e) {
				this.state.error = message(e);
				return { ...this.snapshot(), pending: [...this.dirty] };
			} finally {
				this.state.busy = false;
			}
		});
		this.running = next.catch(() => {});
		return next;
	}

	private snapshot(): SyncStatus {
		return {
			provider: 'git',
			pending: [],
			conflicts: this.state.conflicts,
			lastPull: this.state.lastPull,
			lastPush: this.state.lastPush,
			error: this.state.error,
			busy: this.state.busy,
			ahead: 0,
			behind: 0
		};
	}
}

/** `hub: 3 files (21.md, QMS.md, ...)` — recognisable in a log of hand-written commits. */
export function commitSubject(files: string[]): string {
	const names = files.map((f) => f.split('/').pop() ?? f);
	const shown = names.slice(0, 3).join(', ');
	const more = names.length > 3 ? `, +${names.length - 3} more` : '';
	return `hub: ${files.length} file${files.length === 1 ? '' : 's'} (${shown}${more})`;
}

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
