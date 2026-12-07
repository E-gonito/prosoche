/**
 * Copy `text` to the clipboard. The app is served over plain http on the
 * tailnet, where the async clipboard API is not offered, so a hidden
 * selection and the older copy command stand in for it. Never throws.
 */
export async function copyText(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		const area = document.createElement('textarea');
		area.value = text;
		area.style.position = 'fixed';
		area.style.opacity = '0';
		document.body.appendChild(area);
		area.select();
		document.execCommand('copy');
		area.remove();
	}
}
