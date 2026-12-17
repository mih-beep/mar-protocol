/** Aides DOM : pas de framework. Le texte entre toujours par des nœuds texte (jamais de HTML issu de données). */
export type Child = Node | string;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<Record<string, string | boolean>> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (typeof v === 'boolean') (e as unknown as Record<string, unknown>)[k] = v; else e.setAttribute(k, v as string); }
  e.append(...kids);
  return e;
}

/**
 * Copie un texte dans le presse-papiers. Renvoie false si le système le refuse : le texte reste alors sélectionnable à la main.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // repli : zone de texte temporaire (certaines WebView refusent l'API asynchrone)
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  return ok;
}
