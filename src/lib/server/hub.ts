/**
 * The running hub: one vault, one index, one sync provider, wired together.
 *
 * Route handlers await `hub()` and nothing else from the server modules, so
 * this file is the single place that decides how the pieces connect and the
 * only place that holds process-wide state.
 */

import { config } from './config';
import { NoteIndex } from './index/index';
import { Vault, type FileChange } from './vault/index';
import { Shelf } from './vault/shelf';
import { reindexBooks } from './books/search';
import { GitSync } from './vault/git-sync';
import { loadWorkspaces, seedWorkspaces, type Workspace } from './workspaces';
import { followGlossaryCards, syncAllGlossaryCards } from './flashcards/glossary-cards';
import { followDailyStudy, syncDailyStudy } from './study/queue';
import { today } from './daily';
import { loadGraphs, type Graph } from './graph/graphs';
import { adoptStudyWorkspaces, loadSubjects, type Subject } from './study/subjects';
import { startNudges } from './focus/nudge';
import { announcePush } from './notify';

/**
 * Keep an index true to a vault, and hand back the way to rebuild it.
 *
 * Inputs: the vault to follow and the index to fill. Output: a rebuild
 * function that resolves with how long the build took. Side effects: a
 * subscription to the vault that lasts as long as the process, and writes to
 * the index.
 *
 * A rebuild reads every note and then replaces the whole index in one
 * transaction. Reading is asynchronous, so a file written between the read
 * and the replace — by the editor, by git, by another process holding the
 * same vault — would be indexed as it was before, and no event is left to
 * correct it: the index disagrees with the disk until something touches that
 * file again, which shows up later as a phantom conflict on an edit or a
 * missing line in a widget. So a rebuild remembers what changed underneath it
 * and reindexes those paths before it resolves. Callers therefore never have
 * to race the file watcher: once `rebuild()` resolves, the index matches the
 * disk as it was when reading finished.
 *
 * Exported so a test can drive it with a real vault and a memory index.
 */
export function indexVault(vault: Vault, index: NoteIndex): () => Promise<number> {
	/** Paths changed while a rebuild is reading, or null when none is. */
	let underway: Set<string> | null = null;

	// Whatever happened to a path, the answer is the same: make the index say
	// what the disk says. A file that has since been deleted reads as missing,
	// which is why a removal needs no case of its own.
	const resync = async (path: string): Promise<void> => {
		const note = await vault.read(path);
		if (note.exists) index.put(path, note.content, note.mtimeMs);
		else index.forget(path);
	};

	// A change from any source reindexes just that file. Subscribing here
	// rather than inside Vault keeps the vault ignorant of the index.
	vault.subscribe((change) => {
		underway?.add(change.path);
		void resync(change.path);
	});

	return async () => {
		const changed = (underway = new Set<string>());
		let took: number;
		try {
			const notes = [];
			for (const path of await vault.list()) {
				const note = await vault.read(path);
				notes.push({ path, content: note.content, mtimeMs: note.mtimeMs, hash: note.hash });
			}
			took = index.rebuild(notes);
		} finally {
			// Only this rebuild's own tracker, so a second one overlapping it
			// keeps collecting for itself.
			if (underway === changed) underway = null;
		}
		for (const path of changed) await resync(path);
		return took;
	};
}

export interface Hub {
	vault: Vault;
	index: NoteIndex;
	/** Where books' own files live, outside the vault; see `vault/shelf.ts`. */
	shelf: Shelf;
	/** Subscribe to vault changes, e.g. to feed a server-sent event stream. */
	subscribe(listener: (change: FileChange) => void): () => void;
	/** Throw away the index and build it again from the markdown. */
	rebuild(): Promise<number>;
	/** Workspace definitions from `_hub/workspaces/`, re-read on demand. */
	workspaces(): Promise<Workspace[]>;
	/** The workspace with this slug, re-read on demand, or null for anything else. */
	workspace(slug: unknown): Promise<Workspace | null>;
	/** Study subject definitions from `_hub/subjects/`, re-read on demand. */
	subjects(): Promise<Subject[]>;
	/** Graph definitions from `_hub/graphs/`, re-read on demand. */
	graphs(): Promise<Graph[]>;
}

let instance: Promise<Hub> | null = null;

/** How long a stopping server waits for its last commit and push. */
const SHUTDOWN_GRACE_MS = 10_000;

/**
 * Let the process exit when it is asked to stop.
 *
 * On SIGTERM adapter-node closes the HTTP server, emits
 * `sveltekit:shutdown` and expects the process to exit once nothing else is
 * running. The vault's file watcher is still running, so without this the
 * process would sit until systemd kills it 90 seconds later: every restart
 * would be a minute and a half of "No connection", and saves not yet
 * committed would be left behind uncommitted.
 *
 * On that event: commits and pushes what this app wrote, stops the watcher,
 * stops the nudge loop, closes the index and exits. A push that hangs is given
 * `SHUTDOWN_GRACE_MS`; anything it leaves uncommitted stays on disk and
 * shows on the Sync page. Never runs before the server has stopped taking
 * requests, so no save can land after the last commit.
 */
function stopOnShutdown(vault: Vault, index: NoteIndex, stopNudges: () => void): void {
	process.once('sveltekit:shutdown', () => {
		stopNudges();
		const grace = new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref());
		const closed = vault.close().catch((e) => console.error('[hub] could not commit before stopping', e));
		void Promise.race([closed, grace]).finally(() => {
			index.close();
			process.exit(0);
		});
	});
}

/**
 * The hub, once its first full index build has finished.
 *
 * Output: the one process-wide hub. Side effects: the first call starts
 * indexing, watching and syncing. Never resolves to a hub whose index is
 * still empty, so no caller has to remember to wait; a failed first build is
 * logged and the hub resolves anyway, serving what the vault reads.
 */
export function hub(): Promise<Hub> {
	if (!instance) instance = start();
	return instance;
}

function start(): Promise<Hub> {
	const sync = new GitSync(config.vaultPath);
	const vault = new Vault(config.vaultPath, sync);
	const index = new NoteIndex(config.dbPath);
	const shelf = new Shelf();

	const rebuild = indexVault(vault, index);
	// Set once the first build is done and the loop starts; a shutdown before
	// then has nothing to stop.
	let stopNudges = () => {};
	stopOnShutdown(vault, index, () => stopNudges());

	const built = rebuild().then(
		async (ms) => {
			console.log(`[hub] indexed ${index.health().notes} notes in ${ms} ms`);
			const adopted = await adoptStudyWorkspaces(vault);
			if (adopted.length) console.log(`[hub] moved ${adopted.length} study subjects out of _hub/workspaces/ into _hub/subjects/`);
			const seeded = await seedWorkspaces(vault);
			if (seeded.length) console.log(`[hub] created ${seeded.length} workspace files under _hub/workspaces/`);
			// Glossaries' cards follow every change to a glossary from here on,
			// and catch up with any made while the hub was down. The catch-up
			// runs after the hub resolves, so a large first link does not hold up the
			// first page; syncs queue one at a time either way.
			followGlossaryCards(vault);
			// Today's `Study` line names the queue's item and ticks with it.
			followDailyStudy(vault);
			void syncDailyStudy(vault, today()).catch((e) => console.error('[hub] study queue', e));
			void syncAllGlossaryCards(vault).catch((e) => console.error('[hub] syncing glossary cards failed', e));
			vault.watch();
			sync.start();
			announcePush();
			stopNudges = startNudges(vault);
			void reindexBooks(shelf, index).catch((e) => console.error('[books] reindexing failed', e));
		},
		(e) => {
			console.error('[hub] initial index failed', e);
		}
	);

	const workspaces = () => loadWorkspaces(vault);
	const h: Hub = {
		vault,
		index,
		shelf,
		subscribe: (l) => vault.subscribe(l),
		rebuild,
		workspaces,
		workspace: async (slug) => (await workspaces()).find((w) => w.slug === slug) ?? null,
		subjects: () => loadSubjects(vault),
		graphs: () => loadGraphs(vault)
	};
	return built.then(() => h);
}
