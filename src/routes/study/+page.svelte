<script lang="ts">
	/**
	 * The Study index: today's one item from the study queue, then every
	 * subject in play as a card, the parked ones folded away, and a form for
	 * a new subject. Each card's Edit and Delete are the shared `EditDetails`,
	 * as on every module's list; a subject's own pages only show them.
	 *
	 * The queue card is the whole of today's study: one item, a prompt to
	 * paste into Claude opened where the work is, and Done. Once an item is
	 * done today it says so, and the next shows only when asked for.
	 */
	import { goto, invalidateAll } from '$app/navigation';
	import EditDetails from '$lib/components/EditDetails.svelte';
	import StepText from '$lib/components/StepText.svelte';
	import { api, saveSubject } from '$lib/client/api';
	import { copyText } from '$lib/client/copy';
	import { tutorPrompt } from '$lib/shared/tutor';
	import type { Task } from '$lib/shared/task';

	let { data } = $props();

	let name = $state('');
	let folders = $state('');
	let saving = $state(false);
	let problem = $state('');

	/** Reload once a write has gone through, and hand its result back either way. */
	async function reloaded<T extends { ok: boolean }>(result: T): Promise<T> {
		if (result.ok) await invalidateAll();
		return result;
	}

	const queue = $derived(data.queue);
	const active = $derived(data.subjects.filter((s) => !s.parked));
	const parked = $derived(data.subjects.filter((s) => s.parked));
	/** Asked for one more after the day's item was done. */
	let more = $state(false);
	let copied = $state(false);
	const showNext = $derived(Boolean(queue.next) && (queue.doneToday.length === 0 || more));

	const prompt = $derived(
		queue.next
			? tutorPrompt({
					subject: queue.next.area ? queue.next.area[0].toUpperCase() + queue.next.area.slice(1) : 'study',
					goal: 'my daily study queue, one small item a day',
					step: queue.next.task.text,
					due: null,
					details: queue.next.details,
					repo: null,
					reading: [],
					setting:
						'You have been opened where this item happens. If that is a code repository, read what you need in it before we start; if the item is reading or writing, help me with that instead. Keep it to about 30 minutes.',
					after: queue.upcoming
				})
			: ''
	);

	async function copyPrompt() {
		await copyText(prompt);
		copied = true;
		setTimeout(() => (copied = false), 2000);
	}

	/** Tick or untick a queue item, and reload so the card moves on. */
	async function mark(task: Task, action: 'done' | 'undo') {
		if (saving) return;
		saving = true;
		problem = '';
		const result = await api('/api/study/queue', { action, line: task.line, raw: task.raw });
		saving = false;
		if (result.ok) {
			more = false;
			await invalidateAll();
		} else problem = result.message;
	}

	async function create(event: Event) {
		event.preventDefault();
		if (!name.trim() || saving) return;
		saving = true;
		problem = '';
		const extra = folders.split(',').map((f) => f.trim()).filter(Boolean);
		const result = await api<{ subject: { slug: string } }>('/api/study/subject', { name: name.trim(), folders: extra });
		saving = false;
		if (result.ok) await goto(`/study/${result.value.subject.slug}`, { invalidateAll: true });
		else problem = result.message;
	}
</script>

<svelte:head><title>Study · prosoche</title></svelte:head>

<div class="page">
	<div class="title">
		<h1>Study</h1>
		<p>One subject per thing you are learning, each with its own goals and reading.</p>
	</div>

	<section class="sheet next" data-testid="study-today">
		{#if !queue.exists}
			<p class="caps">Today</p>
			<h2>No study queue yet</h2>
			<p class="muted small">Make <code>{queue.path}</code>: a checklist of small items, one a day, top to bottom.</p>
		{:else if showNext && queue.next}
			{@const item = queue.next}
			<p class="caps">{more ? 'One more' : 'Today'}{item.area ? ` · #${item.area}` : ''}{item.details.est ? ` · ${item.details.est}` : ''}</p>
			<h2 data-testid="study-today-item"><StepText text={item.task.text} /></h2>
			{#if item.details.first}<p class="first"><span class="muted">Start here:</span> <StepText text={item.details.first} /></p>{/if}
			{#if item.details.parts.length}
				<ol class="parts">{#each item.details.parts as part, i (i)}<li><StepText text={part} /></li>{/each}</ol>
			{/if}
			<div class="actions">
				<button class="btn primary" disabled={saving} onclick={() => mark(item.task, 'done')} data-testid="study-today-done">Done</button>
				<button class="btn" onclick={copyPrompt} data-testid="study-today-prompt">{copied ? 'Copied' : 'Copy prompt for Claude'}</button>
			</div>
			<p class="muted small">Paste the prompt into Claude Code opened where the work is. {queue.open - 1} more in <a href={queue.href}>the queue</a>.</p>
		{:else if queue.doneToday.length}
			{@const done = queue.doneToday[queue.doneToday.length - 1]}
			<p class="caps">Today</p>
			<h2 data-testid="study-today-done-note">Done for today</h2>
			<p class="muted"><StepText text={done.task.text} /></p>
			<div class="actions">
				{#if queue.next}<button class="btn" onclick={() => (more = true)} data-testid="study-today-more">One more</button>{/if}
				<button class="btn small" disabled={saving} onclick={() => mark(done.task, 'undo')} data-testid="study-today-undo">Undo</button>
			</div>
		{:else}
			<p class="caps">Today</p>
			<h2>The queue is empty</h2>
			<p class="muted small">Add the next few small items to <a href={queue.href}>the queue</a>.</p>
		{/if}
	</section>

	<p class="label">Subjects</p>
	{#snippet card(subject: (typeof data.subjects)[number])}
				<div class="sheet subject" data-testid="subject-card">
					<h2><i class="dot" style="--dot: {subject.color}"></i><a class="stretch" href="/study/{subject.slug}">{subject.name}</a></h2>
					{#if subject.description}<p class="muted small desc">{subject.description}</p>{/if}
					{#if subject.goals.length}
						<ul class="goals">
							{#each subject.goals.slice(0, 4) as goal (goal.name)}
								<li><span>{goal.name}</span><span class="num muted">{goal.done}/{goal.total}</span></li>
							{/each}
							{#if subject.goals.length > 4}<li class="muted">and {subject.goals.length - 4} more</li>{/if}
						</ul>
					{:else}
						<p class="muted small">No goals yet.</p>
					{/if}
					<div class="own small">
						<EditDetails
							details={subject}
							fields={['name', 'description', 'color', 'tag']}
							fileHref={subject.fileHref}
							save={async (changed) => reloaded(await saveSubject(subject.slug, changed))}
							remove={async () => reloaded(await api('/api/study/subject', { subject: subject.slug }, { method: 'DELETE' }))}
							ask="Delete this subject? Only its file in _hub/subjects goes; its folder and notes stay."
						/>
					</div>
				</div>
	{/snippet}
	{#if active.length === 0}
		<p class="empty">{parked.length ? 'Every subject is parked.' : 'No subjects yet. Start one below.'}</p>
	{:else}
		<div class="subjects">
			{#each active as subject (subject.slug)}{@render card(subject)}{/each}
		</div>
	{/if}
	{#if parked.length}
		<details class="parked" data-testid="parked-subjects">
			<summary class="label">Parked · {parked.length}</summary>
			<p class="muted small">Set aside for now with <code>parked: true</code> in the subject's file. Remove the line to bring one back.</p>
			<div class="subjects">
				{#each parked as subject (subject.slug)}{@render card(subject)}{/each}
			</div>
		</details>
	{/if}

	<p class="label">New subject</p>
	<form class="row" onsubmit={create} data-testid="new-subject">
		<input class="field name" bind:value={name} placeholder="Filipino" aria-label="Subject name" data-testid="subject-name" />
		<input class="field folders" bind:value={folders} placeholder="Reference folders, comma separated (optional)" aria-label="Reference folders" data-testid="subject-folders" />
		<button class="btn primary" disabled={!name.trim() || saving} data-testid="create-subject">{saving ? 'Creating…' : 'Create'}</button>
	</form>
	<p class="hint">Files go in <code>Study/{name.trim() || '<name>'}</code>.</p>
	{#if problem}<p class="problem" role="status">{problem}</p>{/if}
</div>

<style>
	.next { margin-bottom: var(--s5); }
	.next { display: flex; flex-direction: column; gap: var(--s2); }
	.next p { margin: 0; }
	.next .caps { color: var(--muted); font-size: var(--t13); }
	.next h2 { margin: 0; font: 600 var(--t20)/1.35 var(--serif); }
	.next .parts { margin: 0; padding-left: var(--s5); font-size: var(--t14); }
	.next .actions { display: flex; flex-wrap: wrap; gap: var(--s2); margin-top: var(--s1); }
	.parked { margin-top: var(--s5); }
	.parked summary { cursor: pointer; }
	.parked > p { margin: var(--s2) 0 var(--s3); }

	.subjects { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: var(--s4); }
	/* The whole card opens the subject, through its name's link stretched over
	   it. */
	.subject { position: relative; display: flex; flex-direction: column; gap: var(--s2); color: var(--text); }
	.subject:hover { border-color: var(--accent); }
	.stretch { color: inherit; }
	.stretch::after { content: ''; position: absolute; inset: 0; }
	.stretch:hover { text-decoration: none; }
	/* A card being edited takes the whole row, so its form has room. */
	.subject:has(:global(form)) { grid-column: 1 / -1; }
	.subject:has(:global(form)):hover { border-color: var(--line); }
	.desc { margin: 0; }
	.own { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2); margin: 0; }
	.subject h2 { margin: 0; display: flex; align-items: center; gap: var(--s2); font: 600 var(--t16) var(--serif); }
	.goals { list-style: none; margin: 0; padding: 0; font-size: var(--t13); display: flex; flex-direction: column; gap: 2px; }
	.goals li { display: flex; justify-content: space-between; gap: var(--s2); }

	.row { display: flex; flex-wrap: wrap; gap: var(--s2); }
	.row .name { flex: 1; min-width: 160px; }
	.row .folders { flex: 2; min-width: 200px; }
	.hint { margin-top: var(--s2); }
</style>
