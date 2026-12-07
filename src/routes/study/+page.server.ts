import { hub } from '$server/hub';
import { readLede } from '$server/parse/note';
import { studySummary, subjectCard } from '$server/study/summary';
import { readQueue } from '$server/study/queue';
import { today } from '$server/daily';
import { noteHref } from '$lib/shared/links';
import type { PageServerLoad } from './$types';

/**
 * The Study index: first today's one item from the study queue
 * (`study/queue.ts`), then one card per subject in play, and the parked
 * subjects folded away beneath. Each card carries what its Edit form starts
 * from: the description, tag and file of its own definition in
 * `_hub/subjects/`. Never writes.
 */
export const load: PageServerLoad = async () => {
	const { vault, subjects: readSubjects } = await hub();
	const subjects = await readSubjects();
	const queue = await readQueue(vault, today());
	return {
		queue: { ...queue, href: noteHref(queue.path) },
		subjects: await Promise.all(
			subjects.map(async (s) => ({
				...subjectCard(await studySummary(vault, s)),
				parked: s.parked,
				description: readLede((await vault.read(s.path)).content),
				tag: s.scope.tags?.[0] ?? '',
				fileHref: noteHref(s.path)
			}))
		)
	};
};
